import { boardTaskOf } from "../../../../packages/protocol/board-tasks.ts";
import { MISSION_LANES, type MissionControlSnapshot, type MissionControlTask, type MissionLane } from "../../../../packages/protocol/mission-control.ts";
import type { HerdrPane, HerdrWorkspace, SessionSnapshot } from "../../../../packages/protocol/protocol.ts";

const MINUTE = 60_000;
const STUCK_MS = 10 * MINUTE;
const REPEATED_RETRIES = 2;

export interface MissionRow {
  task: MissionControlTask;
  pane: HerdrPane | null;
  progress: number | null;
  eta: number | null;
  reason: string;
  working: boolean;
  stuck: boolean;
  retrying: boolean;
}

export function missionControlModel({ snapshot, roster, now, repo }: {
  snapshot: MissionControlSnapshot; roster: SessionSnapshot | null; now: number; repo: string;
}) {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  const matchesRepo = (key: string) => !repo || repo === key;
  const tasks = snapshot.tasks.filter(task => matchesRepo(task.repo));
  const partialRepos = snapshot.usagePartialRepos;
  const usage = partialRepos == null ? [] : snapshot.usage;
  const spaces = missionSpaces({ roster, tasks: snapshot.tasks });
  const rows = tasks.map(task => missionRow({ task, place: spaces.get(task.id), now }));
  const visible = rows.filter(({ task }) => task.lane === "done" ? withinToday({ time: task.merged ?? task.entered, midnight, now }) : !task.archived);
  const waiting = visible.filter(row => row.task.need !== null && row.task.lane !== "done").sort((a, b) => a.task.entered - b.task.entered);
  const lanes: Record<MissionLane, MissionRow[]> = {
    todo: [], plan: [], building: [], review: [], merging: [], done: [],
  };
  for (const row of visible.sort((a, b) => b.task.entered - a.task.entered)) lanes[row.task.lane].push(row);
  const timeline = todayTimeline({ rows, events: snapshot.events, midnight, now });
  return {
    waiting, lanes, timeline, midnight, repos: [...new Set(snapshot.tasks.map(task => task.repo))].sort(),
    metrics: {
      working: new Set(rows.filter(row => row.working && row.pane).map(row => row.pane?.terminal_id)).size,
      merged: tasks.filter(task => task.merged !== null && withinToday({ time: task.merged, midnight, now })).length,
      waiting: waiting.length,
      tokens: usage.reduce((total, event) => total + (matchesRepo(event.repo) && withinToday({ time: event.at, midnight, now }) ? event.tokens : 0), 0),
      partial: partialRepos == null || partialRepos.some(matchesRepo),
      slotsUsed: snapshot.slotsUsed, slotsTotal: snapshot.slotsTotal,
    },
  };
}

export type MissionControlModel = ReturnType<typeof missionControlModel>;

type MissionPlace = { workspace: HerdrWorkspace; pane: HerdrPane | null };

function missionSpaces({ roster, tasks }: { roster: SessionSnapshot | null; tasks: MissionControlTask[] }) {
  const result = new Map<string, MissionPlace>();
  if (!roster) return result;
  const byCheckout = new Map<string, MissionControlTask[]>();
  const byWorkspace = new Map<string, MissionControlTask[]>();
  for (const task of tasks) {
    if (task.archived || task.lane === "done") continue;
    if (task.worktree) insert(byCheckout, task.worktree.replace(/\/+$/, ""), task);
    if (task.workspace) insert(byWorkspace, task.workspace, task);
  }
  const panesByWorkspace = new Map<string, HerdrPane[]>();
  for (const pane of roster.panes) if (pane.agent && !pane.parent_pane_id) insert(panesByWorkspace, pane.workspace_id, pane);
  for (const workspace of roster.workspaces) {
    const checkout = workspace.worktree?.checkout_path.replace(/\/+$/, "");
    const linked = byWorkspace.get(workspace.workspace_id) ?? [];
    const own = checkout ? boardTaskOf(workspace, byCheckout.get(checkout) ?? []) : null;
    const byIdentity = linked.length === 1 ? linked[0] : undefined;
    const task = own && (!own.workspace || own.workspace === workspace.workspace_id) ? own : byIdentity;
    if (!task || (task.worktree && (task !== own || (checkout && byCheckout.get(checkout)?.length !== 1)))) continue;
    const panes = panesByWorkspace.get(workspace.workspace_id) ?? [];
    const exact = panes.filter(pane => pane.terminal_id === task.terminal);
    const pane = exact.length === 1 ? exact[0] ?? null : !task.terminal && panes.length === 1 ? panes[0] ?? null : null;
    if (!task.worktree && exact.length !== 1) continue;
    if (result.has(task.id)) result.set(task.id, { workspace, pane: null });
    else result.set(task.id, { workspace, pane });
  }
  return result;
}

function missionRow({ task, place, now }: { task: MissionControlTask; place: MissionPlace | undefined; now: number }): MissionRow {
  const pane = place?.pane ?? null;
  const board = token(pane?.tokens?.["board"] ?? place?.workspace.tokens?.["board"]);
  const progress = token(pane?.tokens?.["progress"] ?? place?.workspace.tokens?.["progress"]);
  const hint = /^(\d{1,3})%\s*(?:(\d+)m)?/.exec(progress);
  const raw = hint?.[1] === undefined ? null : Number(hint[1]);
  const working = task.stage !== "stopped" && pane?.agent_status === "working";
  const activity = Math.max(task.activity ?? 0, task.entered);
  return {
    task, pane, working,
    stuck: working && activity > 0 && now - activity >= STUCK_MS,
    retrying: task.retries >= REPEATED_RETRIES,
    reason: task.reason || pane?.agent_message?.trim().split(/[\r\n]/, 1)[0] || board,
    progress: raw !== null && raw <= 100 ? raw : task.progress ?? pane?.agent_progress ?? null,
    eta: hint?.[2] === undefined ? task.eta : Number(hint[2]),
  };
}

function todayTimeline({ rows, events, midnight, now }: {
  rows: MissionRow[]; events: MissionControlSnapshot["events"]; midnight: number; now: number;
}) {
  const eventsByTask = new Map<string, MissionControlSnapshot["events"]>();
  for (const event of events) if (event.at <= now) insert(eventsByTask, event.id, event);
  return rows.flatMap(row => {
    const { task } = row;
    const history = (eventsByTask.get(task.id) ?? []).sort((a, b) => a.at - b.at);
    if (task.lane === "todo" && task.created < midnight && history.every(event => event.lane === "todo" && !event.wait)) return [];
    const segments = history.flatMap((event, i) => {
      const cutoff = task.lane === "done" || task.archived ? Math.max(task.entered, task.merged ?? 0) : now;
      const start = Math.max(midnight, event.at);
      const end = Math.min(history[i + 1]?.at ?? cutoff, now);
      return !event.end && end > start ? [{ start, end, lane: event.lane, wait: event.wait }] : [];
    });
    const merged = task.merged !== null && withinToday({ time: task.merged, midnight, now }) ? task.merged : null;
    return segments.length > 0 || merged !== null ? [{ row, segments, merged }] : [];
  }).sort((a, b) => b.row.task.entered - a.row.task.entered);
}

export { MISSION_LANES };

export function elapsedMissionTime({ since, now }: { since: number; now: number }): { hours: number; minutes: number } {
  const minutes = Math.max(0, Math.floor((now - since) / MINUTE));
  return { hours: Math.floor(minutes / 60), minutes: minutes % 60 };
}

function withinToday({ time, midnight, now }: { time: number; midnight: number; now: number }) {
  return time >= midnight && time <= now;
}

function insert<T>(map: Map<string, T[]>, key: string, value: T) {
  const existing = map.get(key);
  if (existing) existing.push(value);
  else map.set(key, [value]);
}

function token(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, 240) : "";
}
