/**
 * The herdr-projects work board's actions (server/board-routes.ts), in one place for the two that
 * offer them: a task's space's row menu in the sidebar (components/Sidebar.tsx) and the PC's Board
 * tasks dialog, which lists every task, also the ones whose space has closed. What each action does
 * is the board's CLI's; the page only says what the board answered. An approve says the step it was
 * offered for, so the server refuses it once the task has moved on (a plan's yes never merges).
 * The board can take a while (an archive stops the agent and cleans its checkout up): an action runs
 * in the background, its task drawn greyed with what is under way, and nothing else waits for it.
 */
import { DIALOG_TITLE_CLASS, UiDialogBody, UiDialogFooter, UiDialogHeader } from "./ui/Dialog.tsx";
import { Fragment, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Archive, Check, ChevronDown, ChevronRight, GitMerge, Layers, LayoutDashboard, ListChecks, ShieldCheck, Square, Trash2, X } from "lucide-react";

import "./BoardTasks.css";

import { boardApproveKind, boardArchiveStopsAgent, boardTaskChildren, boardTaskRepo, groupBoardTasks, stackProgress, splitLayers, type BoardActionRequest, type BoardTask, type SplitLayer } from "../../../../packages/protocol/board-tasks.ts";
import { ApiError } from "@ovis/sdk/host";
import { ExternalLink, isWebLink } from "../../../../next/bridge/lib/externalLink.ts";
import { useLocale, useT } from "../lib/i18n.ts";
import { useMachineApi, useMachineId } from "../lib/machineContext.tsx";
import { useFocusTrap } from "../lib/useFocusTrap.ts";
import { useSheetSwipe } from "../lib/sheets.ts";
import { usePhoneSheetBack } from "../lib/sheetHistory.ts";
import { userErrorMessage } from "../lib/userError.ts";
import { ConfirmDialog, type ConfirmChoice } from "./ConfirmDialog.tsx";
import type { RowMenuItem } from "./RowMenu.tsx";

/** long enough to reach Undo */
const BOARD_NOTE_MS = 10000;
/** how often the list is read again while the host removes a task */
const REMOVAL_POLL_MS = 2_000;

/** the board's own words after an action, with Undo after an archive; a refusal stays until dismissed */
export interface BoardNote { message: string; failed: boolean; undo?: (() => void) | undefined }

/** a question before an action, in ConfirmDialog's terms */
export interface BoardQuestion { title: string; body: string; action: string; run: () => Promise<void>; choices?: ConfirmChoice[]; details?: ReactNode }

/** what is under way on a task while the board does it, as its row says it */
export interface BoardPending { word: string; worktree: string | null }

// the tasks under way, per PC and task id: one store, so the sidebar's rows and the Board tasks
// dialog grey out the same task whichever of them started the action
const pendingByKey = new Map<string, BoardPending>();
let pendingSnapshot: ReadonlyMap<string, BoardPending> = new Map();
const pendingListeners = new Set<() => void>();
function setPending(key: string, entry: BoardPending | null): void {
  if (entry) pendingByKey.set(key, entry); else pendingByKey.delete(key);
  pendingSnapshot = new Map(pendingByKey);
  for (const listener of pendingListeners) listener();
}
// the tasks greyed because the host says it is removing them, and the finished removals already
// shown (one key per removal end, so it grows by one per finished removal while the page is open)
const serverPendingKeys = new Set<string>();
const shownRemovals = new Set<string>();
const subscribePending = (listener: () => void) => { pendingListeners.add(listener); return () => { pendingListeners.delete(listener); }; };
const currentPending = () => pendingSnapshot;

/** One PC's board: its tasks, read on `refresh`, and its actions with their note. */
export function useBoard({ includeArchived = false } = {}) {
  const { boardAction, fetchBoardTasks } = useMachineApi();
  const machineId = useMachineId();
  const t = useT();
  const pendingAll = useSyncExternalStore(subscribePending, currentPending, currentPending);
  // null: not asked yet, or this PC has no board (404) or did not answer
  const [tasks, setTasks] = useState<BoardTask[] | null>(null);
  const [note, setNote] = useState<BoardNote | null>(null);
  // counts the reads that found a removal under way, to read again after REMOVAL_POLL_MS; 0 when none
  const [removing, setRemoving] = useState(0);
  const reads = useRef({ issued: 0, applied: 0 });
  const refresh = useCallback(async () => {
    const sequence = ++reads.current.issued;
    const listed = await fetchBoardTasks().catch(() => null);
    if (sequence < reads.current.applied) return;
    reads.current.applied = sequence;
    const all = listed?.tasks ?? null;
    setTasks(includeArchived ? all : all?.filter((task) => !task.archived) ?? null);
    if (listed === null) return;
    const keyOf = (id: string) => `${machineId}\n${id}`;
    const underWay = new Set(listed.removals.filter((removal) => removal.state === "removing").map((removal) => keyOf(removal.id)));
    for (const key of underWay) {
      serverPendingKeys.add(key);
      if (pendingByKey.has(key)) continue;
      setPending(key, { word: t("Removing…"), worktree: all?.find((task) => keyOf(task.id) === key)?.worktree ?? null });
    }
    for (const key of serverPendingKeys) {
      if (!key.startsWith(`${machineId}\n`) || underWay.has(key)) continue;
      serverPendingKeys.delete(key);
      setPending(key, null);
    }
    const ended = listed.removals.filter((removal) => removal.state !== "removing" && !shownRemovals.has(`${keyOf(removal.id)}\n${removal.at}`));
    for (const removal of ended) shownRemovals.add(`${keyOf(removal.id)}\n${removal.at}`);
    if (ended.length) setNote({ message: ended.map((removal) => removal.message).join("\n"), failed: ended.some((removal) => removal.state === "failed") });
    setRemoving((count) => underWay.size ? count + 1 : 0);
  }, [fetchBoardTasks, includeArchived, machineId, t]);
  useEffect(() => {
    if (!removing) return;
    const timer = window.setTimeout(() => void refresh(), REMOVAL_POLL_MS);
    return () => window.clearTimeout(timer);
  }, [removing, refresh]);
  useEffect(() => {
    if (note === null || note.failed) return;
    const timer = window.setTimeout(() => setNote(null), BOARD_NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [note]);
  /** what is under way on a task of this PC, or undefined */
  const pending = (id: string): BoardPending | undefined => pendingAll.get(`${machineId}\n${id}`);
  /** the board does it and says so; its task is greyed meanwhile; a refusal throws */
  const act = async (request: BoardActionRequest, undo?: BoardActionRequest): Promise<void> => {
    const keys: string[] = [];
    if (request.action !== "archive-done") {
      const task = tasks?.find((candidate) => candidate.id === request.id);
      // a task's row while the board does this to it
      const word = request.action === "archive" ? t("Archiving…") : request.action === "restore" ? t("Restoring…") : request.action === "clear" ? t("Removing…") : request.action === "stop" ? t("Stopping…")
        : request.action === "split" ? t("Splitting…") : task && boardApproveKind(task) === "merge" ? t("Merging…") : t("Approving…");
      const ids = [request.id, ...("children" in request ? request.children ?? [] : [])];
      for (const id of ids) {
        const key = `${machineId}\n${id}`;
        if (pendingByKey.has(key)) continue;
        keys.push(key);
        setPending(key, { word, worktree: tasks?.find((candidate) => candidate.id === id)?.worktree ?? null });
      }
    }
    try {
      const { message } = await boardAction(request);
      setNote({ message, failed: false, undo: undo && (() => run(undo)) });
    } finally {
      // the row stays greyed until the list shows where the task now stands
      await refresh();
      // a task the host is still removing stays greyed until its removal ends
      for (const key of keys) if (!serverPendingKeys.has(key)) setPending(key, null);
    }
  };
  /** an action without a question: its refusal shows in the note */
  const run = (request: BoardActionRequest, undo?: BoardActionRequest): void => {
    setNote(null);
    act(request, undo).catch((error: unknown) => setNote({ message: error instanceof ApiError ? error.detail : userErrorMessage(error).message, failed: true }));
  };
  return { tasks, refresh, note, setNote, act, run, pending, pendingAll };
}

type Board = ReturnType<typeof useBoard>;

/**
 * A task's actions where it stands now. `leave` wraps an asked action whose task's space closes
 * (the sidebar moves the focus off the row that goes).
 */
export function boardTaskItems({ task, board, ask, t, leave = (deed) => deed(), onSplit, children = boardTaskChildren(task, board.tasks ?? []) }: {
  task: BoardTask; board: Board; ask: (question: BoardQuestion) => void; t: ReturnType<typeof useT>;
  leave?: (deed: () => Promise<void>) => Promise<void>; onSplit?: (() => void) | undefined; children?: BoardTask[];
}): RowMenuItem[] {
  const name = `${task.id} “${task.title}”`;
  const approval = boardApprovalItem({ task, board, ask, t, leave });
  const liveChildren = children.filter((child) => !child.archived);
  const archive = (children?: string[]) => {
    const scope = children ? { id: task.id, children } : { id: task.id };
    board.run({ action: "archive", ...scope }, { action: "restore", ...scope });
  };
  const remove = (children?: string[]) => leave(async () => board.run({
    action: "clear", id: task.id, ...(children ? { children } : {}),
  }));
  return [
    { id: "board-archive", label: liveChildren.length ? t("Archive task…") : t("Archive task"), icon: Archive, divider: true, run: () => {
      if (!liveChildren.length) return archive();
      ask({
        title: t("Archive task {task}?", { task: name }),
        body: t("Undo restores archived tasks to the board."),
        action: t("Archive"),
        run: () => leave(async () => archive()),
        choices: [
          {
            label: t("Archive parent and its {n} children", { n: liveChildren.length }),
            action: t("Archive {n} tasks", { n: liveChildren.length + 1 }),
            run: () => leave(async () => archive(liveChildren.map((child) => child.id))),
            details: boardFamilyDetails({ task, children: liveChildren, t, archiving: true }),
          },
          { label: t("Archive parent only"), action: t("Archive"), run: () => leave(async () => archive()) },
        ],
      });
    } },
    ...(task.state === "working" ? [{ id: "board-stop", label: t("Stop agent"), icon: Square, run: () => board.run({ action: "stop", id: task.id }) }] : []),
    ...(approval ? [approval] : []),
    ...(onSplit && task.parent === null && !task.archived
      ? [{ id: "board-split", label: t("Split into stacked PRs…"), icon: Layers, run: onSplit }] : []),
    { id: "board-clear", label: t("Remove task…"), icon: Trash2, danger: true, run: () => ask({
      title: t("Remove task {task}?", { task: name }),
      body: t("The task leaves the board with its description and reviews, and its worktree is removed. Work in it that is not saved or not merged is kept."),
      action: t("Remove"),
      run: () => remove(),
      ...(children.length ? {
        details: boardFamilyDetails({ task, children, t }),
        choices: [
          { label: t("Remove parent and its {n} children", { n: children.length }), action: t("Remove {n} tasks", { n: children.length + 1 }), run: () => remove(children.map((child) => child.id)) },
          { label: t("Remove parent only"), action: t("Remove"), run: () => remove() },
        ],
      } : {}),
    }) },
  ];
}

function boardFamilyDetails({ task, children, t, archiving = false }: {
  task: BoardTask; children: BoardTask[]; t: ReturnType<typeof useT>; archiving?: boolean;
}) {
  return <>
    <ul className="board-family">
      {children.map((child) => <li key={child.id} className="board-task-head">
        <span className="board-task-id">{child.name}</span>
        <span className="board-task-title">{child.title}</span>
        <span className="board-task-state">{child.stage || child.state}</span>
        {child.archived && <span className="board-task-state">{t("archived")}</span>}
      </li>)}
    </ul>
    {[task, ...children].map(({ id, name, state, stage, pr, merged }) => <Fragment key={id}>
      {(archiving ? boardArchiveStopsAgent({ state, stage }) : state === "working") && <p className="board-family-warning">{t("{name} is working; its agent will stop", { name })}</p>}
      {pr && !merged && <p className="board-family-warning">{t("{name} has an open PR", { name })}</p>}
    </Fragment>)}
  </>;
}

export function boardApprovalItem({ task, board, ask, t, leave = deed => deed() }: {
  task: Pick<BoardTask, "id" | "title" | "stage" | "kind" | "pr" | "reviewedHead">;
  board: Board; ask: (question: BoardQuestion) => void; t: ReturnType<typeof useT>;
  leave?: (deed: () => Promise<void>) => Promise<void>;
}): RowMenuItem | null {
  const name = `${task.id} “${task.title}”`;
  const approve: BoardActionRequest = { action: "approve", id: task.id, expect: { stage: task.stage, kind: task.kind, seen: [task.pr, task.reviewedHead] } };
  const action = boardApproveKind(task);
  if (action === "plan") return { id: "board-approve-plan", label: t("Approve plan"), icon: Check, run: () => board.run(approve) };
  if (action === "permission") return { id: "board-approve-permission", label: t("Allow request"), icon: ShieldCheck, run: () => board.run(approve) };
  if (action !== "merge") return null;
  return { id: "board-approve", label: t("Approve and merge…"), icon: GitMerge, run: () => ask({
    title: t("Merge {task}?", { task: name }),
    body: t("The board merges the task's finished work into its main branch, and closes its space."),
    action: t("Merge"),
    run: () => leave(async () => board.run(approve)),
  }) };
}

export function BoardNoteView({ board }: { board: Board }) {
  const t = useT();
  const note = board.note;
  if (note === null) return null;
  return (
    <p className={`board-note${note.failed ? " is-failed" : ""}`} role={note.failed ? "alert" : "status"}>
      <span className="board-note-text">{note.message}</span>
      {note.undo && <button type="button" className="btn btn-ghost board-note-action" onClick={note.undo}>{t("Undo")}</button>}
      <button type="button" className="board-note-dismiss" aria-label={t("Dismiss")} onClick={() => board.setNote(null)}><X aria-hidden="true" /></button>
    </p>
  );
}

/** Every task on this PC's board with its actions, and its done tasks archived at once. */
export function BoardTasksDialog({ board, title, onClose }: { board: Board; title: string; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const [question, setQuestion] = useState<BoardQuestion | null>(null);
  const finishQuestion = async (run: () => Promise<void>) => { await run(); setQuestion(null); };
  const [split, setSplit] = useState<BoardTask | null>(null);
  const overlayOpen = question !== null || split !== null;
  const surface = useFocusTrap<HTMLDivElement>(true, { paused: overlayOpen });
  useSheetSwipe(surface, overlayOpen ? null : onClose);
  usePhoneSheetBack(() => { if (overlayOpen) return false; onClose(); });
  const { refresh } = board;
  useEffect(() => { void refresh(); }, [refresh]);
  const tasks = board.tasks ?? [];
  const done = tasks.filter((task) => task.state === "done" && !task.archived);
  const repos = [...new Set(done.map(boardTaskRepo))].sort();
  return createPortal(
    <div className="modal-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={surface} className="modal board-tasks-modal" role="dialog" aria-modal="true" aria-labelledby={`${id}-title`} tabIndex={-1} inert={overlayOpen}
        onKeyDown={(event) => { if (event.key === "Escape" && !overlayOpen) { event.stopPropagation(); onClose(); } }}>
        <UiDialogHeader>
          <h2 className={DIALOG_TITLE_CLASS} id={`${id}-title`}>{title}</h2>
          <button type="button" className="icon-button" aria-label={t("Close")} onClick={onClose}><X aria-hidden="true" /></button>
        </UiDialogHeader>
        <UiDialogBody>
          <BoardNoteView board={board} />
          {board.tasks === null ? <p className="board-tasks-empty" role="status">{t("Loading…")}</p>
            : tasks.length === 0 ? <p className="board-tasks-empty" role="status">{t("No tasks on the board")}</p>
            : <ul className="board-tasks-list">{groupBoardTasks(tasks).map(({ task, children }) => (
              <BoardTaskGroup key={task.id} task={task} children={children} board={board} ask={setQuestion} split={setSplit} />
            ))}</ul>}
          {done.length > 0 && <div className="board-tasks-bulk">
            <BoardActionButton label={t("Archive done tasks in every repo ({n})", { n: done.length })} icon={Archive} run={() => board.run({ action: "archive-done" })} />
            {repos.length > 1 && repos.map((repo) => (
              <BoardActionButton key={repo} label={t("Archive done tasks in {repo} ({n})", { repo, n: done.filter((task) => boardTaskRepo(task) === repo).length })} icon={Archive} run={() => board.run({ action: "archive-done", repo })} />
            ))}
          </div>}
        </UiDialogBody>
      </div>
      {split && <SplitDialog task={split} board={board} onClose={() => setSplit(null)} />}
      {question && <ConfirmDialog title={question.title} body={question.body} confirmLabel={question.action}
        onConfirm={() => finishQuestion(question.run)} onClose={() => setQuestion(null)}
        choices={question.choices?.map((choice) => ({ ...choice, run: () => finishQuestion(choice.run) }))}
      >{question.details}</ConfirmDialog>}
    </div>,
    document.body,
  );
}

type TaskRowProps = { task: BoardTask; board: Board; ask: (question: BoardQuestion) => void };

function BoardTaskGroup({ task, children, board, ask, split }: TaskRowProps & { children: BoardTask[]; split: (task: BoardTask) => void }) {
  const t = useT();
  const id = useId();
  const [open, setOpen] = useState(true);
  if (!children.length) return <BoardTaskRow task={task} board={board} ask={ask} onSplit={() => split(task)} />;
  const { merged, n, next } = stackProgress(children);
  const progress = { merged, n };
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <BoardTaskRow task={task} board={board} ask={ask} childTasks={children} toggle={
      <button type="button" className="icon-button board-task-toggle" aria-label={t("Child tasks for {name}", { name: task.name })}
        aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}><Chevron aria-hidden="true" /></button>
    }>
      <p className="board-task-meta">{next ? t("{merged} of {n} merged, next: {name}", { ...progress, name: next.name }) : t("{merged} of {n} merged", progress)}</p>
      <div id={id} hidden={!open}>
        <ul className="board-task-children">{children.map((child, index) => (
          <BoardTaskRow key={child.id} task={child} board={board} ask={ask} layer={`${index + 1}/${children.length}`} />
        ))}</ul>
        {task.messages?.length > 0 && <BoardMessages messages={task.messages} />}
      </div>
    </BoardTaskRow>
  );
}

function BoardTaskRow({ task, board, ask, onSplit, layer, toggle, children, childTasks = [] }: TaskRowProps & {
  onSplit?: () => void; layer?: string; toggle?: ReactNode; children?: ReactNode; childTasks?: BoardTask[];
}) {
  const t = useT();
  const pending = board.pending(task.id);
  const pr = layer && task.pr && isWebLink(task.pr) ? task.pr : null;
  return (
    <li className={`board-task${pending ? " is-pending" : ""}`} data-task={task.id} aria-busy={pending ? true : undefined}>
      <div className="board-task-head">
        {toggle}
        {layer && <span className="board-task-id">{layer}</span>}
        <span className="board-task-id">{layer ? task.name : task.id}</span>
        <span className="board-task-title">{task.title}</span>
        <span className={`board-task-state is-${task.state}`}>{[task.state, task.stage !== task.state ? task.stage : ""].filter(Boolean).join(" · ")}</span>
        {task.archived && <span className="board-task-state">{t("archived")}</span>}
      </div>
      {pr && <ExternalLink kind="link" className="board-task-pr" href={pr}>{t("Open PR")}</ExternalLink>}
      {layer && task.waitsFor.length > 0 && <p className="board-task-meta">{t("waits for {names}", { names: task.waitsFor.join(", ") })}</p>}
      {pending && <p className="board-task-pending" role="status">{pending.word}</p>}
      {!pending && !task.archived && <div className="board-task-actions">
        {boardTaskItems({ task, board, ask, t, onSplit, children: childTasks }).map((item) => <BoardActionButton key={item.id} {...item} />)}
      </div>}
      {children}
    </li>
  );
}

function BoardActionButton({ label, icon: Icon, run, danger = false }: Pick<RowMenuItem, "label" | "icon" | "run" | "danger">) {
  return <button type="button" className={`btn btn-ghost board-task-action${danger ? " is-danger" : ""}`} onClick={run}><Icon aria-hidden="true" />{label}</button>;
}

function BoardMessages({ messages }: { messages: BoardTask["messages"] }) {
  const t = useT();
  const locale = useLocale();
  return (
    <details className="board-task-messages">
      <summary>{t("Messages ({n})", { n: messages.length })}</summary>
      <ol>{messages.map(({ from, to, at, text }, index) => {
        const date = new Date(at);
        return <li key={index}>
          <div className="board-task-head"><span>{from} → {to}</span><time>{date.toLocaleString(locale)}</time></div>
          <p>{text}</p>
        </li>;
      })}</ol>
    </details>
  );
}

function SplitDialog({ task, board, onClose }: { task: BoardTask; board: Board; onClose: () => void }) {
  const t = useT();
  const id = useId();
  const first = useRef<HTMLInputElement>(null);
  const nextKey = useRef(2);
  const [rows, setRows] = useState([{ key: 0, title: "", scope: "" }, { key: 1, title: "", scope: "" }]);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const surface = useFocusTrap<HTMLFormElement>(true, { initialFocus: first });
  useSheetSwipe(surface, pending ? null : onClose);
  usePhoneSheetBack(() => { if (pending) return false; onClose(); });
  useEffect(() => { if (pending) surface.current?.focus(); }, [pending, surface]);

  const layers = splitLayers({ action: "split", id: task.id, layers: rows });
  const edit = ({ key, field, value }: { key: number; field: keyof SplitLayer; value: string }) => {
    setRows((current) => current.map((row) => row.key === key ? { ...row, [field]: value } : row));
  };
  const add = () => {
    const key = nextKey.current++;
    setRows((current) => [...current, { key, title: "", scope: "" }]);
  };
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!layers || pending) return;
    setPending(true);
    setError(null);
    try {
      await board.act({ action: "split", id: task.id, layers });
      onClose();
    } catch (reason) {
      const { message, detail } = userErrorMessage(reason);
      setError(detail ?? message);
      setPending(false);
    }
  };
  return createPortal(
    <div className="modal-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget && !pending) onClose(); }}>
      <form ref={surface} className="modal board-split-modal" role="dialog" aria-modal="true" aria-labelledby={id} aria-busy={pending} tabIndex={-1} onSubmit={(event) => void submit(event)}
        onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); if (!pending) onClose(); } }}>
        <UiDialogHeader><h2 className={DIALOG_TITLE_CLASS} id={id}>{t("Split into stacked PRs…")}</h2></UiDialogHeader>
        <UiDialogBody>
          <p className="board-task-meta">{task.name} · {task.title}</p>
          {rows.map(({ key, title, scope }, index) => (
            <div key={key} className="board-split-layer">
              <label className="field"><span>{t("Title")}</span>
                <input ref={index === 0 ? first : undefined} className="input" maxLength={60} value={title} disabled={pending}
                  onChange={(event) => edit({ key, field: "title", value: event.currentTarget.value })} />
              </label>
              <label className="field"><span>{t("Scope")}</span>
                <textarea className="input" rows={3} maxLength={4000} value={scope} disabled={pending}
                  onChange={(event) => edit({ key, field: "scope", value: event.currentTarget.value })} />
              </label>
              {rows.length > 2 && <button type="button" className="icon-button board-split-remove" aria-label={t("Remove layer {n}", { n: index + 1 })}
                disabled={pending} onClick={() => setRows((current) => current.filter((row) => row.key !== key))}><X aria-hidden="true" /></button>}
            </div>
          ))}
          <button type="button" className="btn board-split-add" disabled={pending || rows.length >= 10} onClick={add}>{t("Add layer")}</button>
          {error && <p className="board-note is-failed" role="alert">{error}</p>}
        </UiDialogBody>
        <UiDialogFooter>
          <button type="button" className="btn" disabled={pending} onClick={onClose}>{t("Cancel")}</button>
          <button type="submit" className="btn btn-primary" disabled={pending || !layers}>{t("Create {n} tasks", { n: rows.length })}</button>
        </UiDialogFooter>
      </form>
    </div>,
    document.body,
  );
}

/**
 * The PC header's Board tasks button: there only where this PC has a board, asked once when the PC
 * is reachable and this device may act. It opens the list of every task, whose space may be long gone.
 */
export function BoardTasksButton({ machineName, enabled, watching = false, onMission }: { machineName: string; enabled: boolean; watching?: boolean; onMission?: (() => void) | undefined }) {
  const t = useT();
  const board = useBoard({ includeArchived: true });
  const [open, setOpen] = useState(false);
  const { refresh } = board;
  useEffect(() => { if (enabled) void refresh(); }, [enabled, refresh]);
  if (!enabled || board.tasks === null) return null;
  const label = t("Board tasks on {name}", { name: machineName });
  return <>
    {onMission && <button type="button" className="sidebar-row-action machine-board" aria-label={t("Mission Control")} title={t("Mission Control")} aria-haspopup="dialog" onClick={onMission}><LayoutDashboard aria-hidden="true" /></button>}
    {!watching && <button type="button" className="sidebar-row-action machine-board" aria-label={label} title={t("Board tasks")} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}><ListChecks aria-hidden="true" /></button>}
    {open && !watching && <BoardTasksDialog board={board} title={label} onClose={() => setOpen(false)} />}
  </>;
}
