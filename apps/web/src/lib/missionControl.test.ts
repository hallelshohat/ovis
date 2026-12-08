import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { expect, test } from "bun:test";
import { missionControlModel } from "./missionControl.ts";
import type { MissionControlSnapshot, MissionControlTask } from "../../../../packages/protocol/mission-control.ts";

const now = new Date(2026, 5, 4, 10).getTime();
const midnight = new Date(2026, 5, 4).getTime();
const task: MissionControlTask = {
  id: "ovis/1", key: "OVS-1", repo: "ovis", title: "Ship", reason: "", stage: "working", kind: "", lane: "building",
  need: null, worktree: null, terminal: null, workspace: null, agent: "codex", model: null, pr: null, reviewedHead: null,
  check: null, archived: false, created: midnight - 1000, entered: midnight - 1000, activity: null, merged: null,
  began: null, planAt: null, reviewAt: null, progress: null, eta: null, rounds: 0, retries: 0, reviewFailed: false,
};
const snapshot = (tasks: MissionControlTask[]): MissionControlSnapshot => ({
  tasks, slotsUsed: 2, slotsTotal: 4, events: [{ id: task.id, at: task.entered, lane: "building", wait: false }],
  usage: [{ repo: "ovis", at: midnight - 1, tokens: 100 }, { repo: "ovis", at: midnight, tokens: 5 }], coverageFrom: midnight + 250, usagePartialRepos: ["ovis"],
});

test("sorts waits by age and counts archived merges in the local day", () => {
  const data = missionControlModel({ snapshot: snapshot([
    { ...task, need: "pick", entered: now - 1000 },
    { ...task, id: "ovis/2", need: "plan", lane: "plan", entered: now - 2000 },
    { ...task, id: "ovis/3", lane: "done", archived: true, merged: now - 1000 },
    { ...task, id: "ovis/4", lane: "done", entered: now - 250 },
  ]), roster: null, now, repo: "" });
  expect(data.waiting.map(row => row.task.id)).toEqual(["ovis/2", "ovis/1"]);
  expect(data.metrics).toMatchObject({ merged: 1, tokens: 5, partial: true });
  expect(data.lanes.done.map(row => row.task.id)).toEqual(["ovis/4", "ovis/3"]);
  expect(data.timeline[0]?.segments[0]?.start).toBe(midnight);
});

test("filters timeline and stats by repo", () => {
  const data = missionControlModel({ snapshot: snapshot([task]), roster: null, now, repo: "other" });
  expect(data.metrics.tokens).toBe(0);
  expect(data.lanes.building).toEqual([]);
  expect(data.timeline).toEqual([]);
});

test("only matches the task's working terminal and reads its metadata", () => {
  const linked = { ...task, worktree: "/repo/checkouts/1", workspace: "w1", terminal: "term1", retries: 2 };
  const roster: SessionSnapshot = {
    workspaces: [{ workspace_id: "w1", active_tab_id: "t1", label: "Same title", number: 1, focused: false, pane_count: 1, tab_count: 1,
      agent_status: "working", worktree: { checkout_path: "/repo/checkouts/1", is_linked_worktree: true, repo_key: "ovis", repo_name: "ovis", repo_root: "/repo" } }],
    panes: [{ pane_id: "p1", workspace_id: "w1", tab_id: "t1", terminal_id: "term1", agent: "codex", agent_status: "working", focused: true, revision: 0,
      tokens: { board: "Building", progress: "62% 12m" } }],
    tabs: [], agents: [], layouts: [], protocol: 1, version: "test",
  };
  const build = (tasks: MissionControlTask[]) => missionControlModel({ snapshot: snapshot(tasks), roster, now, repo: "" });
  expect(build([linked]).lanes.building[0]).toMatchObject({ working: true, stuck: true, retrying: true, progress: 62, eta: 12, reason: "Building" });
  expect(build([{ ...linked, stage: "stopped" }]).lanes.building[0]?.working).toBeFalse();
  expect(build([{ ...linked, terminal: "stale" }]).lanes.building[0]?.pane).toBeNull();
  expect(build([linked, { ...linked, id: "ovis/2" }]).lanes.building.every(row => row.pane === null)).toBeTrue();
});

test("ignores legacy context deltas and applies partial usage to only affected repos", () => {
  const { usagePartialRepos, ...legacy } = snapshot([task]);
  const find = (input: MissionControlSnapshot, repo = "") => missionControlModel({ snapshot: input, roster: null, now, repo }).metrics;
  expect(find(legacy)).toMatchObject({ tokens: 0, partial: true });
  expect(find({ ...legacy, usagePartialRepos: [] })).toMatchObject({ tokens: 5, partial: false });
  expect(find({ ...legacy, usagePartialRepos: ["other"] }, "ovis")).toMatchObject({ tokens: 5, partial: false });
});
