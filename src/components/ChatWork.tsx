import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronRight, Circle, CircleAlert, CircleCheck, CircleDot, CircleSlash, LoaderCircle, type LucideProps } from "lucide-react";

import { BackgroundRunningContext, openBackgroundTask } from "../lib/backgroundTaskLink.ts";
import { codexChunks, codexInputSessions } from "../../shared/codex-chunks.ts";
import { legacyEditText } from "../../shared/edit-output.ts";
import { AnimatedHeight } from "./AnimatedHeight.tsx";
import { Markdown, ReservedImage } from "./Markdown.tsx";
import { ChatRowMemoryContext, useChatRowToggle, useRowFocus } from "../lib/chatRowState.tsx";
import { useWholeOutput as useScopedOutput } from "../lib/useWholeOutput.ts";
import type { GalleryImage } from "../lib/imageViewer.ts";
import { toolGalleryImage } from "../lib/chatImages.ts";
import { commandExitCode, elapsedSince, isCommandTool, claudeLiveOutput, codexLiveOutput, codexSessionCalls, screenToolOutput, todoGroups, visibleWorkParts, workBlockStartsOpen, workFailed, workSummary, type TodoAttempt, type TodoGroup, type ToolPart as ToolPartType } from "../lib/workBlocks.ts";
import { phaseRows, planRows, taskRows, todoRows, type ChecklistRow } from "../lib/checklist.ts";
import { isTodoTool, parseTodoAnswer, todoCallSummary, todoSnapshot, type TodoItem, type TodoStatus } from "../lib/todos.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { askedQuestions } from "../../shared/askQuestions.ts";
import { OpenFileContext } from "../lib/filePaths.ts";
import { foldToolOutput } from "../../shared/markdown.ts";
import { showFoldedBlock, useFindableTail } from "../lib/textFold.ts";
import { toolPathLabel } from "../lib/workspacePath.ts";
import { linkFilePaths } from "./FilePathLink.tsx";
import { patchText } from "../../shared/patch.ts";
import { workRowLabel } from "../lib/workRowLabel.ts";
import { toolDisplayName } from "../lib/toolVerbs.ts";
import { machinePath } from "../../shared/machines.ts";
import { useMachineApi, useMachineId } from "../lib/machineContext.tsx";
import { lineDiff } from "../lib/diff.ts";
import { formatTokens } from "../lib/compose.ts";
import { taskCallItems } from "../lib/omoTasks.ts";
import { sendUserFileCall } from "../lib/sendUserFile.ts";
import { LINE_IMAGES_SHOWN, LINE_IMAGES_SHOWN_TOUCH, lineImages, linePictures, previewPlace, workImages, type WorkImage } from "../lib/workImages.ts";
import type { ConversationPart } from "../../shared/protocol.ts";
import { useT } from "../lib/i18n.ts";
import { useResourceUrl } from "../lib/useResourceUrl.ts";

export const ChatPaneContext = createContext<string | null>(null);
export const ChatHistoryContext = createContext("");
/**
 * The viewer is held by ChatView, not by the row: a virtualized row unmounts once it scrolls out of
 * the render window (the transcript follows new output while the viewer is open), and it must not
 * take the open viewer with it.
 */
export const ImageViewerContext = createContext<(images: GalleryImage[], index: number) => void>(() => {});
export const ToolPathRootContext = createContext<string | null>(null);

function ChecklistView({ rows }: { rows: ChecklistRow[] }) {
  return <ul className="chat-checklist">{rows.map((row, index) => (
    <li key={index} className={row.heading ? "chat-checklist-phase" : row.done ? "is-done" : row.active ? "is-active" : undefined}>
      {!row.heading && <span className="chat-checklist-box" aria-hidden="true">{row.done ? "✓" : "•"}</span>}{row.label}
    </li>
  ))}</ul>;
}

const TODO_ICONS: Record<TodoStatus, ComponentType<LucideProps>> = {
  completed: CircleCheck, in_progress: CircleDot, pending: Circle, blocked: CircleAlert, dropped: CircleSlash,
};
const TODO_LABELS: Record<TodoStatus, string> = {
  completed: "done", in_progress: "in progress", pending: "to do", blocked: "blocked", dropped: "dropped",
};

function TodoList({ items }: { items: TodoItem[] }) {
  const groups: { phase: string | null; items: TodoItem[] }[] = [];
  for (const item of items) {
    const group = groups[groups.length - 1];
    if (group && group.phase === item.phase) group.items.push(item); else groups.push({ phase: item.phase, items: [item] });
  }
  return <div className="todo-list">{groups.map((group, index) => (
    <div key={index} className="todo-group">
      {group.phase !== null && <p className="todo-phase">{group.phase}</p>}
      <ul>{group.items.map((item, row) => {
        const Icon = TODO_ICONS[item.status];
        return <li key={row} className={`todo-item is-${item.status}`}>
          <Icon className="todo-icon" aria-hidden="true" />
          <span className="todo-label">{item.label}<span className="sr-only"> ({TODO_LABELS[item.status]})</span>{item.note && <span className="todo-note">{item.note}</span>}</span>
        </li>;
      })}</ul>
    </div>
  ))}</div>;
}

function ompEditLineClass(line: string): string | undefined {
  if (line.startsWith("+-") || line.startsWith("-") || /^(CUT|REM)\b/.test(line)) return "chat-diff-del";
  if (line.startsWith("+")) return "chat-diff-add";
  if (/^(PUT|MV)/.test(line) || line.startsWith("[")) return "chat-diff-head";
  return undefined;
}

function ToolFile({ path, suffix }: { path: string; suffix?: string }) {
  const t = useT();
  const open = useContext(OpenFileContext);
  const shown = toolPathLabel(path, useContext(ToolPathRootContext));
  if (open === null) return <p className="chat-tool-file" title={path}><span data-raw-path={path}>{shown}</span>{suffix}</p>;
  return <p className="chat-tool-file"><button type="button" className="chat-tool-file-link" title={t("Open {path}", { path })} data-raw-path={path} onClick={() => open(path)}>{shown}</button>{suffix}</p>;
}

function EditDiff({ before, after }: { before: string; after: string }) {
  const lines = lineDiff(before, after);
  return <pre className="chat-diff">{lines.map((line, index) =>
    <span key={index} className={line.kind === "add" ? "chat-diff-add" : line.kind === "del" ? "chat-diff-del" : undefined}>{line.kind === "add" ? "+ " : line.kind === "del" ? "- " : "  "}{line.text}{"\n"}</span>)}</pre>;
}

function PatchView({ patch }: { patch: string }) {
  const sections: Array<{ file: string | null; action: string; lines: string[] }> = [];
  for (const line of patch.split("\n")) {
    const file = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(line);
    if (file !== null) { sections.push({ file: file[2]!.trim(), action: file[1]!, lines: [] }); continue; }
    if (/^\*\*\* (Begin|End) Patch/.test(line)) continue;
    if (sections.length === 0) sections.push({ file: null, action: "", lines: [] });
    sections.at(-1)!.lines.push(line);
  }
  for (const section of sections) while (section.lines.at(-1)?.trim() === "") section.lines.pop();
  const lineClass = (line: string): string | undefined =>
    line.startsWith("@@") || line.startsWith("*** Move to:") ? "chat-diff-head" : line.startsWith("+") ? "chat-diff-add" : line.startsWith("-") ? "chat-diff-del" : undefined;
  return <div className="chat-tool-io">{sections.map((section, index) => <div key={index}>
    {section.file !== null && <ToolFile path={section.file} suffix={section.action === "Update" ? undefined : ` (${section.action.toLowerCase()})`} />}
    {section.lines.length > 0 && <pre className="chat-diff">{section.lines.map((line, at) => <span key={at} className={lineClass(line)}>{line}{"\n"}</span>)}</pre>}
  </div>)}</div>;
}

function ToolInputView({ part, expanded = true }: { part: ToolPartType; expanded?: boolean }) {
  const open = useContext(OpenFileContext);
  const t = useT();
  if (part.edits?.length) return <div className="chat-tool-io">{part.edits.map((edit, index) => <div key={index}>
    <ToolFile path={edit.path} /><EditDiff before={edit.before} after={edit.after} />
  </div>)}</div>;
  const raw = expanded ? <pre className="chat-tool-io">{part.input}</pre> : null;
  if (part.arguments_omitted) return expanded ? <pre className="chat-tool-io">{t("Arguments omitted (too large)")}</pre> : null;
  const after = isTodoTool(part.name) ? parseTodoAnswer(part.output) ?? todoSnapshot(part) : null;
  if (after !== null && after.length > 0) return <TodoList items={after} />;
  const patch = patchText(part.input);
  if (patch !== null) return <PatchView patch={patch} />;
  let parsed: Record<string, unknown>;
  try { parsed = JSON.parse(part.input) as Record<string, unknown>; }
  catch { return raw; }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return raw;
  const asked = askedQuestions(part.name, parsed);
  if (asked !== null) return <ol className="chat-ask-questions">{asked.map((question, index) => <li key={index} className="chat-ask-question">
    {question.header !== null && <p className="chat-ask-header">{question.header}</p>}
    <p className="chat-ask-text">{question.question}</p>
    {question.multi && <p className="chat-ask-meta">{t("More than one could be picked")}</p>}
    {question.options.length > 0 && <ol className="chat-ask-options">{question.options.map((option, at) => <li key={at}>
      <p className="chat-ask-label">{option.label}{question.recommended === at && <> <span className="chat-ask-meta">({t("Recommended")})</span></>}</p>
      {option.description !== null && <p className="chat-ask-description">{option.description}</p>}
      {option.preview !== null && <pre className="chat-ask-preview">{option.preview}</pre>}
    </li>)}</ol>}
  </li>)}</ol>;
  const spawned = part.name === "task" ? taskCallItems(parsed) : null;
  if (spawned !== null) return <ol className="chat-task-calls">{spawned.map((item, index) => <li key={index} className="chat-task-call">
    <p className="chat-task-call-head"><span className="chat-task-call-title">{item.title}</span>{item.agent !== null && <span className="chat-task-call-agent">{item.agent}</span>}</p>
    {item.prompt.length > 0 && <pre className="chat-tool-io chat-task-call-prompt">{item.prompt}</pre>}
  </li>)}</ol>;
  const str = (key: string): string | undefined => typeof parsed[key] === "string" ? parsed[key] : undefined;
  const filePath = str("file_path") ?? str("path") ?? str("Path") ?? str("AbsolutePath") ?? str("TargetFile");
  const command = str("command") ?? str("cmd") ?? str("CommandLine");
  const commandMeta = str("cwd") ?? str("description") ?? str("toolSummary");
  if (command !== undefined) return expanded ? <div className="chat-tool-io"><pre>{linkFilePaths(command, open)}</pre>{commandMeta !== undefined && <p className="chat-tool-io-meta">{commandMeta}</p>}</div> : null;
  const oldString = str("old_string") ?? (str("Replacement") !== undefined ? str("Target") : undefined);
  const newString = str("new_string") ?? (str("Target") !== undefined ? str("Replacement") : undefined);
  if (oldString !== undefined || newString !== undefined) return <div className="chat-tool-io">{filePath !== undefined && <ToolFile path={filePath} />}<EditDiff before={oldString ?? ""} after={newString ?? ""} /></div>;
  if (Array.isArray(parsed["edits"]) && parsed["edits"].every((item) => item !== null && typeof item === "object")) {
    const edits = parsed["edits"] as Array<Record<string, unknown>>;
    return <div className="chat-tool-io">{filePath !== undefined && <ToolFile path={filePath} />}{edits.map((item, index) =>
      <EditDiff key={index} before={typeof item["old_string"] === "string" ? item["old_string"] : ""} after={typeof item["new_string"] === "string" ? item["new_string"] : ""} />)}</div>;
  }
  const sendUserFile = sendUserFileCall(parsed);
  if (sendUserFile !== null) return <div className="chat-tool-io">
    {sendUserFile.caption.length > 0 && <p className="chat-tool-io-meta">{sendUserFile.caption}</p>}
    {sendUserFile.files.map((file, index) => <ToolFile key={`${index}:${file}`} path={file} />)}
  </div>;
  const editScript = str("input");
  if (editScript !== undefined) return expanded ? <pre className="chat-tool-io chat-diff">{editScript.split("\n").map((line, index) => <span key={index} className={ompEditLineClass(line)}>{line}{"\n"}</span>)}</pre> : null;
  const content = str("content") ?? (filePath !== undefined ? str("Content") : undefined);
  if (content !== undefined) return <div className="chat-tool-io">{filePath !== undefined && <ToolFile path={filePath} />}<pre>{content}</pre></div>;
  if (filePath !== undefined) {
    const startLine = typeof parsed["StartLine"] === "number" ? parsed["StartLine"] : undefined;
    const endLine = typeof parsed["EndLine"] === "number" ? parsed["EndLine"] : undefined;
    const lineSuffix = startLine !== undefined ? (endLine !== undefined ? `:${startLine}-${endLine}` : `:${startLine}`) : undefined;
    const suffix = str("pattern") !== undefined ? ` — /${str("pattern")}/` : lineSuffix;
    return <div className="chat-tool-io"><ToolFile path={filePath} suffix={suffix} /></div>;
  }
  for (const [key, toRows] of [["list", phaseRows], ["todos", todoRows], ["plan", planRows], ["tasks", taskRows]] as const) {
    const value = parsed[key];
    if (Array.isArray(value)) {
      const rows = toRows(value);
      if (rows.length > 0) return <ChecklistView rows={rows} />;
    }
  }
  return raw;
}

function RawToolInput({ part }: { part: ToolPartType }) {
  const t = useT();
  return <section className="chat-tool-output"><h4>{t("Input")}</h4>
    <pre className="chat-tool-io">{part.arguments_omitted ? t("Arguments omitted (too large)") : indentedJson(part.input)}</pre>
  </section>;
}

function indentedJson(text: string): string {
  try { return JSON.stringify(JSON.parse(text), null, 2); } catch { return text; }
}

function useWholeOutput(ref: string | undefined): { text: string | null; state: "idle" | "loading" | "failed"; load: () => void } {
  const paneId = useContext(ChatPaneContext);
  const machineId = useMachineId();
  const history = useContext(ChatHistoryContext);
  const url = ref === undefined || paneId === null ? null : machinePath(machineId, `pane/conversation/tool-output?${new URLSearchParams({ pane_id: paneId, ref }).toString()}`);
  const memory = useContext(ChatRowMemoryContext);
  const saved = ref === undefined ? undefined : memory?.outputs.get(ref);
  const result = useScopedOutput(saved === undefined ? url : null, history);
  useLayoutEffect(() => {
    if (ref !== undefined && result.text !== null && memory && memory.outputs.get(ref) !== result.text) {
      memory.outputs.set(ref, result.text);
    }
  }, [ref, memory, result.text]);
  return saved === undefined ? result : { text: saved, state: "idle", load: result.load };
}

function ImageThumb({ image, onOpen }: { image: GalleryImage; onOpen: () => void }) {
  const t = useT();
  // the focus is placed on the thumbnail before the viewer opens, so the viewer's focus trap
  // records it as the opener and gives the focus back here on close (Safari does not focus a
  // clicked button on its own)
  return <button type="button" className="chat-user-image" title={t("Open image")} onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onOpen(); }}>
    <ReservedImage src={image.src} alt={image.name} slot />
  </button>;
}

export function ImageGallery({ images, className }: { images: GalleryImage[]; className: string }) {
  const openViewer = useContext(ImageViewerContext);
  return <div className={className}>
    {images.map((image, index) => <ImageThumb key={image.src} image={image} onOpen={() => openViewer(images, index)} />)}
  </div>;
}

/** Images a tool returned (pi reads a picture into the result), shown whole in the opened row. */
function ToolImages({ paneId, part }: { paneId: string; part: ToolPartType }) {
  const t = useT();
  const machineId = useMachineId();
  const images = workImages([part]);
  if (images.length === 0) return null;
  return <ImageGallery images={images.map((image) => toolGalleryImage(machineId, paneId, image, t))} className="chat-tool-images" />;
}

function LinePreview({ image, tool, place, anchor }: { image: GalleryImage; tool: string; place: string; anchor: HTMLElement }) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const own = box.current;
    if (own === null) return;
    const place = () => {
      const target = anchor.getBoundingClientRect();
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      setAt(!anchor.isConnected || target.bottom < 0 || target.top > viewport.height ? null : previewPlace(target, own.getBoundingClientRect(), viewport));
    };
    place();
    window.addEventListener("scroll", place, { capture: true, passive: true });
    window.addEventListener("resize", place);
    return () => {
      window.removeEventListener("scroll", place, { capture: true });
      window.removeEventListener("resize", place);
    };
  }, [anchor]);
  return createPortal(<div ref={box} className="work-image-preview" aria-hidden="true" style={at === null ? { visibility: "hidden" } : { left: at.left, top: at.top }}>
    <ReservedImage src={image.src} alt="" slot />
    <div className="work-image-preview-bar"><span className="work-image-preview-tool">{tool}</span><span>{place}</span></div>
  </div>, document.body);
}

function LineThumb({ image, onOpen, onHover, onFocused, onFailed }: {
  image: GalleryImage; onOpen: (target: HTMLElement) => void; onHover: (anchor: HTMLElement | null) => void; onFocused: (target: HTMLElement) => void; onFailed: () => void;
}) {
  const src = useResourceUrl(image.src);
  return <button type="button" className="work-image" aria-label={image.name}
    onClick={(event) => onOpen(event.currentTarget)}
    onPointerEnter={(event) => { if (event.pointerType !== "touch") onHover(event.currentTarget); }}
    onPointerLeave={() => onHover(null)}
    onFocus={(event) => { if (event.currentTarget.matches(":focus-visible")) onFocused(event.currentTarget); }}
    onBlur={() => onHover(null)}>
    <img src={src ?? undefined} alt="" loading="lazy" onError={onFailed} />
  </button>;
}

function LineImages({ paneId, images }: { paneId: string; images: readonly WorkImage[] }) {
  const t = useT();
  const machineId = useMachineId();
  const openViewer = useContext(ImageViewerContext);
  const touch = useMediaQuery("(pointer: coarse)");
  const [preview, setPreview] = useState<{ src: string; anchor: HTMLElement } | null>(null);
  const [failed, setFailed] = useState<ReadonlySet<string>>(() => new Set());
  const entries = useMemo(() => images.map((image) => ({ image: toolGalleryImage(machineId, paneId, image, t), tool: toolDisplayName(image.part.name) })), [images, machineId, paneId, t]);
  const usable = entries.filter((entry) => !failed.has(entry.image.src));
  if (usable.length === 0) return null;
  const gallery = usable.map((entry) => entry.image);
  const { hidden, shown } = lineImages(usable, touch ? LINE_IMAGES_SHOWN_TOUCH : LINE_IMAGES_SHOWN);
  const open = (index: number, target: HTMLElement) => { setPreview(null); target.focus({ preventScroll: true }); openViewer(gallery, index); };
  // a thumbnail takes back only its own preview: leaving one must not close the next one's
  const hide = (src: string) => setPreview((current) => current?.src === src ? null : current);
  const at = preview === null ? -1 : usable.findIndex((entry) => entry.image.src === preview.src);
  const previewed = at >= hidden ? usable[at] : undefined;
  return <div className="work-images" role="group" aria-label={t("Pictures from this work")}>
    {hidden > 0 && <button type="button" className="work-image is-more" aria-label={t("All {count} pictures", { count: usable.length })} onClick={(event) => open(0, event.currentTarget)}>+{hidden}</button>}
    {shown.map(({ image }, offset) => <LineThumb key={image.src} image={image}
      onOpen={(target) => open(hidden + offset, target)}
      onHover={(anchor) => anchor === null ? hide(image.src) : setPreview({ src: image.src, anchor })}
      onFocused={(target) => setPreview({ src: image.src, anchor: target })}
      onFailed={() => { hide(image.src); setFailed((current) => new Set(current).add(image.src)); }} />)}
    {preview !== null && previewed !== undefined && <LinePreview image={previewed.image} tool={previewed.tool} anchor={preview.anchor}
      place={t("{n} of {count}", { n: at + 1, count: usable.length })} />}
  </div>;
}

/** The time, once a second while `active`: a running head's elapsed time counts up as the terminal's does. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

/** "Working… · 12s": a live head's elapsed time, from the turn's start; nothing when it is unknown. */
export function Elapsed({ since }: { since: string | null }) {
  const elapsed = elapsedSince(since, useNow(since !== null));
  return elapsed === null ? null : <span className="work-block-elapsed">· {elapsed}</span>;
}

/** How often a running command's live output is read, and how much of the pane's screen when it is read there. */
const LIVE_OUTPUT_MS = 1000;
const LIVE_OUTPUT_LINES = 40;

/** The command a call runs, as its input names it, for finding its echo on the screen. */
function callCommand(part: ToolPartType): string {
  try {
    const input = JSON.parse(part.input) as { command?: unknown; cmd?: unknown };
    const command = input.command ?? input.cmd;
    if (typeof command === "string") return command;
    if (Array.isArray(command)) return command.join(" ");
  } catch { /* free-form input: the summary names it */ }
  return part.summary;
}

/**
 * A running command's output while it runs, and only its own: never the agent's screen around it.
 * Codex's polls record each chunk the command printed (codexLiveOutput), a chunk cut to the page's
 * length loaded whole; Claude Code streams it to a file its server route reads (claudeLiveOutput
 * picks this command's); any other agent's is the region under the command's own echo on its
 * screen (screenToolOutput). `parts` is the whole turn. Read again each second while the row is
 * open and the page shown. Nothing printed yet draws nothing: the row's spinner and "running"
 * already say it runs.
 */
function LiveOutput({ paneId, part, parts, since }: { paneId: string; part: ToolPartType; parts: readonly ConversationPart[]; since: string | null }) {
  const t = useT();
  const machineId = useMachineId();
  const { fetchPaneLiveOutput, fetchPaneTranscript } = useMachineApi();
  // the chunks a page carries cut, loaded whole once each: a call's output never changes
  const cut = useMemo(() => (codexSessionCalls(parts, part) ?? []).flatMap((call) => call.output_ref === undefined ? [] : [call.output_ref]), [parts, part]);
  const [whole, setWhole] = useState<ReadonlyMap<string, string>>(() => new Map());
  const missing = cut.filter((ref) => !whole.has(ref)).join("\n");
  useEffect(() => {
    if (missing === "") return;
    let stopped = false;
    void Promise.all(missing.split("\n").map(async (ref) => {
      const response = await fetch(machinePath(machineId, `pane/conversation/tool-output?${new URLSearchParams({ pane_id: paneId, ref }).toString()}`));
      return response.ok ? [ref, await response.text()] as const : null;
    })).then((loaded) => {
      if (!stopped) setWhole((known) => new Map([...known, ...loaded.filter((entry) => entry !== null)]));
    }, () => { /* the cut chunk stays read as far as it goes */ });
    return () => { stopped = true; };
  }, [missing, paneId, machineId]);
  const codex = useMemo(() => codexLiveOutput(parts, part, whole), [parts, part, whole]);
  const command = callCommand(part);
  const fromCodex = codex !== null;
  const [read, setRead] = useState<{ outputs: { id: string; text: string }[] } | { screen: string } | null>(null);
  useEffect(() => {
    if (fromCodex) return;
    let stopped = false;
    let busy = false;
    const poll = async (): Promise<void> => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const outputs = await fetchPaneLiveOutput(paneId, since);
        const next = outputs !== null ? { outputs } : { screen: screenToolOutput((await fetchPaneTranscript(paneId, LIVE_OUTPUT_LINES)).text, command) };
        if (!stopped) setRead(next);
      } catch {
        // a missed read leaves the last one up; the next tick tries again
      } finally {
        busy = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), LIVE_OUTPUT_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [paneId, since, command, fromCodex, fetchPaneLiveOutput, fetchPaneTranscript]);
  const text = codex ?? (read === null ? null : "outputs" in read ? claudeLiveOutput(read.outputs, parts, part) : read.screen);
  if (text === null || text.length === 0) return null;
  return <section className="chat-tool-output is-live"><h4>{t("Live output (terminal)")}</h4><pre className="chat-tool-io">{text}</pre></section>;
}

/** The background task a call started: the transcript's link (Claude), or a Codex exec session its answer left running. */
function useBackgroundTask(part: ToolPartType): NonNullable<ToolPartType["background"]> | null {
  return useMemo(() => {
    if (part.background !== undefined) return part.background;
    if (part.state === "pending" || !isCommandTool(part.name) || part.name === "write_stdin") return null;
    // a Codex command that outlived its first wait answers with its session, and no exit code yet
    // a poll of a session already running names it too: only a session this call started is its task
    const polled = new Set(codexInputSessions(part.input));
    const session = codexChunks(part.output).find((chunk) => chunk.session !== null && chunk.exitCode === null && !polled.has(chunk.session))?.session;
    return session === undefined || session === null ? null : { task_id: `exec-${session}`, kind: "exec" };
  }, [part]);
}

/**
 * Where a call's background task stands, and the way to it: `running` with its dot while it runs,
 * then how it ended as its notification tells (done, failed with its exit code, stopped). A task
 * that never said it ended reads `ended` once the pane runs none, never a spinner left behind.
 * The button opens the task in the composer's background-task list.
 */
function BackgroundTaskChip({ background }: { background: NonNullable<ToolPartType["background"]> }) {
  const t = useT();
  const paneId = useContext(ChatPaneContext);
  const runningCount = useContext(BackgroundRunningContext);
  const status = background.status ?? (background.kind === "exec" ? null : runningCount > 0 ? "running" : "ended");
  const words: Record<string, string> = { running: t("running"), ended: t("ended"), completed: t("done"), failed: t("failed"), cancelled: t("stopped") };
  return <span className="work-row-task">
    {status !== null && <span className={`work-row-state is-task is-${status}`}>{words[status]}{background.exit_code !== undefined && background.exit_code !== null && background.exit_code !== 0 ? ` · ${t("exit {n}", { n: background.exit_code })}` : ""}</span>}
    {paneId !== null && <button type="button" className="btn btn-ghost work-row-task-open" onClick={() => openBackgroundTask(paneId, background.task_id)}>{t("Open task")}</button>}
  </span>;
}

function ToolOutputText({ stateKey, output, whole }: { stateKey: string; output: string; whole: boolean }) {
  const t = useT();
  const openFile = useContext(OpenFileContext);
  const fold = useMemo(() => foldToolOutput(output), [output]);
  const [chosen, setExpanded] = useChatRowToggle(stateKey, false);
  const expanded = chosen === true;
  const folded = fold !== null && !expanded;
  const tail = useFindableTail<HTMLSpanElement>(folded, setExpanded);
  const box = useRef<HTMLPreElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const folding = useRef(false);
  // an unfold from the keyboard (a click with no pointer press: detail 0); a pointer's leaves the focus where it was
  const revealing = useRef(false);
  useLayoutEffect(() => {
    const node = box.current;
    const view = node?.closest(".chat-view");
    if (folding.current) {
      folding.current = false;
      showFoldedBlock(node);
    }
    if (revealing.current) {
      revealing.current = false;
      const button = more.current;
      if (node && view && button && button.getBoundingClientRect().top >= view.getBoundingClientRect().bottom) node.focus({ preventScroll: false });
    }
  }, [expanded]);
  return <>
    {/* the head of a folded output links its paths as the whole text finds them: a path the fold cuts stays text */}
    <pre ref={box} tabIndex={-1} className={`chat-tool-io chat-tool-result${whole ? " is-whole" : ""}`}>{linkFilePaths(output, openFile, folded ? fold.head.length : output.length)}{folded && tail.findable && <span ref={tail.ref} className="chat-tool-result-tail">{output.slice(fold.head.length)}</span>}</pre>
    {fold !== null && <button ref={more} type="button" className="markdown-code-more chat-tool-result-more" aria-expanded={expanded}
      onClick={(event) => { folding.current = expanded; revealing.current = !expanded && event.detail === 0; setExpanded(!expanded); }}>
      {expanded ? t("Show less") : fold.lines !== null ? t("Show all {n} lines", { n: fold.lines }) : t("Show all {size} characters", { size: formatTokens(output.length) })}
    </button>}
  </>;
}




function WorkRow({ paneId, part, stateKey, state, live = false, parts = [], since = null, terminal = false }: { paneId: string; part: ToolPartType; stateKey: string; state?: TodoAttempt["state"]; live?: boolean; parts?: readonly ConversationPart[]; since?: string | null; terminal?: boolean }) {
  const t = useT();
  // a call of the running turn that has not answered: it runs now, as the terminal's spinner says
  const running = live && part.state === "pending";
  // Codex keeps results visible independently of its optional argument detail.
  const watching = running && isCommandTool(part.name);
  const terminalResult = terminal || part.native === true;
  const [chosen, setOpen] = useChatRowToggle(stateKey, null);
  const open = chosen ?? (!terminalResult && watching);
  const showResult = terminalResult || open;
  const focus = useRowFocus<HTMLButtonElement>(stateKey);
  const attempt = state !== undefined;
  const whole = useWholeOutput(part.output_ref);
  const summary = part.arguments_omitted ? t("Arguments omitted (too large)") : todoCallSummary(part) ?? part.summary;
  const { verb, narration } = useMemo(() => workRowLabel({ name: part.name, input: part.input }, summary), [part.name, part.input, summary]);
  const name = toolDisplayName(part.name);
  const renamed = narration || verb !== null || name !== part.name;
  const legacy = useMemo(() => legacyEditText(part.edits), [part.edits]);
  const raw = whole.text ?? part.output;
  const clippedEdit = legacy && raw.endsWith("\n… trimmed") && legacy.startsWith(raw.slice(0, -"\n… trimmed".length));
  const output = raw === legacy || clippedEdit || (!attempt && isTodoTool(part.name) && parseTodoAnswer(part.output) !== null) ? ""
    : legacy && raw.startsWith(`${legacy}\n`) ? raw.slice(legacy.length + 1) : raw;
  const canLoad = part.output_ref !== undefined && whole.text === null && (!clippedEdit || (part.output_size ?? 0) > legacy.length + 1);
  const stateWord = state === undefined || part.error ? null
    : state === "ok" ? t("succeeded") : state === "pending" ? t("pending") : state === "error" ? t("failed") : t("outcome not recorded");
  const images = useMemo(() => linePictures([part]), [part]);
  // what the terminal prints under a finished command
  const background = useBackgroundTask(part);
  // a call that started a background task answered at once: its task's chip says how the task ended
  const exitCode = background === null ? commandExitCode(part) : null;
  return <div className={`work-row${part.error ? " is-error" : ""}`}>
  <div className="work-row-line">
    <button type="button" className="work-row-head" aria-expanded={open} title={renamed ? (summary.length > 0 ? `${part.name} · ${summary}` : part.name) : undefined} onClick={() => setOpen(!open)} {...focus}>
      <span className="work-row-caret" aria-hidden="true">{running ? <LoaderCircle className="work-row-spinner" /> : open ? <ChevronDown /> : <ChevronRight />}</span>
      {!narration && (verb !== null ? <span className="work-row-name is-verb">{t(verb)}</span> : <span className="work-row-name">{name}</span>)}
      {/* the spaces are for a screen reader: the row is read as words, not "Ranbun test" */}
      {!narration && part.error && verb === null && <>{" "}<span className="work-row-failed">{t("failed")}</span></>}
      {summary.length > 0 && summary !== part.name && <>{" "}<span className="work-row-summary">{summary}</span></>}
      {/* after a verb, or the agent's own sentence, the word follows it: "Ran pnpm test failed", not "Ran failed pnpm test" */}
      {part.error && (narration || verb !== null) && <>{" "}<span className="work-row-failed">{t("failed")}</span></>}
      {stateWord !== null && <>{" "}<span className={state === "error" ? "work-row-failed" : `work-row-state is-${state}`}>{stateWord}</span></>}
      {exitCode !== null && <>{" "}<span className={`work-row-state is-exit${exitCode === 0 ? "" : " is-error"}`}>{t("exit {n}", { n: exitCode })}</span></>}
      {running && state === undefined && <>{" "}<span className="work-row-state is-running">{t("running")}</span></>}
    </button>
    {background !== null && <BackgroundTaskChip background={background} />}
    {/* opened, the row shows its pictures larger in its detail */}
    {!showResult && <LineImages paneId={paneId} images={images} />}
  </div>
  {showResult && <div className="work-row-detail">{open && (verb !== null || name !== part.name) && <p className="work-row-tool">{part.name}</p>}{attempt ? open && <RawToolInput part={part} /> : <ToolInputView part={part} expanded={open} />}<ToolImages paneId={paneId} part={part} />{watching && <LiveOutput paneId={paneId} part={part} parts={parts} since={since} />}{(output.length > 0 || (clippedEdit && canLoad)) && <section className="chat-tool-output"><h4>{t(part.error ? "Error" : "Output")}</h4>{/* each whole output folds on its own, whatever the preview or an earlier one was: another element, another key */}
    {output.length > 0 && <ToolOutputText key={whole.text !== null ? `whole:${part.output_ref ?? ""}` : "preview"} stateKey={`${stateKey}:${whole.text !== null ? `whole:${part.output_ref ?? ""}` : "output"}`} output={output} whole={whole.text !== null} />}
    {canLoad && <button type="button" className="btn btn-ghost chat-tool-more" disabled={whole.state === "loading"} onClick={whole.load}>
      {t(whole.state === "loading" ? "Loading the whole output…" : whole.state === "failed" ? "Couldn't load the whole output — retry" : "Show the whole output ({size} characters)", { size: formatTokens(part.output_size ?? 0) })}
    </button>}</section>}</div>}
</div>;
}

function TodoGroupRow({ paneId, group, stateKeyOf }: { paneId: string; group: TodoGroup; stateKeyOf: (part: ToolPartType) => string }) {
  const t = useT();
  const memory = useContext(ChatRowMemoryContext);
  const groupKey = `todo-group:${group.id}`;
  const [chosen, setOpen] = useChatRowToggle(groupKey, group.attempts.some((attempt) => memory?.toggles.get(stateKeyOf(attempt.part)) === true));
  const focus = useRowFocus<HTMLButtonElement>(groupKey, group.attempts.map((attempt) => stateKeyOf(attempt.part)));
  useLayoutEffect(() => { if (chosen === true && memory !== null && !memory.toggles.has(groupKey)) memory.toggles.set(groupKey, true); }, [chosen, memory, groupKey]);
  const open = chosen === true;
  const { current } = group;
  const items = current?.items ?? null;
  const done = items?.filter((item) => item.status === "completed").length ?? 0;
  const status = current === null ? t("no update completed")
    : items === null ? t("latest list unreadable")
      : current.state === "ok" ? t("{done}/{total} done", { done, total: items.length })
        : t("{done}/{total} done, outcome not recorded", { done, total: items.length });
  const caption = current === null ? t("No update has completed, so there is no current list.")
    : items === null ? t(current.state === "ok" ? "The latest successful update's list can't be read. An earlier list is not shown in its place." : "The latest update's list can't be read. An earlier list is not shown in its place.")
      : current.state === "ok" ? t("Current list") : t("Latest list. The transcript does not record whether this update succeeded.");
  return <div className="work-row work-todo-group" data-todo-group={group.id}>
    <button type="button" className="work-row-head" aria-expanded={open} onClick={() => setOpen(!open)} {...focus}>
      <span className="work-row-caret" aria-hidden="true">{open ? <ChevronDown /> : <ChevronRight />}</span>
      <span className="work-row-name is-verb">{t("Plan")}</span>
      {" "}<span className="work-row-summary">{t("{n} updates", { n: group.attempts.length })} · {status}</span>
      {/* the counts beside it are never the part a narrow row cuts */}
      {group.pending > 0 && <>{" "}<span className="work-row-state is-pending">{t("{n} pending", { n: group.pending })}</span></>}
      {group.failed > 0 && <>{" "}<span className="work-row-failed">{t("{n} failed", { n: group.failed })}</span></>}
    </button>
    {open && <div className="work-row-detail work-todo-detail">
      <p className="work-todo-caption">{caption}</p>
      {items !== null && (items.length > 0 ? <TodoList items={items} /> : <p className="work-todo-caption">{t("The list is empty.")}</p>)}
      <section className="work-todo-attempts" aria-label={t("Every update, in order")}>
        <h4>{t("Every update, in order")}</h4>
        {group.attempts.map((attempt) => <WorkRow key={stateKeyOf(attempt.part)} stateKey={stateKeyOf(attempt.part)} paneId={paneId} part={attempt.part} state={attempt.state} />)}
      </section>
    </div>}
  </div>;
}

function ThinkingRow({ text, stateKey, defaultOpen }: { text: string; stateKey: string; defaultOpen: boolean }) {
  const t = useT();
  const [chosen, setOpen] = useChatRowToggle(stateKey, null);
  const open = chosen ?? defaultOpen;
  return <div className="work-row work-row-thinking">
    <button type="button" className="work-row-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="work-row-caret" aria-hidden="true">{open ? <ChevronDown /> : <ChevronRight />}</span>
      <span className="work-row-name">{t("thinking")}</span>
    </button>
    {open && <div className="work-row-detail work-thinking-text">{text}</div>}
  </div>;
}


export function PendingWorkHead({ title, className = "", reserved = false, since = null }: { title: string; className?: string; reserved?: boolean; since?: string | null }) {
  return <div className={`work-block is-live is-pending ${className}`} role="status" aria-hidden={reserved || undefined}>
    <div className="work-block-head"><span className="work-row-caret" aria-hidden="true" /><span className="work-block-title">{title}</span><Elapsed since={since} /></div>
  </div>;
}

interface TurnWork {
  /** the turn's parts, every block's: a running command's earlier output may sit in another block */
  parts: readonly ConversationPart[];
  /** each part's index in the turn: rows are keyed and remembered by it, whichever block holds them */
  at: ReadonlyMap<ConversationPart, number>;
  groups: ReadonlyMap<ToolPartType, TodoGroup>;
  grouped: ReadonlySet<ConversationPart>;
}

export function turnWork(parts: ConversationPart[], rowKey: string): TurnWork {
  const groups = todoGroups(parts, rowKey);
  return {
    parts,
    at: new Map(parts.map((part, index) => [part, index])),
    groups,
    grouped: new Set([...groups.values()].flatMap((group) => group.attempts.slice(1).map((attempt) => attempt.part))),
  };
}

export function WorkBlockView({ paneId, parts, work, memoryKey, live, waiting, showThinking, expandThinking, foldWork, since, terminal = false }: { paneId: string; parts: ConversationPart[]; work: TurnWork; memoryKey: string; since: string | null; live: boolean; waiting: boolean; showThinking: boolean; expandThinking: boolean; foldWork: boolean; terminal?: boolean }) {
  const t = useT();
  // named by its first part's place in the turn: appended parts never rename it
  const [chosenOpen, setOpen] = useChatRowToggle(memoryKey, null);
  // only the run the agent is in now is open; a run it left reads as the terminal's one folded line
  const open = chosenOpen ?? (terminal || workBlockStartsOpen({ live, waiting, last: false }, parts, foldWork));
  // reading or working inside the block is a choice to keep it: the fold at the end of the turn
  // must not take the rows from under the reader's focus or close the row they opened
  const keepOpen = () => { if (chosenOpen === null) setOpen(true); };
  const { at, groups, grouped } = work;
  const toolKey = (part: ConversationPart) => `tool:${at.get(part)}`;
  const images = useMemo(() => linePictures(parts), [parts]);
  const visible = visibleWorkParts(parts, showThinking);
  if (visible.length === 0) return !live ? null : waiting ? <PendingWorkHead className="is-waiting" title={t("Needs you")} /> : <PendingWorkHead title={t("Working…")} since={since} />;
  const summary = workSummary(parts);
  const failed = workFailed(parts);
  // a blocked agent is not working: the open block takes the sidebar's words for it. A settled run
  // is named by what it did, as the terminal's "Ran 2 commands"; the turn's time closes the turn
  const title = waiting ? t("Needs you") : live ? t("Working…") : summary.length > 0 ? summary : t("Worked");
  return <section className={`work-block${live ? " is-live" : ""}${waiting ? " is-waiting" : ""}${open ? "" : " is-folded"}`}>
    <div className="work-block-line">
      <button type="button" className="work-block-head" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="work-row-caret" aria-hidden="true">{open ? <ChevronDown /> : <ChevronRight />}</span>
        <span className="work-block-title">{title}</span>
        {live && !waiting && <Elapsed since={since} />}
        {(live || waiting) && summary.length > 0 && <span className="work-block-summary">· {summary}</span>}
        {/* its own span: the counts before it are cut on a narrow screen, a failure never is */}
        {failed > 0 && <span className="work-block-failed">· {t("{n} failed", { n: failed })}</span>}
      </button>
      {/* folded, the block's line carries its tools' pictures the browser keeps (linePictures); opened, each row carries its own */}
      {!open && <LineImages paneId={paneId} images={images} />}
    </div>
    {/* the rows open and fold at the block's measured height; folded and settled, they are not drawn */}
    <AnimatedHeight open={open} animateContent={false}>
      <div className="work-block-rows" onFocus={keepOpen} onPointerDown={keepOpen}>{visible.map((part) =>
        part.kind === "thinking" ? <ThinkingRow key={`thinking:${at.get(part)}`} stateKey={`thinking:${at.get(part)}`} text={part.text} defaultOpen={terminal || expandThinking} />
          : part.kind === "text" ? <div key={`text:${at.get(part)}`} className="work-narration"><Markdown>{part.text}</Markdown></div>
            : part.kind === "notice" ? <pre key={`notice:${at.get(part)}`} className="chat-inline-state chat-native-notice">{part.text}</pre>
            : part.kind === "tool" ? groups.has(part) ? <TodoGroupRow key={groups.get(part)!.id} paneId={paneId} group={groups.get(part)!} stateKeyOf={toolKey} />
              : grouped.has(part) ? null : <WorkRow key={toolKey(part)} stateKey={toolKey(part)} paneId={paneId} part={part} live={live} parts={work.parts} since={since} terminal={terminal} /> : null)}
      </div>
    </AnimatedHeight>
  </section>;
}