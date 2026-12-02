import { describe, expect, it } from "bun:test";
import { boardApproveKind, boardCommand, boardFamilyCommands, boardFamilyRequest, boardTaskChildren, boardTaskOf, groupBoardTasks, isBoardTaskId, NOT_A_MERGE, parentRef, splitLayers, stackProgress, stackWorkspaces, type BoardTask } from "./board-tasks.ts";

/** the request inside `remote do <base64>` */
const sent = (args: string[] | null) => { expect(args?.slice(0, 2)).toEqual(["remote", "do"]); return JSON.parse(atob(args![2]!)) as unknown; };

describe("isBoardTaskId", () => {
  it("takes a key and number, or a repo and number", () => {
    for (const id of ["OVS-5", "hp-179", "A1-2", "ovis/5", "herdr-web-ui/12", "my.repo_x/3"]) expect(isBoardTaskId(id)).toBe(true);
  });
  it("refuses flags, paths, shell and anything else", () => {
    for (const id of ["", "5", "O-5", "TOOLONG-5", "OVS-", "OVS-5 ", "-x/5", "--done", "ovis/", "/5", "ovis/5a", "a/b/5", "../5", "ovis/5;rm -rf ~", "OVS-5\n", "$(id)/5"]) expect(isBoardTaskId(id)).toBe(false);
  });
});

describe("boardCommand", () => {
  it("maps each action to the board's arguments", () => {
    expect(boardCommand({ action: "archive", id: "ovis/5" })).toEqual(["archive", "ovis/5"]);
    expect(boardCommand({ action: "restore", id: "OVS-5" })).toEqual(["restore", "OVS-5"]);
    expect(boardCommand({ action: "clear", id: "ovis/5" })).toEqual(["clear", "ovis/5"]);
    expect(boardCommand({ action: "stop", id: "ovis/5" })).toEqual(["stop", "ovis/5"]);
    // a merge's yes carries the pull request and reviewed commit it was shown: the board merges nothing else
    expect(sent(boardCommand({ action: "approve", id: "ovis/5", expect: { stage: "approval", kind: "", seen: ["https://github.com/o/r/pull/3", "abc123"] } })))
      .toEqual({ action: "approve", id: "ovis/5", seen: ["https://github.com/o/r/pull/3", "abc123"] });
    // a plan's or a permission's yes carries a pair the board never holds, so it can never become a merge
    for (const expectation of [{ stage: "plan", kind: "" }, { stage: "asks", kind: "permission" }]) {
      expect(sent(boardCommand({ action: "approve", id: "ovis/5", expect: { ...expectation, seen: ["https://github.com/o/r/pull/3", "abc123"] } })))
        .toEqual({ action: "approve", id: "ovis/5", seen: [NOT_A_MERGE, NOT_A_MERGE] });
    }
    expect(boardCommand({ action: "archive-done" })).toEqual(["archive", "--done"]);
    expect(boardCommand({ action: "archive-done", repo: "ovis" })).toEqual(["archive", "--done", "--repo", "ovis"]);
  });
  it("refuses an unknown action, a bad id or repo, and a non-object", () => {
    expect(boardCommand({ action: "delegate", id: "ovis/5" })).toBeNull();
    expect(boardCommand({ action: "archive", id: "--all" })).toBeNull();
    expect(boardCommand({ action: "archive" })).toBeNull();
    expect(boardCommand({ action: "approve", id: 5, expect: { stage: "plan", kind: "", seen: [null, null] } })).toBeNull();
    expect(boardCommand({ action: "approve", id: "ovis/5", expect: { stage: "approval", kind: "", seen: [null] } })).toBeNull();
    expect(boardCommand({ action: "approve", id: "ovis/5", expect: { stage: "approval", kind: "", seen: [1, 2] } })).toBeNull();
    // an approve that does not say what it was offered for could merge where a plan was shown
    expect(boardCommand({ action: "approve", id: "ovis/5" })).toBeNull();
    expect(boardCommand({ action: "approve", id: "ovis/5", expect: { stage: "plan" } })).toBeNull();
    expect(boardCommand({ action: "archive-done", repo: "--on" })).toBeNull();
    expect(boardCommand({ action: "archive-done", repo: "" })).toBeNull();
    expect(boardCommand(null)).toBeNull();
    expect(boardCommand("archive ovis/5")).toBeNull();
  });
});

describe("boardApproveKind", () => {
  it("says what approve does at each step, and nothing elsewhere", () => {
    expect(boardApproveKind({ stage: "approval", kind: "" })).toBe("merge");
    expect(boardApproveKind({ stage: "plan", kind: "" })).toBe("plan");
    expect(boardApproveKind({ stage: "asks", kind: "permission" })).toBe("permission");
    expect(boardApproveKind({ stage: "asks", kind: "question" })).toBeNull();
    expect(boardApproveKind({ stage: "working", kind: "" })).toBeNull();
  });
});

describe("boardTaskOf", () => {
  const task = (id: string, title: string, worktree: string | null): BoardTask => ({ id, title, worktree, state: "done", stage: "done", kind: "", pr: null, reviewedHead: null, name: id, parent: null, waitsFor: [], merged: false, archived: false, messages: [] });
  // two tasks may share a title: only the checkout tells them apart
  const tasks = [task("api/1", "export-guard", "/w/api/feat-export-guard"), task("api/2", "export-guard", "/w/api/fix-flaky"), task("api/3", "research", null)];
  const on = (checkout_path: string, is_linked_worktree = true) => ({ worktree: { checkout_path, is_linked_worktree } });
  it("finds a task by its own checkout, whatever the names say", () => {
    expect(boardTaskOf(on("/w/api/fix-flaky"), tasks)?.id).toBe("api/2");
    expect(boardTaskOf(on("/w/api/feat-export-guard/"), tasks)?.id).toBe("api/1");
  });
  it("finds none for another checkout, a main checkout, no worktree, or two owners", () => {
    expect(boardTaskOf(on("/w/api/other"), tasks)).toBeNull();
    expect(boardTaskOf(on("/w/api/fix-flaky", false), tasks)).toBeNull();
    expect(boardTaskOf({}, tasks)).toBeNull();
    expect(boardTaskOf(on("/w/api/fix-flaky"), [...tasks, task("api/4", "again", "/w/api/fix-flaky")])).toBeNull();
  });
});

describe("parentRef", () => {
  it("reads a key or repo id from the first line", () => {
    expect(parentRef("Parent: MAIN-256. Linear …")).toBe("MAIN-256");
    expect(parentRef("Parent: main/256\nMore details")).toBe("main/256");
    expect(parentRef("Fix x\nParent: MAIN-1")).toBeNull();
    expect(parentRef("Parent:\nMAIN-256")).toBeNull();
  });
});

describe("groupBoardTasks", () => {
  it("keeps root order, sorts children by number and leaves deeper tasks visible", () => {
    const root = { id: "main/256", parent: null };
    const child = { id: "main/261", parent: root.id };
    const second = { id: "main/262", parent: root.id };
    const third = { id: "main/263", parent: root.id };
    const orphan = { id: "main/9", parent: "main/999" };
    const grandchild = { id: "main/264", parent: child.id };
    expect(groupBoardTasks([root, child, third, second, orphan, grandchild])).toEqual([
      { task: root, children: [child, second, third] },
      { task: orphan, children: [] },
      { task: grandchild, children: [] },
    ]);
  });
});

describe("splitLayers", () => {
  it("trims valid layers and rejects counts or content outside the limits", () => {
    const layer = { title: "  API  ", scope: "\n Add a route.  " };
    const validate = (layers: unknown) => splitLayers({ action: "split", id: "main/256", layers });
    expect(validate([layer, layer])).toEqual(Array(2).fill({ title: "API", scope: "Add a route." }));
    expect(validate([layer])).toBeNull();
    expect(validate(Array(11).fill(layer))).toBeNull();
    for (const invalid of [{ ...layer, title: " " }, { ...layer, title: "a".repeat(61) }, { ...layer, scope: " " }, { ...layer, scope: "s".repeat(4001) }]) {
      expect(validate([layer, invalid])).toBeNull();
    }
  });
});

describe("stackWorkspaces", () => {
  const parent: BoardTask = {
    id: "main/256", name: "MAIN-256", title: "Assess harm of skipped IPv6 and prefix-list SG rules",
    parent: null, worktree: "/w/256", waitsFor: [], merged: false, archived: false,
    messages: [], state: "working", stage: "build", kind: "", pr: null, reviewedHead: null,
  };
  const first = { ...parent, id: "main/261", name: "MAIN-261", parent: parent.id, title: "RD-16759 1/3", worktree: "/w/261" };
  const second = { ...first, id: "main/262", name: "MAIN-262", title: "RD-16759 2/3", worktree: null, waitsFor: [first.name] };
  const third = { ...second, id: "main/263", name: "MAIN-263", title: "RD-16759 3/3", waitsFor: [second.name] };
  const unrelated = { ...parent, id: "main/300", name: "MAIN-300", worktree: "/w/300" };
  const workspace = (n: number) => ({ workspace_id: `ws${n}`, worktree: { checkout_path: `/w/${n}`, is_linked_worktree: true } });
  const siblings = [workspace(300), workspace(261), workspace(256)];
  const tasks = [unrelated, third, parent, first, second];

  it("nests child spaces and queued children under the parent", () => {
    const rows = stackWorkspaces(siblings, tasks);
    expect(rows.map(({ workspace }) => workspace.workspace_id)).toEqual(["ws300", "ws256"]);
    const stack = rows[1]?.stack;
    expect(stack?.children.map((child) => [child.task.name, child.layer, child.workspace?.workspace_id ?? null])).toEqual([
      ["MAIN-261", "1/3", "ws261"], ["MAIN-262", "2/3", null], ["MAIN-263", "3/3", null],
    ]);
    expect(stack?.progress).toEqual({ merged: 0, n: 3, next: first });
  });

  it("counts archived merged children", () => {
    const merged = { ...first, archived: true, merged: true, worktree: null };
    const stack = stackWorkspaces([workspace(256)], [parent, merged, second, third])[0]?.stack;
    expect(stack?.progress).toEqual({ merged: 1, n: 3, next: second });
    expect(stack?.children[0]).toEqual({ task: merged, layer: "1/3", workspace: null });
  });

  it("keeps a child at the top level when its parent has no space here", () => {
    const child = workspace(261);
    expect(stackWorkspaces([child], tasks)).toEqual([{ workspace: child, stack: null }]);
    expect(stackWorkspaces([child, workspace(256)], [first, { ...parent, archived: true }]).map((row) => row.stack)).toEqual([null, null]);
  });

  it("keeps an ambiguous checkout at the top level", () => {
    const rows = stackWorkspaces(siblings, [...tasks, { ...first, id: "main/264", parent: null }]);
    expect(rows.find(({ workspace }) => workspace.workspace_id === "ws261")?.stack).toBeNull();
  });

  it("keeps siblings unchanged without tasks", () => {
    expect(stackWorkspaces(siblings, [])).toEqual(siblings.map((workspace) => ({ workspace, stack: null })));
  });

  it("has no next child when all have merged", () => {
    expect(stackProgress([first, second, third].map((task) => ({ ...task, merged: true })))).toEqual({ merged: 3, n: 3, next: null });
  });
});

describe("board family actions", () => {
  const id = "main/256";
  const children = ["main/261", "main/262", "main/263"];

  it("finds the same ordered children as the task groups", () => {
    const parent = { id, parent: null };
    const rows = [parent, ...[...children].reverse().map((id) => ({ id, parent: parent.id })), { id: "main/300", parent: null }];
    expect(boardTaskChildren(parent, rows).map((row) => row.id)).toEqual(children);
    expect(boardTaskChildren({ id: "main/261" }, rows)).toEqual([]);
  });

  it("parses a bounded list of distinct task ids for family actions", () => {
    expect(boardFamilyRequest({ action: "clear", id, children })).toEqual({ action: "clear", id, children });
    expect(boardFamilyRequest({ action: "stop", id, children })).toBeNull();
    for (const invalid of [[], [id], [children[0], children[0]], ["--done"], Array.from({ length: 21 }, (_, index) => `main/${index + 1}`)]) {
      expect(boardFamilyRequest({ action: "clear", id, children: invalid })).toBeNull();
    }
  });

  it("clears children first and restores the parent first", () => {
    expect(boardFamilyCommands({ action: "clear", id, children })).toEqual([
      ["clear", "main/261"], ["clear", "main/262"], ["clear", "main/263"], ["clear", "main/256"],
    ]);
    expect(boardFamilyCommands({ action: "restore", id, children })).toEqual([
      ["restore", "main/256"], ["restore", "main/261"], ["restore", "main/262"], ["restore", "main/263"],
    ]);
  });
});
