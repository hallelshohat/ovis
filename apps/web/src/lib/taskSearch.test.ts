import { describe, expect, it } from "bun:test";

import type { BoardTask } from "../../../../packages/protocol/board-tasks.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { rankBoardTasks, taskPanes } from "./taskSearch.ts";

const task = (id: string, name: string, title: string, patch: Partial<BoardTask> = {}): BoardTask => ({
  id, name, title, parent: null, waitsFor: [], merged: false, archived: false, messages: [], state: "working",
  stage: "", kind: "", worktree: null, pr: null, reviewedHead: null, ...patch,
});

const tasks = [
  task("main/344", "MAIN-344", "Improve CI caching"),
  task("ovis/344", "OVS-344", "Fix sidebar"),
  task("ovis/3440", "OVS-3440", "Other"),
  task("ovis/12", "OVS-12", "Mentions MAIN-344 in title"),
];
const names = (query: string) => rankBoardTasks(query, tasks).map((t) => t.name);

describe("rankBoardTasks", () => {
  it("puts the exact task ID first, in any case", () => {
    expect(names("MAIN-344")[0]).toBe("MAIN-344");
    expect(names("main-344")[0]).toBe("MAIN-344");
  });

  it("finds every task with that number before partial ID matches", () => {
    expect(names("344").slice(0, 2)).toEqual(["MAIN-344", "OVS-344"]);
    expect(names("344")).toContain("OVS-3440");
    expect(names("344").indexOf("OVS-3440")).toBeGreaterThan(1);
  });

  it("matches title words fuzzily and case-insensitively", () => {
    expect(names("Imporve CI")).toEqual(["MAIN-344"]);
    expect(names("improve ci")).toEqual(["MAIN-344"]);
    expect(names("sidebar")).toEqual(["OVS-344"]);
  });

  it("returns nothing for no match or an empty query", () => {
    expect(names("zzz")).toEqual([]);
    expect(names("")).toEqual([]);
  });
});

describe("taskPanes", () => {
  const worktree = (path: string) => ({ checkout_path: path, is_linked_worktree: true, repo_key: "r", repo_name: "r", repo_root: "/r" });
  const pane = (pane_id: string, workspace_id: string, agent: string | null) => ({ pane_id, workspace_id, agent }) as SessionSnapshot["panes"][number];
  const snapshot = {
    workspaces: [
      { workspace_id: "w1", worktree: worktree("/wt/main-344") },
      { workspace_id: "w2", worktree: worktree("/wt/ovs-344") },
    ],
    panes: [pane("p-shell", "w1", null), pane("p-agent", "w1", "claude"), pane("p2", "w2", "claude")],
  } as unknown as Pick<SessionSnapshot, "workspaces" | "panes">;

  it("maps a task to its workspace's agent pane", () => {
    const map = taskPanes([task("main/344", "MAIN-344", "x", { worktree: "/wt/main-344" })], snapshot);
    expect(map.get("main/344")).toBe("p-agent");
  });

  it("skips tasks without a checkout or archived", () => {
    const map = taskPanes([task("main/344", "MAIN-344", "x"), task("ovis/344", "OVS-344", "y", { worktree: "/wt/ovs-344", archived: true })], snapshot);
    expect(map.size).toBe(0);
  });
});
