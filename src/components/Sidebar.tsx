import { tally, usageCounters } from "../lib/usageCounters.ts";
import { Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type AnimationEvent, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { Bot, ChevronDown, ChevronRight, Ellipsis, Folder, FolderOpen, GitBranch, GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, History, Layers, ListChecks, Pencil, Pin, PinOff, Plus, Terminal, Trash2, TriangleAlert, X } from "lucide-react";
import { PaneLeadBadge } from "./PullRequestBadge.tsx";
import { StatusTip } from "./StatusTip.tsx";

import "./Sidebar.css";

import type { AgentStatus, HerdrWorkspaceWorktree, HerdrPane, PaneContext, PaneInfo, PlanSummary, SessionSnapshot, WorkspaceInfo } from "../../shared/protocol.ts";
import { paneTitle } from "../../shared/notify-policy.ts";
import { workspaceTokenParts } from "../../shared/pane-tokens.ts";
import { prStatus, prStatusWord } from "../../shared/pr-status.ts";
import { boardTaskOf, stackWorkspaces, type BoardTask, type StackChild, type StackedRow, type StackProgress } from "../../shared/board-tasks.ts";
import { MAX_LABEL_CHARS } from "../../shared/labels.ts";
import { moveDestinations, renamesWorkspace } from "../lib/layoutTargets.ts";
import { useAppLayout, useMachineApi, useMachineId, useReorderCoordinator } from "../lib/machineContext.tsx";
import { PanePressContext } from "../lib/paneSubmitContext.ts";
import { usePaneLocked } from "../lib/paneLocks.ts";
import type { AppActions } from "../lib/actions.ts";
import { indicatorGlyph, knownStatus, STATUS_WORD } from "../lib/status.ts";
import { AgentMark } from "./AgentMark.tsx";
import { WorkspaceFavicon } from "./WorkspaceFavicon.tsx";
import { ConfirmDialog, type ConfirmChoice } from "./ConfirmDialog.tsx";
import { agentTabMenuItems, agentTabMoveItems } from "./agentTabMenu.ts";
import { BoardNoteView, boardTaskItems, useBoard } from "./BoardTasks.tsx";
import { RowMenu, type RowMenuItem } from "./RowMenu.tsx";
import { WorktreeDialog, type WorktreeDialogMode } from "./WorktreeDialog.tsx";
import { focusWorkspaceListToggle } from "../lib/focus.ts";
import { folderName, isHomeTitle, shortPathTitle, stripPaneChrome, tabTitle, unsaidLine, workspaceRowText } from "../lib/paneName.ts";
import { useT } from "../lib/i18n.ts";
import { ExternalLink, openExternal } from "../lib/externalLink.ts";
import { contextLeftPercent, formatTokens } from "../lib/compose.ts";
import { userErrorMessage } from "../lib/userError.ts";
import { rosterPanes } from "../lib/dagPane.ts";
import { useSidebarActivity } from "../lib/sidebarActivity.tsx";
import { filterWorkspaceGroups, machineFilter } from "../lib/sidebarFilter.ts";
import { useSidebarFilter } from "../lib/sidebarFilterContext.ts";
import { shownSidebarLists, useSettings } from "../lib/settings.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { SHEET_QUERY } from "../lib/sheets.ts";
import { useAnnouncedText } from "../lib/useAnnouncedText.ts";
import { useWorktreeBranches } from "../lib/useWorktreeBranches.ts";
import { useSessionHistoryOffered } from "../lib/useSessionHistoryOffered.ts";
import { useRepositoryWorkspaces } from "../lib/repositoryWorkspaces.ts";
import { watchTouchReorder } from "../lib/touchReorder.ts";
import { isBackgroundWorkspace, placeBlock, splitBackgroundGroups, workspaceMoves, worktreeGroups as groupWorktrees } from "../lib/workspaceOrder.ts";
import { worktreeLabel } from "../lib/worktreeName.ts";
import { lastViewedPane, rememberViewedPane } from "../lib/lastViewedPane.ts";
import { agentTabName, paneMark, rollupAgentStatus, sidebarAgents, workspaceAgentLabels, type SidebarAgent } from "../lib/sidebarAgents.ts";
import { PANE_DRAG_TYPE, paneDragData } from "../lib/split.ts";
import { paneDrag } from "../lib/paneDrag.ts";
import { publishWorkspaceRows } from "../lib/adjacentTarget.ts";
import { currentSidebarPins, pinnedGroupIds, pinnedWorkspaceIds, pruneWorkspacePins, reorderWorkspacePins, setSidebarPins, splitPinnedGroups, subscribeSidebarPins, toggleSidebarPin, workspacePinKey, type WorkspaceGroup } from "../lib/sidebarPins.ts";

const ERROR_NOTE_MS = 5000;
const BOARD_REFRESH_MS = 60_000;

const worktreeCollapsedKey = (machineId: string, repoKey: string) => `ovis:worktree-group-collapsed:${machineId}:${repoKey}`;
export function storedWorktreeCollapsed(machineId: string, repoKeys: string[]): Set<string> {
  const collapsed = new Set<string>();
  try {
    for (const key of repoKeys) if (localStorage.getItem(worktreeCollapsedKey(machineId, key)) === "1") collapsed.add(key);
  } catch { /* storage denied: nothing is folded */ }
  return collapsed;
}

const agentsFoldKey = (machineId: string) => `ovis:workspace-agents-folded:${machineId}`;
export function storedAgentsFolded(machineId: string): Set<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(agentsFoldKey(machineId)) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : []);
  } catch { return new Set(); }
}

const backgroundFoldKey = (machineId: string) => `ovis:workspaces-background-collapsed:${machineId}`;
export function storedBackgroundFolded(machineId: string): boolean {
  try {
    return localStorage.getItem(backgroundFoldKey(machineId)) !== "0";
  } catch {
    return true;
  }
}

export { paneTitle };

export function displayPaneTitle(pane: PaneInfo): string {
  return pane.label?.trim() || shortPathTitle(stripPaneChrome(paneTitle(pane), pane.agent)) || pane.pane_id;
}

export function tabPaneTitle(pane: PaneInfo): string {
  return pane.label?.trim() || tabTitle(paneTitle(pane), pane.agent) || pane.pane_id;
}

/** The title an alert names a pane by: as a row's, with the folder Codex adds after its thread kept. */
export function alertPaneTitle(pane: PaneInfo): string {
  return pane.label?.trim() || shortPathTitle(stripPaneChrome(paneTitle(pane), pane.agent, true)) || pane.pane_id;
}

/** herdr could not bring this pane back after a restart (0.9.3+ `restore_error`): a warning in the status cell, its reason on hover. */
export function RestoreErrorBadge({ reason }: { reason: string }) {
  const t = useT();
  const label = t("NOT RESTORED");
  return (
    <span className="badge badge-restore-error sidebar-status" data-status="restore-error" role="img" aria-label={label} title={`${label} — ${reason}`}>
      <TriangleAlert aria-hidden="true" />
      <span className="visually-hidden">{label}</span>
    </span>
  );
}

function alignBreath(event: AnimationEvent<HTMLSpanElement>) {
  if (event.animationName !== "sidebar-breathe") return;
  for (const animation of event.currentTarget.getAnimations()) animation.startTime = 0;
}

export function StatusBadge({ status, compact = false, detail = null, label: said }: { status?: AgentStatus; compact?: boolean; detail?: string | null; label?: string }) {
  const t = useT();
  const { settings } = useSettings();
  const value = knownStatus(status);
  const label = t(STATUS_WORD[value]);
  const stateWords = value === "waiting" ? t("Agent waiting on background work") : value === "unknown" ? t("Agent state unknown") : t("Agent {status}", { status: label });
  const description = said ?? (detail ? `${stateWords} — ${detail}` : stateWords);
  // Dots or Symbols: herdr's TUI glyph for every state, in herdr's color (lib/status.ts, Sidebar.css)
  const indicators = settings.statusIndicators;
  const dot = value === "working" || value === "done" || value === "waiting";
  return (
    <span
      className={`badge badge-${value}${compact ? " sidebar-status" : ""}`}
      data-status={value}
      role={compact ? "img" : undefined}
      aria-label={compact ? description : undefined}
      title={description}
    >
      {compact && indicators !== "classic" && <span className="sidebar-status-glyph" aria-hidden="true" onAnimationStart={value === "working" ? alignBreath : undefined}>{indicatorGlyph(value, indicators)}</span>}
      {compact && indicators === "classic" && value === "blocked" && <span className="sidebar-status-mark" aria-hidden="true">?</span>}
      {compact && indicators === "classic" && dot && <span className="sidebar-status-dot" aria-hidden="true" onAnimationStart={value === "working" ? alignBreath : undefined} />}
      <span className={compact ? "visually-hidden" : undefined}>{said ?? label}</span>
    </span>
  );
}

/**
 * Background tasks an agent started that still run (OmO's `task` children): the main turn can be
 * done while they work, and they wake the session by themselves.
 */
export function BackgroundBadge({ count }: { count?: number }) {
  const t = useT();
  if (!count || count <= 0) return null;
  const label = t("Background tasks running: {count}", { count });
  return (
    <span className="background-count" title={label} aria-label={label} data-testid="background-tasks">
      <Layers aria-hidden="true" />{count}
    </span>
  );
}

export function PlanBadge({ plan }: { plan?: PlanSummary }) {
  const t = useT();
  if (!plan || plan.total <= 0) return null;
  const label = t("Plan: {done} of {total} done", { done: plan.done, total: plan.total });
  return (
    <span className={`plan-count${plan.done === plan.total ? " is-done" : ""}`} title={plan.current ? `${label} · ${plan.current}` : label} aria-label={label} data-testid="plan-progress">
      <ListChecks aria-hidden="true" />{plan.done}/{plan.total}
    </span>
  );
}

const PR_ICONS = { open: GitPullRequest, draft: GitPullRequestDraft, merged: GitMerge, closed: GitPullRequestClosed } as const;
/** each PC's repositories' web pages, asked once per page load; a failed ask is asked again by the next badge */
const repoPages = new Map<string, Promise<string | null>>();

/** The web page of the workspace's repository, once its PC has said it; null until then, and when it has none. */
function useRepoPage(workspace: WorkspaceInfo | undefined, wanted: boolean): string | null {
  const machineId = useMachineId();
  const { worktreeRemote } = useMachineApi();
  const workspaceId = workspace?.workspace_id ?? "";
  const key = `${machineId}\n${workspace?.worktree?.repo_key ?? workspaceId}`;
  const [known, setKnown] = useState<{ key: string; url: string | null } | null>(null);
  useEffect(() => {
    if (!wanted || workspaceId === "") return;
    let live = true;
    let page = repoPages.get(key);
    if (page === undefined) {
      page = worktreeRemote(workspaceId).then((answer) => answer.url, () => { repoPages.delete(key); return null; });
      repoPages.set(key, page);
    }
    void page.then((url) => { if (live) setKnown({ key, url }); });
    return () => { live = false; };
  }, [key, wanted, worktreeRemote, workspaceId]);
  return known?.key === key ? known.url : null;
}

/**
 * The workspace's pull request, as the PR plugin reports it in the workspace's tokens
 * (shared/pr-status.ts), linked to its page on GitHub; nothing without one. Compact is the state's
 * mark and the number, for an agent row; else the checks, the review and the diff follow. `nested`
 * is for a row that is itself a control (a command palette option), which can hold no link: a
 * `<span>` that opens the page itself and keeps the click from the row.
 * Hover or keyboard focus shows the status in words (StatusTip); a native title never shows on focus.
 */
export function WorkspaceTokens({ workspace }: { workspace: WorkspaceInfo | undefined }) {
  const parts = workspaceTokenParts(workspace?.tokens);
  if (!parts.length) return null;
  return <p className="workspace-tokens" data-testid="workspace-tokens">
    {parts.map(({ name, value, tone }, index) => <Fragment key={name}>
      {index > 0 && " · "}
      <span className="workspace-token" data-token={name} data-tone={tone}>{value}</span>
    </Fragment>)}
  </p>;
}

export function PrBadge({ workspace, compact = false, nested = false }: { workspace: WorkspaceInfo | undefined; compact?: boolean; nested?: boolean }) {
  const t = useT();
  const pr = prStatus(workspace?.tokens);
  const repo = useRepoPage(workspace, pr !== null);
  if (pr === null) return null;
  const Icon = PR_ICONS[pr.state];
  const number = { number: pr.number };
  const [label, word] = pr.state === "merged" ? [t("Pull request #{number}, merged", number), t("Merged")]
    : pr.state === "closed" ? [t("Pull request #{number}, closed", number), t("Closed")]
    : pr.state === "draft" ? [t("Pull request #{number}, draft", number), t("Draft")]
    : [t("Pull request #{number}, open", number), null];
  const words = {
    ready: t("Ready to merge"), review: t("Waiting for review"), changes: t("Changes requested"), running: t("Checks running"),
    failed: t("Checks failed"), draft: t("Draft"), merged: t("Merged"), closed: t("Closed"),
  };
  const status = words[prStatusWord(pr)];
  const detail = [pr.checks === null ? null : `${t("Checks")} ${pr.checks}`, pr.review?.text, pr.threads].filter(Boolean).join(" · ");
  const spoken = `${label}: ${[status, detail].filter(Boolean).join(" · ")}`;
  const parts = <>
    <span className="pr-badge-mark"><Icon aria-hidden="true" />#{pr.number}</span>
    {!compact && <>
      {word !== null && <span className="pr-badge-state">{word}</span>}
      {pr.checks !== null && <span className="pr-badge-part" data-tone={pr.checksTone}>{pr.checks}</span>}
      {pr.review !== null && <span className="pr-badge-part" data-tone={pr.review.tone}>{pr.review.text}</span>}
      {pr.diff !== null && <span className="pr-badge-part">{pr.diff}</span>}
    </>}
    <StatusTip word={status} detail={[detail]} />
  </>;
  const className = `pr-badge${compact ? " is-compact" : ""}`;
  const href = repo === null ? undefined : `${repo}/pull/${pr.number}`;
  if (nested) {
    const open = (event: MouseEvent): void => {
      if (href === undefined) return;
      event.stopPropagation();
      openExternal(href, "link");
    };
    return <span className={className} data-state={pr.state} data-checks={pr.checksTone} data-testid="pr-badge" data-href={href} onClick={open}>{parts}<span className="visually-hidden">{spoken}</span></span>;
  }
  return (
    <ExternalLink kind="link" className={className} data-state={pr.state} data-checks={pr.checksTone} data-testid="pr-badge"
      href={href} aria-label={spoken} tabIndex={href === undefined ? 0 : undefined}>
      {parts}
    </ExternalLink>
  );
}

export function ContextBadge({ context }: { context?: PaneContext | undefined }) {
  const t = useT();
  const left = context ? contextLeftPercent(context) : null;
  if (!context || left === null || context.window === null) return null;
  const label = `${t("Context {percent}% left", { percent: left })} · ${t("{used} of {window} tokens", { used: formatTokens(context.used), window: formatTokens(context.window) })}`;
  const radius = 6;
  const circumference = 2 * Math.PI * radius;
  return (
    <span className={`context-count${left <= 20 ? " is-low" : ""}`} title={label} aria-label={label} data-testid="context-left">
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <circle className="context-count-track" cx="8" cy="8" r={radius} />
        <circle className="context-count-used" cx="8" cy="8" r={radius}
          strokeDasharray={`${circumference * (100 - left) / 100} ${circumference}`} transform="rotate(-90 8 8)" />
      </svg>{left}%
    </span>
  );
}

/**
 * A worktree workspace's name without what herdr adds to it: the `worktree-` prefix and the four-digit hash after
 * it, only when both are there (`worktree-brave-valley-7fc6`); any other name is kept whole.
 */
export function compactWorktreeName(label: string): string {
  const generated = /^worktree-(.+)-[0-9a-f]{4}$/.exec(label);
  return generated ? generated[1]! : label;
}

/**
 * Whether a branch only repeats a workspace's name: the same text, or for a worktree herdr named
 * (`worktree-brave-valley-7fc6`) its branch `worktree/brave-valley-7fc6` or `brave-valley`, herdr's prefix and hash aside.
 */
export function sameName(branch: string, name: string): boolean {
  if (branch === name) return true;
  const short = compactWorktreeName(name);
  return short !== name && branch.replace(/^worktree[-/]/, "").replace(/-[0-9a-f]{4}$/, "") === short;
}

const BRANCH_KIND = /^(?:feat|feature|fix|bugfix|hotfix|chore|docs|refactor|perf|test|tests|ci|build|style|release)\//;

export function compactBranch(branch: string | null): string | null {
  if (branch === null || branch === "main" || branch === "master") return null;
  return branch.replace(BRANCH_KIND, "") || branch;
}


interface InlineError {
  workspaceId?: string;
  message: string;
  detail: string | null;
}

export function onRowContextMenu(event: MouseEvent<HTMLElement>, toggle: (anchor: HTMLElement, point?: { x: number; y: number }, previousFocus?: HTMLElement | null) => void): void {
  if ((event.target as HTMLElement).closest("input")) return;
  // Chrome and Safari say what pressed; Firefox does not, so there the device's main pointer decides
  const pointer = (event.nativeEvent as PointerEvent).pointerType;
  if (pointer ? pointer === "touch" : window.matchMedia("(pointer: coarse)").matches) return;
  const toggleButton = event.currentTarget.querySelector<HTMLElement>(".row-menu-toggle");
  if (!toggleButton) return;
  const anchor = toggleButton.getClientRects().length > 0 ? toggleButton : event.currentTarget;
  event.preventDefault();
  const box = anchor.getBoundingClientRect();
  toggle(anchor, event.clientX || event.clientY ? { x: event.clientX, y: event.clientY } : { x: box.left, y: box.bottom }, document.activeElement instanceof HTMLElement ? document.activeElement : null);
}

/** `workspaces`: Move to workspace… turned the menu into its second level, the workspaces the tab can go to */
interface AgentMenuState { anchor: HTMLElement; point?: { x: number; y: number }; previousFocus?: HTMLElement | null; paneId: string; title: string; place: string | null; workspaces?: boolean }
interface MenuState { anchor: HTMLElement; point?: { x: number; y: number }; previousFocus?: HTMLElement | null; workspace: WorkspaceInfo; title: string; place: string }
/**
 * What a close takes, read from a roster: the workspace, with a group close the repository's other
 * workspaces as herdr finds them when it closes, and every pane in them by id.
 */
interface CloseScope { workspaceId: string; group: boolean; workspaces: string[]; panes: string[] }

function closeScope(shown: SessionSnapshot | null, workspaceId: string, group: boolean): CloseScope | null {
  const head = shown?.workspaces.find((candidate) => candidate.workspace_id === workspaceId);
  if (!shown || !head) return null;
  const repoKey = head.worktree?.repo_key;
  const others = group && repoKey !== undefined ? shown.workspaces.filter((candidate) => candidate.workspace_id !== workspaceId && candidate.worktree?.repo_key === repoKey) : [];
  const workspaces = [workspaceId, ...others.map((candidate) => candidate.workspace_id)].sort();
  const panes = shown.panes.filter((pane) => workspaces.includes(pane.workspace_id)).map((pane) => pane.pane_id).sort();
  return { workspaceId, group, workspaces, panes };
}

interface ConfirmState { title: string; body: string; action?: string; run: () => Promise<void>;
  closes?: CloseScope; escalation?: { label: string; code: string; run: () => Promise<void> };
  choices?: ConfirmChoice[]; details?: ReactNode }

export interface SidebarProps {
  snapshot: SessionSnapshot | null;
  online: boolean;
  selectedPaneId: string | null;
  actions: AppActions;
  /** this device only watches: the row's menu offers no earlier sessions, which the server refuses it */
  watching?: boolean;
  /** an agent row's own items (Pin, Lock, named groups, Mute alerts), from the state the Agents list changes too (agentOwnMenu.ts) */
  agentOwnItems?: (paneId: string) => RowMenuItem[];
}

export function Sidebar({ snapshot, online, selectedPaneId, actions, watching = false, agentOwnItems }: SidebarProps) {
  const t = useT();
  const { settings } = useSettings();
  const twoLine = settings.sidebarRows === "two";
  // Settings → Appearance → Agents under workspaces, and always with the sidebar switch's Workspaces: that list alone
  // would show no agent at all, where Better Sidebar's Spaces tab lists what runs under each space
  const agentTree = settings.sidebarAgentTree || shownSidebarLists(settings) === "workspaces";
  const machineId = useMachineId();
  const pressPane = useContext(PanePressContext);
  // what the PC's herdr answers for its workspaces (lib/machineContext.tsx): herdr-core has no worktrees, and
  // renames and reorders them only where Ovis keeps its layout
  const { rename: renameOffered, move: moveOffered, arrange, worktrees: worktreesOffered } = useAppLayout();
  const activity = useSidebarActivity();
  const { closeWorkspace, listWorktrees, moveWorkspace, removeWorktree, renameWorkspace } = useMachineApi();
  // the row menu's Earlier sessions needs the PC's bridge to list them (lib/useSessionHistoryOffered.ts)
  const historyOffered = useSessionHistoryOffered(online);
  const loadingWords = useAnnouncedText(snapshot ? null : t("Loading workspaces…"));
  const { repositoryWorkspaces, notCheckout } = useRepositoryWorkspaces({ machineId, snapshot, online, watching, offered: worktreesOffered, listWorktrees });
  const { branches, rememberOpened } = useWorktreeBranches(snapshot, online, true, repositoryWorkspaces, watching, notCheckout);
  const { filter, reportBranches } = useSidebarFilter();
  const filtered = machineFilter(filter, machineId);
  useEffect(() => {
    reportBranches(machineId, new Map([...branches].flatMap(([id, known]) => known.branch ? [[id, known.branch] as const] : [])));
  }, [branches, machineId, reportBranches]);
  const [filterFolds, setFilterFolds] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const filtering = filtered !== null;
  const backgroundApart = settings.sidebarBackgroundWorkspaces;
  const [backgroundCollapsed, setBackgroundCollapsed] = useState(() => storedBackgroundFolded(machineId));
  const [backgroundFilterFold, setBackgroundFilterFold] = useState<boolean | null>(null);
  useEffect(() => {
    if (filtering) return;
    setFilterFolds((current) => current.size === 0 ? current : new Map());
    setBackgroundFilterFold(null);
  }, [filtering]);
  const backgroundFolded = filtering ? backgroundFilterFold ?? false : backgroundCollapsed;
  const toggleBackground = (): void => {
    if (filtering) { setBackgroundFilterFold(!backgroundFolded); return; }
    setBackgroundCollapsed(!backgroundCollapsed);
    try { localStorage.setItem(backgroundFoldKey(machineId), backgroundCollapsed ? "0" : "1"); } catch { /* storage denied: this page keeps it */ }
  };
  const [menu, setMenu] = useState<MenuState | null>(null);
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  // a workspace holding a locked pinned agent (lib/paneLocks.ts) is closed or deleted from no menu here
  const paneLocked = usePaneLocked(machineId);
  const holdsLock = (workspaceIds: readonly string[]): boolean => snapshot?.panes.some((pane) => workspaceIds.includes(pane.workspace_id) && paneLocked(pane.pane_id)) === true;
  // a close goes only over what the user agreed to: read again at each render, the one a confirm's click lands
  // in too, and any workspace or pane come or gone, or a lock landed (from another browser), takes the
  // confirmation away unsent
  const stillAgreed = (agreed: CloseScope): boolean => {
    const now = closeScope(snapshot, agreed.workspaceId, agreed.group);
    return now !== null && JSON.stringify([now.workspaces, now.panes]) === JSON.stringify([agreed.workspaces, agreed.panes]) && !holdsLock(now.workspaces);
  };
  if (confirm?.closes && !stillAgreed(confirm.closes)) setConfirm(null);
  const [worktreeDialog, setWorktreeDialog] = useState<{ mode: WorktreeDialogMode; workspace: WorkspaceInfo } | null>(null);
  // worktrees are not offered to a watching device: one open when this device turns into one closes
  useEffect(() => { if (watching) setWorktreeDialog(null); }, [watching]);
  const [editingWorkspaceId, setEditingWorkspaceId] = useState<string | null>(null);
  const [workspaceLabel, setWorkspaceLabel] = useState("");
  const reorder = useReorderCoordinator();
  const orderVersion = useSyncExternalStore(reorder.subscribe, reorder.version, reorder.version);
  const workspaceOrder = useMemo(() => snapshot ? reorder.order(machineId, snapshot.workspaces.map((workspace) => workspace.workspace_id)) : [],
    [reorder, orderVersion, machineId, snapshot]);
  const [dragWorkspaceId, setDragWorkspaceId] = useState<string | null>(null);
  const [touchDrag, setTouchDrag] = useState<{ source: string; over: string | null } | null>(null);
  const tabDropWorkspaceId = useSyncExternalStore(
    paneDrag.subscribe,
    () => {
      const hit = paneDrag.snapshot()?.workspaceTarget;
      return hit && hit.machineId === machineId ? hit.workspaceId : null;
    },
    () => null,
  );
  // the browser's drag and drop is a mouse's: on a touch screen a long press lifts the row instead
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const sheet = useMediaQuery(SHEET_QUERY);
  const [inlineError, setInlineError] = useState<InlineError | null>(null);
  const rosterId = useId();
  const workspaceRoot = useRef<HTMLDivElement>(null);
  const revealOpenedWorkspace = useRef<string | null>(null);
  const [collapsedWorktrees, setCollapsedWorktrees] = useState<Set<string>>(() => storedWorktreeCollapsed(machineId, snapshot?.workspaces.flatMap((workspace) => workspace.worktree ? [workspace.worktree.repo_key] : []) ?? []));
  const [foldedStacks, setFoldedStacks] = useState<Set<string>>(() => new Set());
  const viewedWorkspaceId = selectedPaneId ? snapshot?.panes.find((pane) => pane.pane_id === selectedPaneId)?.workspace_id : undefined;
  useEffect(() => {
    if (selectedPaneId && viewedWorkspaceId) rememberViewedPane("workspace", machineId, viewedWorkspaceId, selectedPaneId);
  }, [machineId, selectedPaneId, viewedWorkspaceId]);

  const worktreesFolded = (repoKey: string, children: readonly Pick<WorkspaceInfo, "workspace_id">[]): boolean => {
    if (filtered === null) return collapsedWorktrees.has(repoKey);
    return filterFolds.get(repoKey) ?? (collapsedWorktrees.has(repoKey) && !children.some((child) => filtered.revealedWorkspaces.has(child.workspace_id)));
  };
  const toggleWorktrees = (repoKey: string, folded: boolean): void => {
    if (filtered === null) setWorktreeCollapsed(repoKey, !folded);
    else setFilterFolds((current) => new Map(current).set(repoKey, !folded));
  };

  const setWorktreeCollapsed = (repoKey: string, collapsed: boolean): void => {
    setCollapsedWorktrees((current) => {
      if (current.has(repoKey) === collapsed) return current;
      const next = new Set(current);
      if (collapsed) next.add(repoKey); else next.delete(repoKey);
      return next;
    });
    try {
      if (collapsed) localStorage.setItem(worktreeCollapsedKey(machineId, repoKey), "1");
      else localStorage.removeItem(worktreeCollapsedKey(machineId, repoKey));
    } catch {}
  };

  const [foldedAgents, setFoldedAgents] = useState<ReadonlySet<string>>(() => storedAgentsFolded(machineId));
  const agentsFolded = (workspaceId: string, workers: readonly SidebarAgent[]): boolean => {
    if (filtered === null) return foldedAgents.has(workspaceId);
    return filterFolds.get(`agents:${workspaceId}`) ?? (foldedAgents.has(workspaceId) && !workers.some((entry) => filtered.matchedPanes.has(entry.pane.pane_id)));
  };
  const saveAgentsFold = (workspaceId: string, collapsed: boolean): void => {
    const live = new Set(snapshot?.workspaces.map((workspace) => workspace.workspace_id) ?? []);
    const next = new Set([...foldedAgents].filter((id) => live.has(id) && id !== workspaceId));
    if (collapsed) next.add(workspaceId);
    setFoldedAgents(next);
    try { localStorage.setItem(agentsFoldKey(machineId), JSON.stringify([...next])); } catch { /* storage denied: this page keeps it */ }
  };
  const toggleAgents = (workspaceId: string, folded: boolean): void => {
    if (filtered !== null) { setFilterFolds((current) => new Map(current).set(`agents:${workspaceId}`, !folded)); return; }
    saveAgentsFold(workspaceId, !folded);
  };
  const unfoldForNewAgent = (workspaceId: string, repoKey: string | undefined): void => {
    const key = repoKey ?? `agents:${workspaceId}`;
    if (filtered !== null) setFilterFolds((current) => new Map(current).set(key, false));
    if (repoKey !== undefined) setWorktreeCollapsed(repoKey, false);
    else if (foldedAgents.has(workspaceId)) saveAgentsFold(workspaceId, false);
  };

  useEffect(() => {
    if (inlineError === null) return;
    const timer = window.setTimeout(() => setInlineError(null), ERROR_NOTE_MS);
    return () => window.clearTimeout(timer);
  }, [inlineError]);

  useEffect(() => {
    if (!snapshot) return;
    setCollapsedWorktrees((current) => {
      const keys = snapshot.workspaces.flatMap((workspace) => workspace.worktree && !current.has(workspace.worktree.repo_key) ? [workspace.worktree.repo_key] : []);
      const stored = storedWorktreeCollapsed(machineId, keys);
      return stored.size === 0 ? current : new Set([...current, ...stored]);
    });
  }, [snapshot, machineId]);

  const orderedWorkspaces = useMemo(() => {
    if (!snapshot) return [];
    const byId = new Map(snapshot.workspaces.map((workspace) => [workspace.workspace_id, workspace]));
    return workspaceOrder.map((id) => byId.get(id)).filter((workspace): workspace is WorkspaceInfo => workspace !== undefined);
  }, [snapshot, workspaceOrder]);
  const roster = useMemo(() => rosterPanes(snapshot?.panes ?? [], selectedPaneId), [snapshot?.panes, selectedPaneId]);
  const agentRows = useMemo(() => sidebarAgents(snapshot), [snapshot]);
  const agentByPane = useMemo(() => new Map(agentRows.map((entry) => [entry.pane.pane_id, entry])), [agentRows]);
  const agentNames = useMemo(() => workspaceAgentLabels(agentRows), [agentRows]);
  const worktreeGroups = useMemo(() => groupWorktrees(orderedWorkspaces), [orderedWorkspaces]);
  const pins = useSyncExternalStore(subscribeSidebarPins, currentSidebarPins, currentSidebarPins);
  const pinnedIds = useMemo(() => pinnedWorkspaceIds(pins, machineId), [pins, machineId]);
  const shownGroups = useMemo(() => splitPinnedGroups(worktreeGroups, pinnedIds, (workspace) => workspace.workspace_id), [worktreeGroups, pinnedIds]);
  const visibleGroups = useMemo(() => filtered === null ? shownGroups : { pinned: filterWorkspaceGroups(shownGroups.pinned, filtered.workspaces), rest: filterWorkspaceGroups(shownGroups.rest, filtered.workspaces) }, [shownGroups, filtered]);
  const inSight = (group: WorkspaceGroup<WorkspaceInfo>): boolean => [group.workspace, ...group.children].some((member) => member.workspace_id === viewedWorkspaceId
    || (online && roster.some((pane) => pane.workspace_id === member.workspace_id && activity.status(machineId, pane) === "blocked")));
  const hasWorkspacePanes = (workspace: WorkspaceInfo): boolean => roster.some((pane) => pane.workspace_id === workspace.workspace_id);
  const worktreeIds = new Set(worktreeGroups.flatMap((group) => group.children.map((child) => child.workspace_id)));
  type Parts = { people: WorkspaceGroup<WorkspaceInfo>[]; background: WorkspaceGroup<WorkspaceInfo>[]; shown: WorkspaceGroup<WorkspaceInfo>[] };
  const parts = (groups: WorkspaceGroup<WorkspaceInfo>[]): Parts => {
    if (!backgroundApart) return { people: groups, background: [], shown: [] };
    const { people, background } = splitBackgroundGroups(groups, worktreeIds);
    const drawn = background.filter(({ workspace }) => hasWorkspacePanes(workspace));
    return { people, background: drawn, shown: backgroundFolded ? drawn.filter(inSight) : drawn };
  };
  const visibleParts = parts(visibleGroups.rest);
  const movableParts = parts(shownGroups.rest);
  const board = useBoard({ includeArchived: true });
  const { refresh: refreshBoard } = board;
  const menuWorkspaceId = menu?.workspace.workspace_id;
  const linkedCheckouts = JSON.stringify(snapshot?.workspaces.flatMap(({ worktree }) => worktree?.is_linked_worktree ? [worktree.checkout_path] : []).sort() ?? []);
  useEffect(() => {
    if (watching) return;
    void refreshBoard();
    const timer = setInterval(() => void refreshBoard(), BOARD_REFRESH_MS);
    return () => clearInterval(timer);
  }, [watching, refreshBoard, linkedCheckouts]);
  useEffect(() => { if (menuWorkspaceId !== undefined && !watching) void refreshBoard(); }, [menuWorkspaceId, watching, refreshBoard]);

  const stackKey = (task: BoardTask) => `stack:${machineId}\n${task.id}`;
  const isStackFolded = (stack: NonNullable<StackedRow<WorkspaceInfo>["stack"]>): boolean => {
    const key = stackKey(stack.task);
    const folded = foldedStacks.has(key);
    if (filtered === null) return folded;
    return filterFolds.get(key) ?? (folded && !stack.children.some(({ workspace }) => workspace && filtered.revealedWorkspaces.has(workspace.workspace_id)));
  };
  const toggleStack = (stack: NonNullable<StackedRow<WorkspaceInfo>["stack"]>): void => {
    const key = stackKey(stack.task);
    if (filtered !== null) {
      const folded = isStackFolded(stack);
      setFilterFolds((current) => new Map(current).set(key, !folded));
      return;
    }
    setFoldedStacks((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };
  const stackId = (workspace: WorkspaceInfo) => `${rosterId}-stack-${encodeURIComponent(workspace.workspace_id)}`;
  const groups = [...visibleGroups.pinned, ...visibleParts.people, ...visibleParts.shown];
  const stackRows = new Map(groups.map((group) => {
    const folded = worktreesFolded(group.workspace.worktree?.repo_key ?? "", group.children);
    const shown = group.children.filter((child) => (!folded || child.workspace_id === viewedWorkspaceId) && hasWorkspacePanes(child));
    return [group, stackWorkspaces(shown, watching ? [] : board.tasks ?? [], snapshot?.workspaces)] as const;
  }));
  const drawnRows = groups.flatMap((group) => [
    group.workspace.workspace_id,
    ...(stackRows.get(group) ?? []).flatMap(({ workspace, stack }) => {
      const members = stack && !isStackFolded(stack) ? stack.children : [];
      return [workspace.workspace_id, ...members.flatMap((child) => child.workspace?.workspace_id ?? [])];
    }),
  ]).join("\n");
  useEffect(() => publishWorkspaceRows(machineId, drawnRows === "" ? [] : drawnRows.split("\n")), [machineId, drawnRows]);
  const fixedIds = useMemo(() => new Set([...pinnedGroupIds(worktreeGroups, pinnedIds, (workspace) => workspace.workspace_id)].filter((id) => !pinnedIds.includes(id))), [worktreeGroups, pinnedIds]);
  const stillIds = new Set(backgroundFolded ? movableParts.background.flatMap((group) => [group.workspace, ...group.children].map((member) => member.workspace_id)) : []);
  const movableGroups = [...movableParts.people, ...backgroundFolded ? [] : movableParts.background].filter((group) => !fixedIds.has(group.workspace.workspace_id));
  const partOf = (group: WorkspaceGroup<WorkspaceInfo>): boolean => backgroundApart && isBackgroundWorkspace(group.workspace) && !worktreeIds.has(group.workspace.workspace_id);
  // a pin moves the row to the other list, so React draws it anew: the row that had the focus gets it back
  const refocusRow = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = refocusRow.current;
    if (id === null) return;
    refocusRow.current = null;
    workspaceRoot.current?.querySelector<HTMLElement>(`.workspace-group[data-workspace="${CSS.escape(id)}"] > .workspace-header .workspace-select`)?.focus({ preventScroll: true });
  }, [pins]);
  const togglePin = (state: MenuState): void => {
    const id = state.workspace.workspace_id;
    const back = state.previousFocus === undefined ? state.anchor : state.previousFocus;
    if (back?.closest(`.workspace-group[data-workspace="${CSS.escape(id)}"]`)) refocusRow.current = id;
    const live = new Set(snapshot?.workspaces.map((workspace) => workspace.workspace_id) ?? []);
    setSidebarPins(toggleSidebarPin(pruneWorkspacePins(pins, machineId, live), workspacePinKey(machineId, id)));
  };

  useLayoutEffect(() => {
    const id = revealOpenedWorkspace.current;
    if (!id) return;
    const row = [...(workspaceRoot.current?.querySelectorAll<HTMLElement>(".workspace-group") ?? [])].find((candidate) => candidate.dataset.workspace === id);
    const scroller = workspaceRoot.current?.closest<HTMLElement>(".machine-list");
    if (!row || !scroller || scroller.clientHeight === 0) return;
    const item = row.getBoundingClientRect();
    const panel = scroller.getBoundingClientRect();
    if (item.top < panel.top || item.bottom > panel.bottom) {
      scroller.scrollTop += (item.top + item.bottom - panel.top - panel.bottom) / 2;
    }
    revealOpenedWorkspace.current = null;
  }, [snapshot, selectedPaneId, branches]);

  const noteError = (message: string, workspaceId?: string, detail: string | null = null): void => setInlineError({ message, workspaceId, detail });

  /** the pane a workspace's row shows and opens, among the panes the row stands for */
  const currentPane = ({ workspace, panes }: { workspace: WorkspaceInfo; panes: HerdrPane[] }): HerdrPane => {
    const pick = (id: string | null | undefined) => (id ? panes.find((pane) => pane.pane_id === id) : undefined);
    return pick(selectedPaneId)
      ?? pick(lastViewedPane("workspace", machineId, workspace.workspace_id))
      ?? pick(snapshot?.layouts?.find((layout) => layout.tab_id === workspace.active_tab_id)?.focused_pane_id)
      ?? panes.find((pane) => pane.focused)
      ?? panes[0]!;
  };

  const rowMark = (pane: PaneInfo, linked: boolean) => {
    const mark = paneMark(agentByPane.get(pane.pane_id));
    return (
      <span className="sidebar-mark" aria-hidden="true">
        {mark !== null ? <AgentMark agent={mark} size={18} /> : linked ? <GitBranch /> : <Terminal />}
      </span>
    );
  };
  const markName = (pane: PaneInfo): string => {
    const entry = agentByPane.get(pane.pane_id);
    return entry?.agentLabel ?? entry?.canonicalAgent ?? t("Shell");
  };
  const agentsTitle = (workspace: WorkspaceInfo): string | null => {
    const names = agentNames.get(workspace.workspace_id);
    return names ? t("Agents: {names}", { names: names.join(", ") }) : null;
  };

  const closeMenu = useCallback(() => setMenu(null), []);
  // an agent row's menu under its workspace (Agents under workspaces): the tab items of the Agents list's menu
  const [agentMenu, setAgentMenu] = useState<AgentMenuState | null>(null);
  const closeAgentMenu = useCallback(() => setAgentMenu(null), []);
  useEffect(() => {
    if (agentMenu === null) return;
    if (online && agentMenu.anchor.isConnected && snapshot?.panes.some((pane) => pane.pane_id === agentMenu.paneId)) return;
    setAgentMenu(null);
  });
  const agentMenuItems = (state: AgentMenuState): RowMenuItem[] => {
    const pane = snapshot?.panes.find((candidate) => candidate.pane_id === state.paneId);
    if (!pane) return [];
    const target = { machineId, paneId: pane.pane_id };
    const tabLocked = snapshot?.panes.some((candidate) => candidate.tab_id === pane.tab_id && paneLocked(candidate.pane_id)) === true;
    const { renameTabOf, closeTabOf } = actions;
    const own = agentOwnItems?.(pane.pane_id) ?? [];
    return [...own, ...agentTabMenuItems({
      // the menu closes before an item runs: the second level reopens it from the state it had, as the tab row's does
      move: agentMoveTargets(pane).length === 0 ? null : () => setAgentMenu({ ...state, workspaces: true }),
      newTab: () => {
        tally(() => usageCounters.paneUse("new_tab_by_menu", machineId));
        actions.openNewTab({ machineId, workspaceId: pane.workspace_id });
      },
      rename: renameTabOf === null || !renameOffered ? null : () => renameTabOf(target),
      close: closeTabOf === null || tabLocked ? null : () => closeTabOf(target),
      panes: snapshot?.panes.filter((candidate) => candidate.tab_id === pane.tab_id).length ?? 1,
      watching,
      divided: own.length > 0,
      t,
    })];
  };
  const agentMenuMoves = (state: AgentMenuState): RowMenuItem[] => {
    const pane = snapshot?.panes.find((candidate) => candidate.pane_id === state.paneId);
    return pane === undefined ? [] : agentTabMoveItems(agentMoveTargets(pane), (workspaceId) => {
      void actions.moveTabToWorkspace({ machineId, tabId: pane.tab_id, workspaceId, notice: true }).catch(() => undefined);
    });
  };
  // where an agent row's tab can move, as its tab row offers it: a one-pane tab, on a PC whose layout moves tabs
  const agentMoveTargets = (pane: PaneInfo): WorkspaceInfo[] => {
    if (snapshot === null || !moveOffered || snapshot.panes.filter((candidate) => candidate.tab_id === pane.tab_id).length !== 1) return [];
    return moveDestinations(snapshot.workspaces, pane, pane.workspace_id);
  };

  // A close takes the workspace with it, so it asks first, as herdr's ui.confirm_close does.
  const leave = async (close: () => Promise<void>): Promise<void> => {
    await close();
    setConfirm(null);
    focusWorkspaceListToggle();
  };

  const menuItems = (state: MenuState): RowMenuItem[] => {
    const workspace = snapshot?.workspaces.find((candidate) => candidate.workspace_id === state.workspace.workspace_id) ?? state.workspace;
    const panes = snapshot?.panes.filter((pane) => pane.workspace_id === workspace.workspace_id) ?? [];
    const paneCount = Math.max(1, panes.length);
    // a worktree workspace: its checkout can be deleted; the repository's workspace: herdr closes
    // every workspace of the repository with it (any other one on the main checkout too, whatever
    // group it shows under here), and refuses without close_group
    const linked = workspace.worktree?.is_linked_worktree === true;
    const repoKey = workspace.worktree?.repo_key;
    const sameRepo = linked || repoKey === undefined ? [] : (snapshot?.workspaces.filter((candidate) => candidate.workspace_id !== workspace.workspace_id && candidate.worktree?.repo_key === repoKey) ?? []);
    const worktrees = sameRepo.filter((candidate) => candidate.worktree?.is_linked_worktree);
    const otherHeads = sameRepo.length > worktrees.length;
    // making or opening a worktree is a drive feature, and the dialog's checkout list is refused to a watching device
    const worktreeItems: RowMenuItem[] = (workspace.worktree || repositoryWorkspaces.has(workspace.workspace_id)) && !linked && !watching && worktreesOffered ? [
      { id: "new-worktree", label: t("New worktree"), icon: GitBranch, run: () => setWorktreeDialog({ mode: "create", workspace }) },
      { id: "open-worktree", label: t("Open worktree…"), icon: FolderOpen, run: () => setWorktreeDialog({ mode: "open", workspace }) },
    ] : [];
    const closes = [workspace.workspace_id, ...sameRepo.map((candidate) => candidate.workspace_id)];
    const scope = (group: boolean): CloseScope | undefined => closeScope(snapshot, workspace.workspace_id, group) ?? undefined;
    // a snapshot's row, which a herdr-core server draws with its checkout's git identity
    const drawnCheckout: HerdrWorkspaceWorktree | null | undefined = workspace.worktree;
    const confirmedCheckout = drawnCheckout
      ? { expected_checkout: drawnCheckout.checkout_path, ...(drawnCheckout.git_id ? { expected_git_id: drawnCheckout.git_id } : {}) } : {};
    const deleteItems: RowMenuItem[] = linked && worktreesOffered && !holdsLock([workspace.workspace_id]) ? [{
      id: "delete-worktree", label: t("Delete worktree checkout…"), icon: Trash2, danger: true,
      run: () => setConfirm({
        closes: scope(false),
        title: t("Delete the checkout of {name}?", { name: workspace.label }),
        body: t("The folder at {path} is deleted and the workspace closes. The branch stays.", { path: workspace.worktree?.checkout_path ?? "" }),
        action: t("Delete"),
        // the folder this question shows goes with the delete: a server whose workspace names another by now refuses it
        run: () => leave(async () => { await removeWorktree({ workspace_id: workspace.workspace_id, ...confirmedCheckout }); }),
        // git refuses a checkout with unsaved changes: the refusal shows, and the action becomes a forced one
        escalation: { label: t("Delete anyway"), code: "dirty_worktree_requires_force", run: () => leave(async () => { await removeWorktree({ workspace_id: workspace.workspace_id, force: true, ...confirmedCheckout }); }) },
      }),
    }] : [];
    const closeItem: RowMenuItem = { id: "close", label: t("Close workspace"), icon: X, danger: true, divider: true, run: () => setConfirm({
      closes: scope(sameRepo.length > 0),
      title: t("Close workspace {name}?", { name: workspace.label }),
      body: (worktrees.length > 0
        ? t(paneCount === 1
          ? (worktrees.length === 1 ? "{n} pane and {m} worktree workspace close with it; the agents in them stop, and the checkout stays." : "{n} pane and {m} worktree workspaces close with it; the agents in them stop, and the checkouts stay.")
          : (worktrees.length === 1 ? "{n} panes and {m} worktree workspace close with it; the agents in them stop, and the checkout stays." : "{n} panes and {m} worktree workspaces close with it; the agents in them stop, and the checkouts stay."), { n: paneCount, m: worktrees.length })
        : t(paneCount === 1 ? "{n} pane closes with it, and the agent in it stops." : "{n} panes close with it, and the agents in them stop.", { n: paneCount }))
        + (otherHeads ? ` ${t("The other workspaces open on this repository's main checkout close too.")}` : ""),
      run: () => leave(() => closeWorkspace(workspace.workspace_id, sameRepo.length > 0)),
    }) };
    // the fold the row's click works: its worktrees' while it draws them, else its agents' (a group pinned apart, or
    // one the filter keeps without its worktrees, draws none)
    const rowWorktrees = [...visibleGroups.pinned, ...visibleGroups.rest].find((group) => group.workspace.workspace_id === workspace.workspace_id)?.children ?? [];
    const repoFold = repoKey !== undefined && rowWorktrees.length > 0;
    const folded = repoFold && worktreesFolded(repoKey, rowWorktrees);
    // the board's actions on a task's space; every task, the done ones at once too, in the PC's Board tasks
    const task = board.tasks && !watching ? boardTaskOf(workspace, board.tasks.filter((task) => !task.archived)) : null;
    const boardItems = task ? boardTaskItems({ task, board, ask: setConfirm, t, leave }) : [];
    const ownAgents = agentTree ? agentRows.filter((entry) => entry.pane.workspace_id === workspace.workspace_id && (filtered === null || filtered.panes.has(entry.pane.pane_id))) : [];
    const agentsAway = ownAgents.length > 0 && agentsFolded(workspace.workspace_id, ownAgents);
    const pinned = pinnedIds.includes(workspace.workspace_id);
    return [
      pinned
        ? { id: "unpin-workspace", label: t("Unpin workspace"), icon: PinOff, run: () => togglePin(state) }
        : { id: "pin-workspace", label: t("Pin workspace"), icon: Pin, run: () => togglePin(state) },
      // a tab is a drive action, so a watching device is not offered it
      ...(online && !watching ? [{ id: "new-tab", label: t("New tab with agent…"), icon: Bot, run: () => {
        if (agentTree) {
          if (repoFold) { if (folded || collapsedWorktrees.has(repoKey)) unfoldForNewAgent(workspace.workspace_id, repoKey); }
          else if (agentsAway || foldedAgents.has(workspace.workspace_id)) unfoldForNewAgent(workspace.workspace_id, undefined);
        }
        tally(() => usageCounters.paneUse("new_tab_by_menu", machineId));
        actions.openNewTab({ machineId, workspaceId: workspace.workspace_id });
      } }] : []),
      ...(!renameOffered || !renamesWorkspace(workspace.workspace_id) ? [] : [{ id: "rename-workspace", label: t("Rename workspace"), icon: Pencil, run: () => beginWorkspaceRename(workspace) }]),
      // the folder's earlier sessions, listed for the agent of the pane the row opens
      ...(historyOffered && !watching ? [{ id: "session-history", label: t("Earlier sessions…"), icon: History, run: () => actions.openSessionHistory({ machineId, workspaceId: workspace.workspace_id, agent: (panes.length > 0 ? currentPane({ workspace, panes }) : null)?.agent ?? null }) }] : []),
      ...(holdsLock(closes) ? [] : [{ ...closeItem, label: t(sameRepo.length > 0 ? "Close group" : "Close workspace"), divider: false }]),
      ...worktreeItems, ...deleteItems,
      ...(repoFold ? [{ id: "fold", label: t(folded ? "Expand" : "Collapse"), icon: folded ? ChevronRight : ChevronDown, run: () => toggleWorktrees(repoKey, folded) }] : []),
      ...(!repoFold && ownAgents.length > 0 ? [{ id: "fold", label: t(agentsAway ? "Expand" : "Collapse"), icon: agentsAway ? ChevronRight : ChevronDown, run: () => toggleAgents(workspace.workspace_id, agentsAway) }] : []),
      ...boardItems,
    ];
  };

  useEffect(() => {
    if (!menu) return;
    const alive = snapshot?.workspaces.some((workspace) => workspace.workspace_id === menu.workspace.workspace_id);
    if (alive && menu.anchor.isConnected) return;
    setMenu(null);
    focusWorkspaceListToggle();
  });
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const editingRef = useRef({ workspace: editingWorkspaceId });
  editingRef.current = { workspace: editingWorkspaceId };
  const editorOpen = (): boolean => editingRef.current.workspace !== null;

  const beginWorkspaceRename = (workspace: WorkspaceInfo): void => {
    setEditingWorkspaceId(workspace.workspace_id);
    setWorkspaceLabel(workspace.label);
  };

  const saveWorkspaceRename = (workspaceId: string): void => {
    const typed = workspaceLabel;
    const label = typed.trim();
    // herdr would keep an empty name, and the row would show none: the editor stays open
    if (label === "") { noteError(t("A workspace needs a name."), workspaceId); return; }
    setEditingWorkspaceId(null);
    // a name herdr set longer than the field allows is not sent back to be refused
    if (label === snapshotRef.current?.workspaces.find((candidate) => candidate.workspace_id === workspaceId)?.label) return;
    void renameWorkspace(workspaceId, label).catch((reason: unknown) => {
      if (!editorOpen() && snapshotRef.current?.workspaces.some((candidate) => candidate.workspace_id === workspaceId)) {
        setEditingWorkspaceId(workspaceId);
        setWorkspaceLabel(typed);
      }
      const failure = userErrorMessage(reason);
      noteError(t("Rename failed: {reason}", { reason: failure.message }), workspaceId, failure.detail);
    });
  };

  const reorderWorkspaces = (next: string[]): void => {
    if (workspaceMoves(workspaceOrder, next).length === 0) return;
    reorder.reorder(machineId, workspaceOrder, next, (move) => moveWorkspace(move.workspaceId, move.insertIndex)).catch((reason: unknown) => {
      const failure = userErrorMessage(reason);
      noteError(t("Reorder failed: {reason}", { reason: failure.message }), undefined, failure.detail);
    });
  };

  const onDragStart = (event: DragEvent<HTMLElement>, workspaceId: string, paneId: string): void => {
    setDragWorkspaceId(workspaceId);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("application/x-herdr-workspace", JSON.stringify({ machine_id: machineId, workspace_id: workspaceId }));
    event.dataTransfer.setData(PANE_DRAG_TYPE, paneDragData({ machineId, paneId }));
  };

  const onDrop = (event: DragEvent<HTMLElement>, targetWorkspaceId: string): void => {
    // a move waits until the filter is cleared, also one dragged in from another window; the Herdr app's order is its own
    if (filtered !== null || !arrange) return;
    event.preventDefault();
    let payload: { machine_id?: string; workspace_id?: string };
    try { payload = JSON.parse(event.dataTransfer.getData("application/x-herdr-workspace")); } catch { return; }
    if (payload.machine_id !== machineId || typeof payload.workspace_id !== "string") return;
    const sourceId = dragWorkspaceId ?? payload.workspace_id;
    setDragWorkspaceId(null);
    dropVisible(sourceId, targetWorkspaceId);
  };

  // herdr moves only the workspace it is told to, so a group's worktrees
  // (a pinned one too) are moved with it (lib/workspaceOrder.ts).
  const groupIds = (group: (typeof worktreeGroups)[number]): string[] => {
    const whole = worktreeGroups.find((candidate) => candidate.workspace.workspace_id === group.workspace.workspace_id) ?? group;
    return [whole.workspace, ...whole.children].map((workspace) => workspace.workspace_id);
  };
  const moveOrder = (workspaceId: string, direction: -1 | 1): string[] | null => {
    const side = direction === 1 ? "after" : "before";
    const groupIndex = movableGroups.findIndex((group) => group.workspace.workspace_id === workspaceId);
    if (groupIndex >= 0) {
      const target = movableGroups[groupIndex + direction];
      return target && partOf(target) === partOf(movableGroups[groupIndex]!) ? placeBlock(workspaceOrder, groupIds(movableGroups[groupIndex]!), groupIds(target), side) : null;
    }
    const parent = movableGroups.find((group) => group.children.some((child) => child.workspace_id === workspaceId));
    if (!parent) return null;
    const sibling = parent.children[parent.children.findIndex((child) => child.workspace_id === workspaceId) + direction];
    return sibling ? placeBlock(workspaceOrder, [workspaceId], [sibling.workspace_id], side) : null;
  };
  const moveVisible = (workspaceId: string, direction: -1 | 1): void => {
    const pinnedIndex = shownGroups.pinned.findIndex((group) => group.workspace.workspace_id === workspaceId);
    if (pinnedIndex >= 0) {
      const target = shownGroups.pinned[pinnedIndex + direction];
      if (target) setSidebarPins(reorderWorkspacePins(currentSidebarPins(), machineId, workspaceId, target.workspace.workspace_id));
      return;
    }
    const next = moveOrder(workspaceId, direction);
    if (next !== null) reorderWorkspaces(next);
  };

  const pinnedDropTarget = (sourceId: string, targetId: string): WorkspaceGroup<WorkspaceInfo> | undefined =>
    pinnedIds.includes(sourceId) && sourceId !== targetId
      ? shownGroups.pinned.find((group) => group.workspace.workspace_id !== sourceId && (group.workspace.workspace_id === targetId || group.children.some((child) => child.workspace_id === targetId)))
      : undefined;
  const dropVisible = (sourceId: string, targetId: string): void => {
    const target = pinnedDropTarget(sourceId, targetId);
    if (target) {
      setSidebarPins(reorderWorkspacePins(currentSidebarPins(), machineId, sourceId, target.workspace.workspace_id));
      return;
    }
    const next = dropOrder(sourceId, targetId);
    if (next !== null) reorderWorkspaces(next);
  };

  const dropOrder = (sourceId: string, targetId: string): string[] | null => {
    const sourceGroup = movableGroups.find((group) => group.workspace.workspace_id === sourceId);
    if (sourceGroup) {
      const targetGroup = movableGroups.find((group) => group.workspace.workspace_id === targetId || group.children.some((child) => child.workspace_id === targetId));
      if (!targetGroup || targetGroup === sourceGroup || partOf(targetGroup) !== partOf(sourceGroup)) return null;
      const movingDown = workspaceOrder.indexOf(sourceId) < workspaceOrder.indexOf(targetGroup.workspace.workspace_id);
      return placeBlock(workspaceOrder, groupIds(sourceGroup), groupIds(targetGroup), movingDown ? "after" : "before");
    }
    const parent = movableGroups.find((group) => group.children.some((child) => child.workspace_id === sourceId));
    if (!parent || sourceId === targetId || !parent.children.some((child) => child.workspace_id === targetId)) return null;
    const movingDown = workspaceOrder.indexOf(sourceId) < workspaceOrder.indexOf(targetId);
    return placeBlock(workspaceOrder, [sourceId], [targetId], movingDown ? "after" : "before");
  };

  const touchHandlers = useRef<Parameters<typeof watchTouchReorder>[1] | null>(null);
  touchHandlers.current = {
    canLift: (id) => editingWorkspaceId !== id && !fixedIds.has(id) && !stillIds.has(id) && filtered === null && arrange,
    onLift: (id) => { setMenu(null); setTouchDrag({ source: id, over: id }); },
    onOver: (id) => setTouchDrag((current) => current && { ...current, over: id }),
    onDrop: (id, target) => {
      setTouchDrag(null);
      if (target !== null && target !== id) dropVisible(id, target);
    },
    onCancel: () => setTouchDrag(null),
  };
  useEffect(() => {
    const root = workspaceRoot.current;
    if (!root) return;
    return watchTouchReorder(root, {
      canLift: (id) => touchHandlers.current?.canLift(id) ?? false,
      onLift: (id) => touchHandlers.current?.onLift(id),
      onOver: (id) => touchHandlers.current?.onOver(id),
      onDrop: (id, target) => touchHandlers.current?.onDrop(id, target),
      onCancel: () => touchHandlers.current?.onCancel(),
    });
  }, []);

  const dropMark = ((): { id: string; side: "before" | "after"; children: boolean } | null => {
    if (!touchDrag?.over || touchDrag.over === touchDrag.source) return null;
    const pinnedTarget = pinnedDropTarget(touchDrag.source, touchDrag.over);
    if (pinnedTarget) {
      const down = pinnedIds.indexOf(touchDrag.source) < pinnedIds.indexOf(pinnedTarget.workspace.workspace_id);
      return { id: pinnedTarget.workspace.workspace_id, side: down ? "after" : "before", children: down && pinnedTarget.children.length > 0 };
    }
    if (dropOrder(touchDrag.source, touchDrag.over) === null) return null;
    const down = workspaceOrder.indexOf(touchDrag.source) < workspaceOrder.indexOf(touchDrag.over);
    const sourceGroup = movableGroups.some((group) => group.workspace.workspace_id === touchDrag.source);
    const targetGroup = sourceGroup ? movableGroups.find((group) => group.workspace.workspace_id === touchDrag.over || group.children.some((child) => child.workspace_id === touchDrag.over)) : undefined;
    if (targetGroup) {
      const groupDown = workspaceOrder.indexOf(touchDrag.source) < workspaceOrder.indexOf(targetGroup.workspace.workspace_id);
      return { id: targetGroup.workspace.workspace_id, side: groupDown ? "after" : "before", children: groupDown && targetGroup.children.length > 0 };
    }
    return { id: touchDrag.over, side: down ? "after" : "before", children: false };
  })();

  const onRowKeyDown = (event: KeyboardEvent<HTMLDivElement>, workspaceId: string): void => {
    if (filtered !== null || !arrange || !event.altKey || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
    event.preventDefault();
    moveVisible(workspaceId, event.key === "ArrowUp" ? -1 : 1);
  };

  const renderAgentRow = (entry: SidebarAgent) => {
    const { pane, agent } = entry;
    const selected = pane.pane_id === selectedPaneId;
    const title = pane.label?.trim() || agent?.title?.trim() || pane.title?.trim() || displayPaneTitle(pane);
    const tabName = agentTabName(entry.tab, snapshot?.tabs.filter((tab) => tab.workspace_id === pane.workspace_id) ?? [], t);
    const name = agent?.name?.trim() || null;
    const place = [...new Set([name, tabName])].filter((part): part is string => part !== null && part !== title).join(" · ") || null;
    const kind = entry.agentLabel ?? entry.canonicalAgent;
    const mark = paneMark(entry);
    const context = filtered !== null && !filtered.matchedPanes.has(pane.pane_id);
    const agentMenuOpen = agentMenu?.paneId === pane.pane_id;
    const toggleAgentMenu = (anchor: HTMLElement, point?: { x: number; y: number }, previousFocus?: HTMLElement | null): void =>
      setAgentMenu(agentMenuOpen ? null : { anchor, point, previousFocus, paneId: pane.pane_id, title, place });
    return <li key={pane.pane_id} className={`workspace-agent${selected ? " is-selected" : ""}${context ? " is-filter-context" : ""}`} data-agent-pane={pane.pane_id}
      onMouseDownCapture={(event) => { if (online && (event.button === 2 || (event.button === 0 && event.ctrlKey))) event.preventDefault(); }}
      onContextMenu={online ? (event) => onRowContextMenu(event, toggleAgentMenu) : undefined}>
      <button type="button" className="workspace-agent-select" disabled={!online} aria-current={selected ? "true" : undefined}
        title={[...new Set([title, kind, name, tabName, pane.cwd].filter(Boolean))].join(" — ")}
        draggable={online && !coarsePointer}
        onDragStart={(event) => {
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData(PANE_DRAG_TYPE, paneDragData({ machineId, paneId: pane.pane_id }));
        }}
        onPointerDown={(event) => { if (event.button === 0 && !event.ctrlKey && !selected && pane.agent != null) pressPane?.(machineId, pane.pane_id); }}
        onClick={() => actions.selectPane(pane.pane_id)}
      >
        <span className="sidebar-mark" aria-hidden="true">{mark !== null ? <AgentMark agent={mark} size={18} /> : <Terminal />}</span>
        {kind && kind !== title && <span className="visually-hidden">{kind}: </span>}
        <span className="workspace-agent-title">{title}</span>
        {place && <span className="workspace-agent-place">{place}</span>}
        {context && selected && <span className="sidebar-filter-note">{t("Selected")}</span>}
        {/* the counts give way before the title in a narrow sidebar: cut at the row's trailing cell, never over it */}
        <span className="workspace-agent-badges">
          <BackgroundBadge count={online ? pane.background_tasks : 0} />
          <PlanBadge plan={online ? pane.plan : undefined} />
          <ContextBadge context={online && settings.sidebarContext ? pane.context : undefined} />
        </span>
        <span className="sidebar-pane-meta">{online && pane.restore_error ? <RestoreErrorBadge reason={pane.restore_error} /> : <StatusBadge compact status={online ? activity.status(machineId, pane) : undefined} />}</span>
      </button>
      {online && <div className="workspace-agent-actions">
        <button type="button" className="sidebar-row-action row-menu-toggle" aria-label={t("More for {title}", { title })} aria-haspopup={sheet ? "dialog" : "menu"} aria-expanded={agentMenuOpen} onClick={(event) => toggleAgentMenu(event.currentTarget)}>
          <Ellipsis aria-hidden="true" />
        </button>
      </div>}
    </li>;
  };

  const waitsText = (task: BoardTask) => !task.merged && task.waitsFor.length > 0
    ? t("waits for {names}", { names: task.waitsFor.join(", ") }) : null;
  const stackProgressText = ({ merged, n, next }: StackProgress) => next
    ? t("{merged} of {n} merged, next: {name}", { merged, n, name: next.name }) : t("{merged} of {n} merged", { merged, n });

  const renderWorkspaceRow = (workspace: WorkspaceInfo, children: WorkspaceInfo[] = [], nested = false, drop?: "before" | "after",
    stack: StackedRow<WorkspaceInfo>["stack"] = null, layer: StackChild<WorkspaceInfo> | null = null) => {
    const panes = roster.filter((pane) => pane.workspace_id === workspace.workspace_id);
    if (panes.length === 0) return null;
    const pane = currentPane({ workspace, panes });
    const allWorkers = agentTree ? agentRows.filter((entry) => entry.pane.workspace_id === workspace.workspace_id && (filtered === null || filtered.panes.has(entry.pane.pane_id))) : [];
    const workerSelected = allWorkers.some((entry) => entry.pane.pane_id === selectedPaneId);
    const selected = panes.some((candidate) => candidate.pane_id === selectedPaneId);
    const repoKey = workspace.worktree?.repo_key;
    const linked = workspace.worktree?.is_linked_worktree === true;
    const branch = branches.get(workspace.workspace_id);
    const branchTitle = branch?.branch ?? (branch?.isDetached ? t("Detached HEAD") : null);
    // the row says the workspace's name, the one its owner gave it or herdr made from the branch
    const rowTitle = workspace.label;
    const secondaryBranch = linked && branchTitle && workspace.label !== branchTitle && workspace.label !== worktreeLabel(branchTitle) ? branchTitle : null;
    // Compact rows keep the workspace's name without herdr's worktree prefix and hash; a different branch goes below it.
    const compact = !twoLine;
    // only a worktree herdr opened has a name it made: a name the user chose is drawn whole
    const shownTitle = compact && linked ? compactWorktreeName(rowTitle) : rowTitle;
    const tailBranch = compact ? compactBranch(branchTitle) : null;
    const branchTail = tailBranch !== null && branchTitle !== null && !sameName(branchTitle, rowTitle) && tailBranch !== worktreeLabel(shownTitle) ? tailBranch : null;
    const branchNote = branchTitle && branchTitle !== workspace.label ? branchTitle : null;
    const paths = [...new Set([workspace.worktree?.checkout_path, pane.cwd].filter((path): path is string => Boolean(path)))];
    const context = filtered !== null && !filtered.matchedWorkspaces.has(workspace.workspace_id);
    const collapsed = children.length > 0 && repoKey !== undefined && worktreesFolded(repoKey, children);
    const repoFold = children.length > 0 && repoKey !== undefined;
    const foldable = allWorkers.length > 0;
    const agentsAway = foldable && (repoFold
      ? collapsed && (filtered === null || filterFolds.has(repoKey) || !allWorkers.some((entry) => filtered.matchedPanes.has(entry.pane.pane_id)))
      : agentsFolded(workspace.workspace_id, allWorkers));
    const workers = agentsAway ? [] : allWorkers;
    const toggleFold = (): void => { if (repoFold) toggleWorktrees(repoKey, collapsed); else toggleAgents(workspace.workspace_id, agentsAway); };
    // a folded group's parent stands for its worktrees too, as herdr's collapsed parent does:
    // a checkout that waits or has finished must not hide behind the fold
    const stackFolded = stack !== null && isStackFolded(stack);
    const foldedChildren = stackFolded ? stack.children : [];
    const foldedWorkspaces = collapsed ? children : foldedChildren.flatMap((child) => child.workspace ?? []);
    const statusPanes = [...panes, ...foldedWorkspaces.flatMap((child) => roster.filter((candidate) => candidate.workspace_id === child.workspace_id))];
    const status = online ? rollupAgentStatus({ panes: statusPanes, agentRows, statusOf: (candidate) => activity.status(machineId, candidate) }) : undefined;
    // Two lines lead with the workspace's name, as herdr's sidebar does, and say under it what the pane it opens is on;
    // a shell's "~" (its home folder) names nothing, nor does the pane id a pane without a title falls back to
    const shownPaneTitle = displayPaneTitle(pane);
    const saysPane = shownPaneTitle !== pane.pane_id && (Boolean(pane.label?.trim()) || !isHomeTitle(shownPaneTitle));
    const place = twoLine ? unsaidLine(rowTitle, [saysPane ? shownPaneTitle : null, secondaryBranch, pane.cwd ? folderName(pane.cwd) : null]) : null;
    const text = workspaceRowText({ title: twoLine ? rowTitle : shownTitle, place: place ?? branchTail ?? "" });
    const foldedWorktreeCount = collapsed ? children.filter((child) => child.workspace_id !== viewedWorkspaceId).length : 0;
    const foldedCount = foldedWorktreeCount + (agentsAway ? allWorkers.length : 0) + foldedChildren.length;
    const layerNote = layer ? waitsText(layer.task) : null;
    const stackNote = stack ? stackProgressText(stack.progress) : layerNote;
    const editingWorkspace = editingWorkspaceId === workspace.workspace_id;
    // a row that cannot move still drags its pane into half of the pane area; on herdr-core only the move is off
    const placed = fixedIds.has(workspace.workspace_id) || stillIds.has(workspace.workspace_id) || filtered !== null;
    const fixed = placed || !arrange;
    const filterNote = context && selected ? <span className="sidebar-filter-note">{t("Selected")}</span> : null;
    const menuOpen = menu?.workspace.workspace_id === workspace.workspace_id;
    const contentsId = `${rosterId}-worktrees-${encodeURIComponent(workspace.workspace_id)}`;
    const unfolded = children.length > 0 && repoKey !== undefined && !collapsed;
    const face = <WorkspaceFavicon root={workspace.worktree?.checkout_path ?? pane.cwd ?? null} fallback={<span className="sidebar-mark workspace-folder" aria-hidden="true">{unfolded ? <FolderOpen /> : <Folder />}</span>} />;
    const toggleMenu = (anchor: HTMLElement, point?: { x: number; y: number }, previousFocus?: HTMLElement | null): void => setMenu(menuOpen ? null : { anchor, point, previousFocus, workspace, title: rowTitle, place: [branchNote, ...paths].filter(Boolean).join(" · ") || workspace.label });
    const tabDrop = online && !watching && tabDropWorkspaceId === workspace.workspace_id;
    // a task's space the board is working on (an archive, a remove): greyed and inert until it answers
    const boardPending = workspace.worktree?.is_linked_worktree ? [...board.pendingAll.entries()].find(([key, entry]) => key.startsWith(`${machineId}\n`) && entry.worktree === workspace.worktree!.checkout_path)?.[1] : undefined;
    return <li
      aria-busy={boardPending ? true : undefined}
      className={`workspace workspace-group pane-item${boardPending ? " is-board-pending" : ""}${selected ? " is-selected" : ""}${workerSelected ? " has-selected-agent" : ""}${collapsed ? " is-collapsed" : ""}${context ? " is-filter-context" : ""}${dragWorkspaceId === workspace.workspace_id ? " is-dragging" : ""}${touchDrag?.source === workspace.workspace_id ? " is-lifted" : ""}${tabDrop ? " is-tab-drop" : ""}`}
      key={workspace.workspace_id}
      data-workspace={workspace.workspace_id}
      data-branch={branchTitle ?? undefined}
      data-drop={drop}
      onDragOver={(event) => { event.preventDefault(); event.dataTransfer.dropEffect = "move"; }}
      onDrop={(event) => onDrop(event, workspace.workspace_id)}
    >
      <div className="workspace-header" inert={boardPending !== undefined}
        onMouseDownCapture={(event) => { if ((event.button === 2 || (event.button === 0 && event.ctrlKey)) && !(event.target as HTMLElement).closest("input")) event.preventDefault(); }}
        onContextMenu={(event) => onRowContextMenu(event, toggleMenu)}>
        {/* a workspace leads with its own face, the project's icon or else a folder; when linked
            worktrees sit under it, that face is also the fold, and turns to an open or closed folder under a pointer */}
        {stack && stack.children.length > 0 && <button
          type="button"
          className="sidebar-row-action task-stack-toggle"
          aria-label={t("Child tasks for {name}", { name: stack.task.name })}
          aria-expanded={!stackFolded}
          aria-controls={stackId(workspace)}
          onClick={() => toggleStack(stack)}
        >{stackFolded ? <ChevronRight aria-hidden="true" /> : <ChevronDown aria-hidden="true" />}</button>}
        {!nested && (repoFold ? <button
          type="button"
          className="sidebar-row-action workspace-toggle"
          aria-label={collapsed ? t("Expand worktrees of {name}", { name: workspace.label }) : t("Collapse worktrees of {name}", { name: workspace.label })}
          title={collapsed ? t("Expand worktrees of {name}", { name: workspace.label }) : t("Collapse worktrees of {name}", { name: workspace.label })}
          aria-expanded={!collapsed}
          aria-controls={contentsId}
          onClick={() => toggleWorktrees(repoKey, collapsed)}
        >{face}<span className="workspace-toggle-fold" aria-hidden="true">{collapsed ? <Folder /> : <FolderOpen />}</span></button> : face)}
        <div
          className="pane-select workspace-select"
          role="button"
          tabIndex={0}
          draggable={!coarsePointer && !editingWorkspace && !placed}
          onDragStart={(event) => { if (!editingWorkspace) onDragStart(event, workspace.workspace_id, pane.pane_id); }}
          onDragEnd={() => setDragWorkspaceId(null)}
          aria-keyshortcuts={fixed ? undefined : "Alt+ArrowUp Alt+ArrowDown"}
          aria-description={fixed ? undefined : `${t("Reorder workspace {name}", { name: workspace.label })} · ${t("Drag to reorder · Alt+↑/↓")}`}
          data-pane={pane.pane_id}
          aria-current={selected ? "true" : undefined}
          aria-expanded={foldable ? !agentsAway : undefined}
          title={[`${pane.pane_id} — ${rowTitle}`, branchNote, ...paths, paneTitle(pane), agentsTitle(workspace)].filter(Boolean).join(" — ")}
          onPointerDown={(event) => { if (!foldable && event.button === 0 && !event.ctrlKey && !selected && pane.agent != null) pressPane?.(machineId, pane.pane_id); }}
          onClick={() => { if (foldable) toggleFold(); else actions.selectPane(pane.pane_id); }}
          onKeyDown={(event) => {
            onRowKeyDown(event, workspace.workspace_id);
            if (event.defaultPrevented) return;
            if (foldable && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
              event.preventDefault();
              // judged by what the row says (its agents shown or not): under a filter a folded repository can show its
              // agents, and then ArrowLeft folds them away again rather than opening the worktrees
              if ((event.key === "ArrowLeft") === agentsAway) return;
              if (repoFold) toggleWorktrees(repoKey, event.key === "ArrowRight");
              else toggleFold();
              return;
            }
            if (event.key !== "Enter" && event.key !== " ") return;
          event.preventDefault();
          if (foldable) toggleFold(); else actions.selectPane(pane.pane_id);
        }}
      >
        {/* a compact top-level row keeps its face alone; a worktree, which has none, keeps its mark */}
        {(!compact || nested) && rowMark(pane, workspace.worktree?.is_linked_worktree === true)}
        {editingWorkspace ? <input
          className="input workspace-rename-input"
          aria-label={t("Workspace name")}
          autoFocus
          maxLength={MAX_LABEL_CHARS}
          value={workspaceLabel}
          onClick={(event) => event.stopPropagation()}
          onChange={(event) => setWorkspaceLabel(event.target.value)}
          onBlur={() => setEditingWorkspaceId(null)}
            onKeyDown={(event) => {
              event.stopPropagation();
              if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
              if (event.key === "Enter") saveWorkspaceRename(workspace.workspace_id);
              if (event.key === "Escape") setEditingWorkspaceId(null);
            }}
          /> : <span className={`workspace-copy${twoLine ? " is-two-line" : ""}`}>
            <span className="workspace-line">
              {layer && <span className="workspace-stack-layer">{layer.layer}</span>}
              <span className="workspace-name" title={rowTitle}>{text.title}</span>
              {foldedCount > 0 && <span className="workspace-fold-count" aria-hidden="true">+{foldedCount}</span>}
              {filterNote}
            </span>
            <span className="workspace-details">
              {text.key && <span className="workspace-key">{text.key}</span>}
              {online && <BackgroundBadge count={pane.background_tasks} />}
              {online && <span className="sidebar-pr"><PaneLeadBadge machineId={machineId} paneId={pane.pane_id} /></span>}
              {text.place && <span className={twoLine ? "workspace-place" : "workspace-branch-tail"} title={text.place}>{text.place}</span>}
            </span>
          </span>}
          <span className="sidebar-pane-meta">
            <span className="visually-hidden">{markName(pane)}</span>
            {online && pane.restore_error ? <RestoreErrorBadge reason={pane.restore_error} /> : <StatusBadge compact status={status} />}
          </span>
        </div>
        <div className="workspace-actions">
          <button type="button" className="sidebar-row-action row-menu-toggle" aria-label={t("More for {title}", { title: rowTitle })} aria-haspopup={sheet ? "dialog" : "menu"} aria-expanded={menuOpen} onClick={(event) => toggleMenu(event.currentTarget)}>
            <Ellipsis aria-hidden="true" />
          </button>
        </div>
      </div>
      <WorkspaceTokens workspace={workspace} />
      <PrBadge workspace={workspace} />
      {stackNote && <p className="workspace-stack-note">{stackNote}</p>}
      {boardPending && <p className="workspace-board-pending" role="status">{boardPending.word}</p>}
      {inlineError?.workspaceId === workspace.workspace_id && <p className="sidebar-inline-error" role="alert">{inlineError.message}{inlineError.detail !== null && <><br /><code>{inlineError.detail}</code></>}</p>}
      {/* the worktrees drawn under it go on from the same branch: the last agent is a tee, not an elbow */}
      {workers.length > 0 && <ul className="workspace-agents" aria-label={t("Agents in {name}", { name: rowTitle })} data-more={children.some((child) => !collapsed || roster.some((candidate) => candidate.workspace_id === child.workspace_id && candidate.pane_id === selectedPaneId)) ? "" : undefined}>{workers.map(renderAgentRow)}</ul>}
    </li>;
  };

  const renderQueuedChild = ({ task, layer }: StackChild<WorkspaceInfo>) => {
    const waits = waitsText(task);
    const settledStatus = task.merged ? "done" : "idle";
    const label = task.merged ? t("Merged") : waits ?? task.state;
    const pending = board.pending(task.id);
    return <li key={task.id} className={`workspace task-stack-queued${pending ? " is-board-pending" : ""}`} data-task={task.id} aria-busy={pending ? true : undefined}>
      <div className="workspace-header">
        <span className="workspace-copy">
          <span className="workspace-line">
            <span className="workspace-stack-layer">{layer}</span>
            <span className="workspace-stack-task">{task.name}</span>
            {task.merged && <span className="workspace-stack-task" aria-hidden="true">{label}</span>}
          </span>
          <span className="workspace-name" title={task.title}>{task.title}</span>
        </span>
        <span className="sidebar-pane-meta">
          <StatusBadge compact status={waits ? "waiting" : settledStatus} label={label} />
        </span>
      </div>
      {waits && <p className="workspace-stack-note">{waits}</p>}
      {pending && <p className="workspace-board-pending" role="status">{pending.word}</p>}
    </li>;
  };

  const renderGroup = (group: WorkspaceGroup<WorkspaceInfo>) => {
    const { workspace, children } = group;
    const rows = stackRows.get(group) ?? [];
    const childrenHidden = rows.length === 0;
    const afterChildren = dropMark?.id === workspace.workspace_id && dropMark.children;
    return <Fragment key={workspace.workspace_id}>
      {renderWorkspaceRow(workspace, children, false, dropMark?.id === workspace.workspace_id && (!dropMark.children || childrenHidden) ? dropMark.side : undefined)}
      {children.length > 0 && <li
        className="worktree-children"
        id={`${rosterId}-worktrees-${encodeURIComponent(workspace.workspace_id)}`}
        hidden={childrenHidden}
        data-drop={afterChildren && !childrenHidden ? "after" : undefined}
      ><ul className="workspace-list">
        {rows.map(({ workspace: row, stack }) => <Fragment key={row.workspace_id}>
          {renderWorkspaceRow(row, [], true, dropMark?.id === row.workspace_id ? dropMark.side : undefined, stack)}
          {stack && stack.children.length > 0 && <li className="task-stack-children" id={stackId(row)} hidden={isStackFolded(stack)}>
            <ul className="workspace-list">{stack.children.map((child) => child.workspace
              ? renderWorkspaceRow(child.workspace, [], true, dropMark?.id === child.workspace.workspace_id ? dropMark.side : undefined, null, child)
              : renderQueuedChild(child))}</ul>
          </li>}
        </Fragment>)}
      </ul></li>}
    </Fragment>;
  };

  return (
    <div className={`machine-workspaces${twoLine ? " is-two-line" : ""}`} data-machine={online && !watching ? machineId : undefined} ref={workspaceRoot}>
      <nav className="sidebar-list" aria-label={t("Herdr workspaces")}>
        <>
          <p className={loadingWords === null ? "visually-hidden" : "tree-state"} role="status">{loadingWords}</p>
          {snapshot && snapshot.workspaces.length === 0 && (
            <div className="tree-state-empty">
              <p className="tree-state" role="status">{t("No workspaces yet")}</p>
              <button type="button" className="btn" onClick={() => { tally(() => actions.counted?.("new_workspace", "button")); actions.openNewSession(); }}><Plus aria-hidden="true" />{t("New workspace")}</button>
            </div>
          )}
          {visibleGroups.pinned.some(({ workspace }) => roster.some((pane) => pane.workspace_id === workspace.workspace_id)) && <>
            <p className="sidebar-pinned-label" aria-hidden="true"><span><Pin />{t("Pinned")}</span></p>
            <ul className="workspace-list workspace-list-pinned sidebar-pinned" aria-label={t("Pinned")}>{visibleGroups.pinned.map(renderGroup)}</ul>
          </>}
          <ul className="workspace-list">{visibleParts.people.map(renderGroup)}</ul>
          {visibleParts.background.length > 0 && <>
            <button type="button" className="workspace-background-toggle" aria-expanded={!backgroundFolded} aria-controls={`${rosterId}-background`} onClick={toggleBackground}>
              {backgroundFolded ? <ChevronRight className="workspace-background-caret" aria-hidden="true" /> : <ChevronDown className="workspace-background-caret" aria-hidden="true" />}
              <span>{t("Background workspaces")}</span><span className="workspace-background-count">{visibleParts.background.length}</span>
            </button>
            <ul className="workspace-list workspace-list-background" id={`${rosterId}-background`} aria-label={t("Background workspaces")}>{visibleParts.shown.map(renderGroup)}</ul>
          </>}
          {inlineError && inlineError.workspaceId === undefined && (
            <p className="sidebar-inline-error" role="alert">{inlineError.message}{inlineError.detail !== null && <><br /><code>{inlineError.detail}</code></>}</p>
          )}
          <BoardNoteView board={board} />
        </>
      </nav>
      {/* the menu names the workspace it is for above its items (G-022): the popover covers the row */}
      {menu && <RowMenu anchor={menu.anchor} point={menu.point} restoreFocusTo={menu.previousFocus} title={menu.title} subtitle={menu.place} items={menuItems(menu)} onClose={closeMenu}
        header={<span className="row-menu-target"><span className="row-menu-target-name" title={menu.title}>{menu.title}</span>{menu.place && <span className={`row-menu-target-place${menu.place === menu.workspace.label ? "" : " is-literal"}`} title={menu.place}>{menu.place}</span>}</span>} />}
      {agentMenu?.workspaces && <RowMenu key="workspaces" anchor={agentMenu.anchor} point={agentMenu.point} restoreFocusTo={agentMenu.previousFocus} title={t("Move {tab} to", { tab: agentMenu.title })} onClose={closeAgentMenu}
        header={<span className="row-menu-target"><span className="row-menu-target-name">{t("Move {tab} to", { tab: agentMenu.title })}</span></span>}
        items={agentMenuMoves(agentMenu)} />}
      {agentMenu && !agentMenu.workspaces && <RowMenu key="agent" anchor={agentMenu.anchor} point={agentMenu.point} restoreFocusTo={agentMenu.previousFocus} title={agentMenu.title} subtitle={agentMenu.place ?? undefined} items={agentMenuItems(agentMenu)} onClose={closeAgentMenu}
        header={<span className="row-menu-target"><span className="row-menu-target-name" title={agentMenu.title}>{agentMenu.title}</span>{agentMenu.place && <span className="row-menu-target-place" title={agentMenu.place}>{agentMenu.place}</span>}</span>} />}
      {confirm && <ConfirmDialog title={confirm.title} body={confirm.body} confirmLabel={confirm.action ?? t("Close")} onConfirm={confirm.run}
        choices={confirm.choices} escalation={confirm.escalation} onClose={() => setConfirm(null)}
      >{confirm.details}</ConfirmDialog>}
      {worktreeDialog && <WorktreeDialog mode={worktreeDialog.mode} workspace={worktreeDialog.workspace} workspaces={snapshot?.workspaces ?? []} onClose={() => setWorktreeDialog(null)} onOpenPane={(paneId) => { setWorktreeDialog(null); actions.selectPane(paneId); }} onOpened={(opened) => {
        rememberOpened(opened);
        revealOpenedWorkspace.current = opened.workspace_id;
        const repoKey = worktreeDialog.workspace.worktree?.repo_key;
        if (repoKey) toggleWorktrees(repoKey, true);
        setWorktreeDialog(null);
        if (opened.agent_started === true) actions.agentStarted(machineId, opened.pane_id);
        actions.selectPane(opened.pane_id);
      }} />}
    </div>
  );
}
