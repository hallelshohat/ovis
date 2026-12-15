import { boardTaskOf, type BoardTask } from "../../../../packages/protocol/board-tasks.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";

type Searchable = Pick<BoardTask, "id" | "name" | "title">;

/** Optimal-string-alignment distance: edits, counting a swap of two neighbours as one. */
function osa(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

function rank(q: string, task: Searchable): number {
  const name = task.name.toLowerCase();
  const id = task.id.toLowerCase();
  if (q === name || q === id || (/^\d+$/.test(q) && q === id.slice(id.lastIndexOf("/") + 1))) return 3;
  if (name.includes(q) || id.includes(q)) return 2;
  const titleWords = task.title.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = q.split(" ").every((w) => titleWords.some((tw) => tw.includes(w) || (w.length >= 4 && osa(w, tw) <= 1)));
  return matches ? 1 : 0;
}

/** Board tasks matching `query`: exact ID first, then partial ID, then title words (one typo allowed). */
export function rankBoardTasks<T extends Searchable>(query: string, tasks: readonly T[]): T[] {
  const q = query.trim().toLowerCase().replace(/\s+/g, " ");
  if (!q) return [];
  return tasks
    .map((task) => ({ task, rank: rank(q, task) }))
    .filter(({ rank }) => rank > 0)
    .sort((a, b) => b.rank - a.rank)
    .map(({ task }) => task);
}

/** Each live task's pane to jump to (its workspace's agent, else its first pane), by task id. */
export function taskPanes(tasks: readonly BoardTask[], snapshot: Pick<SessionSnapshot, "workspaces" | "panes"> | null): Map<string, string> {
  const result = new Map<string, string>();
  for (const workspace of snapshot?.workspaces ?? []) {
    const task = boardTaskOf(workspace, tasks);
    if (!task || task.archived) continue;
    const panes = snapshot!.panes.filter((pane) => pane.workspace_id === workspace.workspace_id);
    const pane = panes.find((p) => p.agent && !p.parent_pane_id) ?? panes[0];
    if (pane) result.set(task.id, pane.pane_id);
  }
  return result;
}
