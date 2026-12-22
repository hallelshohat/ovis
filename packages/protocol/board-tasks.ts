/**
 * The herdr-projects work board's tasks, as the sidebar acts on them: the board's own CLI does
 * every action (server/board-routes.ts), so nothing here keeps a task's state. A task's space is
 * the herdr workspace on the task's own checkout, which is how a sidebar row finds its task.
 */

import { z } from "zod";

export interface BoardMessage { from: string; to: string; at: number; text: string }

/** One task from the board's machine list. */
export interface BoardTask {
  /** `<repo>/<n>`, as the board names it in its JSON */
  id: string;
  name: string;
  parent: string | null;
  waitsFor: string[];
  merged: boolean;
  archived: boolean;
  messages: BoardMessage[];
  /** idle, working, blocked, done or error */
  state: string;
  /** the board's step: `approval` waits for a merge, `plan` for a yes to the plan, `asks` for an answer */
  stage: string;
  /** while it asks: `question`, `permission` or `auth`; empty otherwise */
  kind: string;
  title: string;
  /** the task's checkout; null when it has none */
  worktree: string | null;
  /** its pull request and the commit its review passed: what a merge's yes was shown, checked again by the board */
  pr: string | null;
  reviewedHead: string | null;
}

export type BoardTaskAction = "archive" | "restore" | "clear" | "stop" | "approve";
export const FAMILY_ACTIONS = ["archive", "restore", "clear"] as const;
export type BoardFamilyAction = typeof FAMILY_ACTIONS[number];
export const MAX_FAMILY_CHILDREN = 20;

/**
 * What an approve was offered for. The board decides from the task's step at the moment it acts what
 * approve does (a plan's yes, a permission, or a merge), so the step is checked by the board itself:
 * `seen` is the pull request and reviewed commit the merge question showed, and the board merges
 * nothing when they differ (finish_line::approve). An approve offered for anything but a merge
 * sends a pair the board never holds, so it can never merge, whatever the task has moved on to.
 */
export interface BoardApproveExpectation { stage: string; kind: string; seen: [string | null, string | null] }

/** the `seen` of an approve that is not a merge: no pull request or commit is ever this */
export const NOT_A_MERGE = "ovis:not-a-merge";

const splitLayer = z.object({
  title: z.string().trim().min(1).max(60),
  scope: z.string().trim().min(1).max(4000),
});
export type SplitLayer = z.infer<typeof splitLayer>;
const splitRequest = z.object({
  action: z.literal("split"),
  id: z.string().refine(isBoardTaskId),
  layers: z.array(splitLayer).min(2).max(10),
});
const familyRequest = z.strictObject({
  action: z.enum(FAMILY_ACTIONS),
  id: z.string().refine(isBoardTaskId),
  children: z.array(z.string().refine(isBoardTaskId)).min(1).max(MAX_FAMILY_CHILDREN),
}).refine(({ id, children }) => !children.includes(id) && new Set(children).size === children.length);
export type BoardFamilyRequest = z.infer<typeof familyRequest>;

export type BoardActionRequest =
  | z.infer<typeof splitRequest>
  | { action: BoardFamilyAction; id: string; children?: string[] }
  | { action: "stop"; id: string }
  /** refused unless the task still stands where the menu showed it, so a stale plan yes never merges */
  | { action: "approve"; id: string; expect: BoardApproveExpectation }
  /** every done task, or a repo's only */
  | { action: "archive-done"; repo?: string };

/** A Remove the host runs in the background: the board's own words when it ends. */
export interface BoardRemoval { id: string; name: string; state: "removing" | "removed" | "failed"; message: string; at: number }

/** GET /api/board/tasks */
export interface BoardTaskList { tasks: BoardTask[]; removals: BoardRemoval[] }

/** what the board said when it did it, in its own words */
export interface BoardActionResult { message: string }

const TASK_ACTIONS: readonly string[] = ["archive", "restore", "clear", "stop", "approve"] satisfies BoardTaskAction[];
/** a board repo name: never one that reads as a flag */
const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** `OVS-5` (a repo's key and the task's number) or `ovis/5` */
export function isBoardTaskId(id: string): boolean {
  if (/^[A-Za-z][A-Za-z0-9]{1,4}-\d+$/.test(id)) return true;
  const slash = id.lastIndexOf("/");
  return slash > 0 && REPO_NAME.test(id.slice(0, slash)) && /^\d+$/.test(id.slice(slash + 1));
}

export const isBoardRepoName = (repo: string): boolean => REPO_NAME.test(repo);

export function splitLayers(request: unknown): SplitLayer[] | null {
  const parsed = splitRequest.safeParse(request);
  return parsed.success ? parsed.data.layers : null;
}

export function boardFamilyRequest(request: unknown): BoardFamilyRequest | null {
  const parsed = familyRequest.safeParse(request);
  return parsed.success ? parsed.data : null;
}

export function boardFamilyCommands({ action, id, children }: BoardFamilyRequest): [BoardFamilyAction, string][] {
  const ids = action === "restore" ? [id, ...children] : [...children, id];
  return ids.map((taskId) => [action, taskId]);
}

export function boardArchiveStopsAgent({ state, stage }: { state?: string | null; stage?: string | null }): boolean {
  return state === "working" && stage !== "merging" && stage !== "progress";
}

const base64 = (text: string): string => btoa(String.fromCharCode(...new TextEncoder().encode(text)));

/** The board's arguments for a request, or null when the request is not a valid one. */
export function boardCommand(request: unknown): string[] | null {
  if (typeof request !== "object" || request === null) return null;
  const { action, id, repo } = request as Record<string, unknown>;
  if (action === "archive-done") {
    if (repo === undefined) return ["archive", "--done"];
    return typeof repo === "string" && isBoardRepoName(repo) ? ["archive", "--done", "--repo", repo] : null;
  }
  if (typeof action !== "string" || !TASK_ACTIONS.includes(action)) return null;
  if (typeof id !== "string" || !isBoardTaskId(id)) return null;
  if (action !== "approve") return [action, id];
  const expected = boardApproveExpectation(request);
  if (expected === null) return null;
  // the board's own request for an approve with what was seen (the web Board's), as one argument
  const seen = expected.stage === "approval" ? expected.seen : [NOT_A_MERGE, NOT_A_MERGE];
  return ["remote", "do", base64(JSON.stringify({ action: "approve", id, seen }))];
}

/** an approve request's expected step, or null when it names none */
export function boardApproveExpectation(request: unknown): BoardApproveExpectation | null {
  const expect = (request as { expect?: unknown } | null)?.expect;
  if (typeof expect !== "object" || expect === null) return null;
  const { stage, kind, seen } = expect as Record<string, unknown>;
  const part = (value: unknown): value is string | null => value === null || (typeof value === "string" && value.length <= 512);
  if (typeof stage !== "string" || typeof kind !== "string" || !Array.isArray(seen) || seen.length !== 2 || !part(seen[0]) || !part(seen[1])) return null;
  return { stage, kind, seen: [seen[0], seen[1]] };
}

/** What approve does for a task where it stands now, or null when approve does nothing there. */
export function boardApproveKind(task: Pick<BoardTask, "stage" | "kind">): "merge" | "plan" | "permission" | null {
  if (task.stage === "approval") return "merge";
  if (task.stage === "plan") return "plan";
  if (task.stage === "asks" && task.kind === "permission") return "permission";
  return null;
}

/** the repo part of a task's `<repo>/<n>` id */
export const boardTaskRepo = (task: Pick<BoardTask, "id">): string => task.id.slice(0, task.id.lastIndexOf("/"));

const trimSlash = (path: string): string => path.replace(/\/+$/, "");

/** The task whose own checkout this workspace is on: one workspace, one task, whatever their names say. */
export function boardTaskOf<T extends Pick<BoardTask, "worktree">>(workspace: { worktree?: { checkout_path: string; is_linked_worktree: boolean } | null }, tasks: readonly T[]): T | null {
  const checkout = workspace.worktree?.is_linked_worktree ? trimSlash(workspace.worktree.checkout_path) : null;
  if (!checkout) return null;
  const owners = tasks.filter((task) => task.worktree !== null && trimSlash(task.worktree) === checkout);
  // two tasks on one checkout (one archived and its space reused) is no answer: act on neither
  return owners.length === 1 ? owners[0]! : null;
}

export function parentRef(description: string): string | null {
  const firstLine = description.split(/\r?\n/, 1)[0] ?? "";
  return /^Parent:\s*([A-Za-z][A-Za-z0-9]{1,4}-\d+|[A-Za-z0-9][\w.-]*\/\d+)\b/.exec(firstLine)?.[1] ?? null;
}

export function groupBoardTasks<T extends Pick<BoardTask, "id" | "parent">>(tasks: readonly T[]): { task: T; children: T[] }[] {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const childrenById = new Map<string, T[]>();
  const rows: { task: T; children: T[] }[] = [];
  for (const task of tasks) {
    const parent = task.parent ? byId.get(task.parent) : undefined;
    if (parent && parent.id !== task.id && !byId.has(parent.parent ?? "")) {
      const children = childrenById.get(parent.id) ?? [];
      children.push(task);
      childrenById.set(parent.id, children);
    } else {
      rows.push({ task, children: [] });
    }
  }
  const number = (id: string) => Number(id.slice(id.lastIndexOf("/") + 1));
  return rows.map(({ task }) => ({
    task, children: (childrenById.get(task.id) ?? []).sort((a, b) => number(a.id) - number(b.id)),
  }));
}

export function boardTaskChildren<T extends Pick<BoardTask, "id" | "parent">>(task: Pick<BoardTask, "id">, tasks: readonly T[]): T[] {
  return groupBoardTasks(tasks).find((row) => row.task.id === task.id)?.children ?? [];
}

export interface StackProgress { merged: number; n: number; next: BoardTask | null }

export function stackProgress(children: readonly BoardTask[]): StackProgress {
  return {
    merged: children.filter((child) => child.merged).length,
    n: children.length,
    next: children.find((child) => !child.merged) ?? null,
  };
}

export interface StackChild<W> { task: BoardTask; workspace: W | null; layer: string }

export interface StackedRow<W> {
  workspace: W;
  stack: { task: BoardTask; children: StackChild<W>[]; progress: StackProgress; pipStates: ("merged" | "open" | "waiting")[] } | null;
}

type Checkout = Parameters<typeof boardTaskOf>[0];

export function stackWorkspaces<W extends Checkout>(siblings: readonly W[], tasks: readonly BoardTask[], workspaces: readonly Checkout[] = siblings): StackedRow<W>[] {
  if (!siblings.length || !tasks.length) return siblings.map((workspace) => ({ workspace, stack: null }));
  const liveTasks = tasks.filter((task) => !task.archived);
  const rows = siblings.map((workspace) => ({ workspace, task: boardTaskOf(workspace, liveTasks) }));
  const spacesByTask = new Map(rows.flatMap(({ workspace, task }) => task ? [[task.id, workspace] as const] : []));
  const nestedSpaces = new Set<W>();
  const stacksByTask = new Map<string, NonNullable<StackedRow<W>["stack"]>>();
  const openCheckouts = new Set(workspaces.flatMap(({ worktree }) => worktree?.is_linked_worktree ? [trimSlash(worktree.checkout_path)] : []));

  for (const { task, children } of groupBoardTasks(tasks)) {
    if (!spacesByTask.has(task.id) || !children.length) continue;
    const hasOpenCheckout = (child: BoardTask) => !child.archived && Boolean(child.worktree && openCheckouts.has(trimSlash(child.worktree)));
    const stackChildren = children.flatMap((child, index) => {
      const workspace = spacesByTask.get(child.id) ?? null;
      if (!workspace && hasOpenCheckout(child)) return [];
      if (workspace) nestedSpaces.add(workspace);
      return [{ task: child, workspace, layer: `${index + 1}/${children.length}` }];
    });
    stacksByTask.set(task.id, {
      task,
      children: stackChildren,
      progress: stackProgress(children),
      pipStates: children.map((child) => child.merged ? "merged" : spacesByTask.has(child.id) || hasOpenCheckout(child) ? "open" : "waiting"),
    });
  }
  return rows.filter(({ workspace }) => !nestedSpaces.has(workspace)).map(({ workspace, task }) => ({
    workspace, stack: task ? stacksByTask.get(task.id) ?? null : null,
  }));
}
