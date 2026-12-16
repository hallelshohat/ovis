import { describe, expect, it } from "bun:test";
import { boardWords, handleBoardCoordinator, handleBoardRequest, waitForRemovals, type BoardRun } from "./board-routes.ts";

const getTasks = () => new Request("http://ovis.test/api/board/tasks");
const post = (body: unknown) => new Request("http://ovis.test/api/board/action", { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
const ok = (stdout: string): BoardRun => ({ code: 0, stdout, stderr: "" });
type Row = Record<string, unknown>;

/**
 * A fake board: records each argument list. `remote list` answers from `tasks`; `remote do approve`
 * follows the board's own rule (finish_line::approve): at a merge it merges only what `seen` names.
 * `between` runs after Ovis's own look and before the board acts, as another client can.
 */
function board(tasks: Row[], reply: BoardRun | null = ok("done"), between?: () => void) {
  const calls: string[][] = [];
  const merged: string[] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (reply === null) return null;
    if (args[0] === "remote" && args[1] === "list") return ok(JSON.stringify({ host: "h", tasks }));
    if (args[0] === "remote" && args[1] === "do") {
      between?.();
      const req = JSON.parse(atob(args[2]!)) as { action: string; id: string; seen: [unknown, unknown] };
      const task = tasks.find((candidate) => candidate["id"] === req.id)!;
      if (task["stage"] === "approval" && (req.seen[0] !== (task["pr"] ?? null) || req.seen[1] !== (task["reviewedHead"] ?? null))) {
        return ok(JSON.stringify({ ok: false, msg: `${req.id} changed while you were asked. Nothing was merged: look at it again, then approve.` }));
      }
      if (task["stage"] === "approval") merged.push(req.id);
      return ok(JSON.stringify({ ok: true, msg: `${req.id}: ${task["stage"] === "approval" ? "merging" : "approved"}` }));
    }
    return reply;
  };
  return { calls, merged, run };
}

const approve = (id: string, stage: string, kind: string, seen: [string | null, string | null]) => post({ action: "approve", id, expect: { stage, kind, seen } });

describe("board routes", () => {
  it("lists the board's tasks with their checkouts, what they ask and what a merge is checked against", async () => {
    const fake = board([
      { id: "ovis/5", key: "OVS", n: 5, state: "done", stage: "approval", title: "A task", msg: "x", worktree: "/w/ovis-5", pr: "https://github.com/o/r/pull/5", reviewedHead: "abc" },
      { id: "ovis/6", key: "OVS", n: 6, state: "blocked", stage: "asks", kind: "permission", title: "Asks" },
      { id: "ovis/7", state: "done", stage: "done", title: "Archived", archivedAt: 5 },
      { junk: true },
    ]);
    const response = (await handleBoardRequest(new Request("http://ovis.test/api/board/tasks"), "/api/board/tasks", fake.run))!;
    expect(fake.calls).toEqual([["remote", "list"]]);
    expect(await response.json()).toEqual({ removals: [], tasks: [
      { id: "ovis/5", name: "OVS-5", parent: null, merged: false, archived: false, waitsFor: [], messages: [], state: "done", stage: "approval", kind: "", title: "A task", worktree: "/w/ovis-5", pr: "https://github.com/o/r/pull/5", reviewedHead: "abc" },
      { id: "ovis/6", name: "OVS-6", parent: null, merged: false, archived: false, waitsFor: [], messages: [], state: "blocked", stage: "asks", kind: "permission", title: "Asks", worktree: null, pr: null, reviewedHead: null },
    ] });
  });

  it("keeps archived children and reads only messages between a parent and its children", async () => {
    const fake = board([
      { id: "main/256", key: "MAIN", n: 256, title: "Parent" },
      { id: "main/261", key: "MAIN", n: 261, title: "First", description: "Parent: MAIN-256. Details", archivedAt: 5, mergedAt: 4 },
      { id: "main/262", key: "MAIN", n: 262, title: "Second", description: "Parent: main/256", afterLeft: ["main/261"], afterNames: { "main/261": "MAIN-261" } },
      { id: "main/263", key: "MAIN", n: 263, title: "Third", description: "Parent: main-256" },
      { id: "main/290", key: "MAIN", n: 290, title: "Archived root", archivedAt: 6 },
      { id: "main/291", key: "MAIN", n: 291, title: "Orphan", description: "Parent: MAIN-290" },
    ]);
    const head = "From main/256: ".padEnd(200, "x");
    const records: Record<string, unknown[]> = {
      "main/256": [
        { at: 1, head: "From MAIN-261: Shipped", typed: true },
        { at: 1, head: "From MAIN-999: Unrelated" },
        { at: 3, head: "From MAIN-261: Shipped" },
      ],
      "main/262": [{ at: 2, head }],
      "main/263": [{ at: 4, head: "From MAIN-262: Sibling" }],
    };
    const read = async (id: string) => (records[id] ?? []).map((entry) => JSON.stringify(entry)).join("\n");
    const response = (await handleBoardRequest(getTasks(), "/api/board/tasks", fake.run, read))!;
    expect(await response.json()).toEqual({ removals: [], tasks: [
      expect.objectContaining({ id: "main/256", name: "MAIN-256", messages: [
        { from: "MAIN-256", to: "MAIN-262", at: 2, text: head.slice("From main/256: ".length) + "…" },
        { from: "MAIN-261", to: "MAIN-256", at: 3, text: "Shipped" },
      ] }),
      expect.objectContaining({ id: "main/261", parent: "main/256", archived: true, merged: true, messages: [] }),
      expect.objectContaining({ id: "main/262", parent: "main/256", waitsFor: ["MAIN-261"] }),
      expect.objectContaining({ id: "main/263", parent: "main/256" }),
      expect.objectContaining({ id: "main/291", parent: "main/290" }),
    ] });
  });

  it("runs a checked action as an argument list and says the board's message", async () => {
    const fake = board([], ok("OVS-5: archived. ? has undo, and the archive."));
    const response = (await handleBoardRequest(post({ action: "archive", id: "OVS-5" }), "/api/board/action", fake.run))!;
    expect(fake.calls).toEqual([["archive", "OVS-5"]]);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: "OVS-5: archived. ? has undo, and the archive." });
    await handleBoardRequest(post({ action: "archive-done", repo: "ovis" }), "/api/board/action", fake.run);
    expect(fake.calls[1]).toEqual(["archive", "--done", "--repo", "ovis"]);
  });

  it("never merges from a plan's or a permission's yes, even when the task moves on after Ovis looked", async () => {
    for (const [stage, kind] of [["plan", ""], ["asks", "permission"]] as const) {
      const task: Row = { id: "ovis/5", state: "idle", stage, kind, title: "T", pr: "https://github.com/o/r/pull/5", reviewedHead: "abc" };
      // another client approves the plan between Ovis's look and the board acting: the task now waits for its merge
      const fake = board([task], undefined, () => { task["stage"] = "approval"; task["kind"] = ""; });
      const response = (await handleBoardRequest(approve("ovis/5", stage, kind, ["https://github.com/o/r/pull/5", "abc"]), "/api/board/action", fake.run))!;
      expect(response.status).toBe(422);
      expect(((await response.json()) as { error: { message: string } }).error.message).toMatch(/Nothing was merged/);
      expect(fake.merged).toEqual([]);
    }
  });

  it("approves a plan, a permission, and a merge it was shown", async () => {
    const plan = board([{ id: "ovis/5", state: "idle", stage: "plan", title: "T" }]);
    expect((await handleBoardRequest(approve("ovis/5", "plan", "", [null, null]), "/api/board/action", plan.run))!.status).toBe(200);
    const asks = board([{ id: "ovis/6", state: "blocked", stage: "asks", kind: "permission", title: "T" }]);
    expect(await (await handleBoardRequest(approve("ovis/6", "asks", "permission", [null, null]), "/api/board/action", asks.run))!.json()).toEqual({ message: "ovis/6: approved" });
    const merge = board([{ id: "ovis/7", state: "done", stage: "approval", title: "T", pr: "p", reviewedHead: "h" }]);
    expect((await handleBoardRequest(approve("ovis/7", "approval", "", ["p", "h"]), "/api/board/action", merge.run))!.status).toBe(200);
    expect(merge.merged).toEqual(["ovis/7"]);
    // a merge whose pull request or reviewed commit changed since it was shown is the board's to refuse
    const changed = board([{ id: "ovis/8", state: "done", stage: "approval", title: "T", pr: "p", reviewedHead: "new" }]);
    expect((await handleBoardRequest(approve("ovis/8", "approval", "", ["p", "old"]), "/api/board/action", changed.run))!.status).toBe(422);
    expect(changed.merged).toEqual([]);
  });

  it("says early, without asking the board to act, when the task already moved on", async () => {
    const moved = board([{ id: "ovis/5", state: "done", stage: "approval", title: "T" }]);
    const stale = (await handleBoardRequest(approve("ovis/5", "plan", "", [null, null]), "/api/board/action", moved.run))!;
    expect(stale.status).toBe(409);
    expect(moved.calls).toEqual([["remote", "list"]]);
    // an approve that names no step is refused before the board is asked anything
    const bare = board([]);
    expect((await handleBoardRequest(post({ action: "approve", id: "ovis/6" }), "/api/board/action", bare.run))!.status).toBe(400);
    expect(bare.calls).toEqual([]);
  });

  it("never runs the board for a bad id or action", async () => {
    const fake = board([]);
    for (const body of [{ action: "archive", id: "--done" }, { action: "archive", id: "ovis/5; rm -rf ~" }, { action: "tell", id: "ovis/5" }, { action: "archive-done", repo: "--on" }]) {
      const response = (await handleBoardRequest(post(body), "/api/board/action", fake.run))!;
      expect(response.status).toBe(400);
    }
    expect((await handleBoardRequest(new Request("http://ovis.test/api/board/action"), "/api/board/action", fake.run))!.status).toBe(400);
    expect(fake.calls).toEqual([]);
  });

  it("passes the board's refusal on in its own words", async () => {
    const response = (await handleBoardRequest(post({ action: "stop", id: "ovis/99" }), "/api/board/action", board([], { code: 1, stdout: "", stderr: "No task ovis/99" }).run))!;
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: { code: "board_refused", message: "No task ovis/99" } });
  });

  it("names the signal when the board command was killed", () => {
    expect(boardWords({ code: 143, stdout: "", stderr: "", signal: "SIGTERM" })).toBe("herdr-projects was stopped (SIGTERM) before it finished");
  });

  it("answers 404 where the board is not installed, and leaves other paths alone", async () => {
    expect((await handleBoardRequest(new Request("http://ovis.test/api/board/tasks"), "/api/board/tasks", board([], null).run))!.status).toBe(404);
    expect(await handleBoardRequest(new Request("http://ovis.test/api/other"), "/api/other", board([], null).run)).toBeNull();
  });
});


describe("splitting a board task", () => {
  const parent = { id: "main/256", key: "MAIN", n: 256, title: "Parent", description: "Keep this description." };
  const layers = [
    { title: "Data", scope: "Add the schema." },
    { title: "API", scope: "Add the endpoint." },
    { title: "UI", scope: "Add the dialog." },
  ];
  const ask = (id = parent.id) => post({ action: "split", id, layers });

  function splitBoard({ rows = [parent], refuseSecond = false }: { rows?: Row[]; refuseSecond?: boolean } = {}) {
    const fake = board(rows);
    let added = 260;
    const run = async (args: string[]) => {
      if (args[0] !== "add") return fake.run(args);
      fake.calls.push(args);
      if (added === 261 && refuseSecond) return { code: 1, stdout: "", stderr: "Can't delegate API" };
      return ok(`main/${++added}: added`);
    };
    return { run, calls: fake.calls };
  }

  it("delegates the layers in a chain, updates the description and tells the parent", async () => {
    const { run, calls } = splitBoard();
    const response = (await handleBoardRequest(ask("MAIN-256"), "/api/board/action", run))!;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ message: "MAIN-256 split into main/261, main/262, main/263" });
    expect(calls.map((args) => args[0])).toEqual(["remote", "add", "add", "add", "describe", "tell"]);
    expect(calls[0]).toEqual(["remote", "list"]);
    for (const [index, layer] of layers.entries()) {
      const args = calls[index + 1]!;
      const desc = args[5]!;
      expect(args).toEqual(["add", layer.title, "--repo", "main", "--desc", desc, "--delegate", ...(index ? ["--after", `main/${260 + index}`] : [])]);
      expect(desc).toStartWith(`Parent: MAIN-256\nLayer ${index + 1}/3 of a stack split from MAIN-256 ("Parent"); the layers merge in order: 1/3 Data; 2/3 API; 3/3 UI`);
      expect(desc).toEndWith(`## This layer\n${layer.scope}`);
    }
    expect(calls[4]?.slice(0, 2)).toEqual(["describe", "main/256"]);
    expect(calls[4]?.[2]).toMatch(/^Keep this description\.\n\n## Decisions by the human\n- \d{4}-\d{2}-\d{2}: split into stacked PRs: main\/261 1\/3 Data, main\/262 2\/3 API, main\/263 3\/3 UI$/);
    expect(calls[5]?.slice(0, 2)).toEqual(["tell", "main/256"]);
    expect(calls[5]?.[2]).toContain('main/261 (1/3 Data), main/262 (2/3 API), main/263 (3/3 UI). Do not implement them here.');
  });

  it("reports the layer already created when the second add is refused", async () => {
    const { run, calls } = splitBoard({ refuseSecond: true });
    const response = (await handleBoardRequest(ask(), "/api/board/action", run))!;
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ error: { code: "board_refused", message: "Created main/261 before the board refused layer 2: Can't delegate API" } });
    expect(calls.map((args) => args[0])).toEqual(["remote", "add", "add"]);
  });

  it("refuses missing or archived parents and parents that already have a child", async () => {
    for (const rows of [[], [{ ...parent, archivedAt: 5 }], [parent, { id: "main/261", title: "Child", description: "Parent: MAIN-256", archivedAt: 5 }]]) {
      const { run, calls } = splitBoard({ rows });
      const response = (await handleBoardRequest(ask(), "/api/board/action", run))!;
      expect(response.status).toBe(422);
      expect(calls).toEqual([["remote", "list"]]);
    }
  });

  it("rejects invalid input before running the board", async () => {
    const { run, calls } = splitBoard();
    const response = (await handleBoardRequest(post({ action: "split", id: parent.id, layers: layers.slice(0, 1) }), "/api/board/action", run))!;
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_board_action" } });
    expect(calls).toEqual([]);
  });
});

describe("Mission Control Coordinator", () => {
  it("uses the selected socket, never starts on GET and verifies the pane", async () => {
    const socket = "/fixture/herdr.sock";
    const request = new Request("http://localhost/api/board/coordinator");
    const calls: Array<{ args: string[]; socket?: string }> = [];
    let reply: unknown = { state: "none", pane: "" };
    const run = async (args: string[], options?: { socket?: string }) => {
      const addressed = options?.socket;
      calls.push({ args, ...(addressed === undefined ? {} : { socket: addressed }) });
      return { code: 0, stdout: JSON.stringify(reply), stderr: "" };
    };
    const pane = { pane_id: "w1:p2", terminal_id: "new-terminal", workspace_id: "w1" };
    const snapshot = async () => ({ panes: [pane] }) as Awaited<ReturnType<Parameters<typeof handleBoardCoordinator>[0]["snapshot"]>>; // no-smell: Only pane identity is read.
    const get = () => handleBoardCoordinator({ request, socket, snapshot, run });
    const start = () => handleBoardCoordinator({ request: new Request(request, { method: "POST" }), socket, snapshot, run });
    expect(await (await get()).json()).toEqual({ state: "stopped" });
    expect(calls).toEqual([{ args: ["coordinator", "--json"], socket }]);
    reply = { ok: false, msg: "Starting the Coordinator: enter again in a moment." };
    expect(await (await start()).json()).toEqual({ state: "starting" });
    expect(calls[1]).toEqual({ args: ["remote", "do", btoa(JSON.stringify({ action: "coordinator-open", focus: false }))], socket });
    reply = { state: "idle", pane: "old-pane" };
    expect(await (await get()).json()).toEqual({ state: "starting" });
    reply = { state: "idle", pane: "w1:p2" };
    expect(await (await get()).json()).toEqual({ state: "running", paneId: "w1:p2", workspaceId: "w1", terminalId: "new-terminal", herdrLifetime: null });
    expect((await handleBoardCoordinator({ request, socket, snapshot, run: async () => null })).status).toBe(404);
  });
});

describe("board family actions", () => {
  const id = "main/256";
  const children = ["main/261", "main/262", "main/263"];
  const rows = [256, 261, 262, 263, 300].map((n) => ({
    id: `main/${n}`, key: "MAIN", n, title: `Task ${n}`,
    description: n >= 261 && n <= 263 ? "Parent: MAIN-256" : "",
  }));
  const send = (body: unknown, run: ReturnType<typeof board>["run"]) => handleBoardRequest(post(body), "/api/board/action", run);

  type Guarded = { action: "guarded-archive" | "guarded-clear"; id: string; parent: string | null; stop?: boolean };
  const guardedRequest = (args: string[]): Guarded | null => args[0] === "remote" && args[1] === "do"
    ? JSON.parse(atob(args[2]!)) : null;
  const guardedReply = (data: { ok: boolean; msg: string; code?: string; stopped?: string }) => ok(JSON.stringify(data));

  function familyBoard({ tasks = rows, reply }: { tasks?: Row[]; reply?: (args: string[]) => BoardRun | undefined } = {}) {
    const current = tasks.map((row) => ({ ...row }));
    const fake = board(current, ok(""));
    return { calls: fake.calls, current, run: async (args: string[]) => {
      if (args[0] === "remote" && args[1] === "list") return fake.run(args);
      fake.calls.push(args);
      const request = guardedRequest(args);
      const guardedAction = request?.action === "guarded-clear" ? "clear" : "archive";
      const [action, taskId] = request ? [guardedAction, request.id] : args;
      const index = current.findIndex((row) => row["id"] === taskId);
      const task = current[index];
      if (!task) return { code: 1, stdout: "", stderr: "task missing" };
      if (request?.parent && task["description"] !== "Parent: MAIN-256") {
        return guardedReply({ ok: false, code: "board_task_moved", msg: "Child changed parents" });
      }
      let stopped: string | undefined;
      if (request?.stop && task["state"] === "working" && !task["mergeIntent"] && !task["autoMerge"]) {
        reply?.(["stop", taskId!]);
        Object.assign(task, { state: "idle", stage: "stopped" });
        stopped = `Stopped ${taskId}.`;
      }
      if (!request && action === "stop") {
        Object.assign(task, { state: "idle", stage: "stopped" });
        return reply?.(args) ?? ok(`Stopped ${taskId}.`);
      }
      if (!request && action !== "restore" && task["state"] === "working") {
        return { code: 1, stdout: "", stderr: `${taskId} is in the middle of a workflow step. Stop it first.` };
      }
      const answer = reply?.([action!, taskId!]) ?? ok("");
      if (answer.code === 0) {
        if (action === "clear") current.splice(index, 1);
        if (action === "archive") task["archivedAt"] = 5;
        if (action === "restore") task["archivedAt"] = null;
      }
      return request ? guardedReply({ ok: answer.code === 0, msg: answer.stdout || answer.stderr, ...(stopped !== undefined && { stopped }) }) : answer;
    } };
  }

  const guardedCall = (args: string[], stop = false) => {
    const [action, taskId] = args;
    const parent = taskId === id ? null : id;
    if (action === "restore") return args;
    return ["remote", "do", btoa(JSON.stringify({
      action: `guarded-${action}`, id: taskId, parent, ...(action === "archive" ? { stop } : {}),
    }))];
  };
  const checkedCalls = (commands: string[][], working: string[] = []) => commands.flatMap((args) => [
    ["remote", "list"], guardedCall(args, working.includes(args[1] ?? "")),
  ]);

  it.each([
    ["archive", [...children, id], "Archived"],
    ["restore", [id, ...children], "Restored"],
  ])("runs %s once per task in order", async (action, order, verb) => {
    const fake = familyBoard({ tasks: rows.map((row) => ({ ...row, archivedAt: action === "restore" ? 5 : undefined })) });
    const response = await send({ action, id, children }, fake.run);
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({ message: `${verb} MAIN-256 and its 3 child tasks: MAIN-261, MAIN-262, MAIN-263` });
    expect(fake.calls).toEqual(checkedCalls(order.map((taskId) => [action, taskId])));
  });

  it.each([
    ["unrelated", rows, ["main/261", "main/300"]],
    ["new child", rows, ["main/261", "main/262"]],
    ["reparented child", rows.map((row) => row.n === 262 ? { ...row, description: "Parent: MAIN-300" } : row), children],
  ])("refuses a changed stack (%s) before running any command", async (_reason, current, requested) => {
    const fake = board(current);
    const response = await send({ action: "clear", id, children: requested }, fake.run);
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({ error: { code: "board_task_moved" } });
    expect(fake.calls).toEqual([["remote", "list"]]);
  });

  it("archives active children and restores only those included in Undo", async () => {
    const selected = children.slice(0, 2);
    const fake = familyBoard({ tasks: rows.map((row) => ({ ...row, archivedAt: row.n === 263 ? 5 : undefined })) });
    expect((await send({ action: "archive", id, children: selected }, fake.run))?.status).toBe(200);
    expect(fake.calls).toEqual(checkedCalls([["archive", "main/261"], ["archive", "main/262"], ["archive", id]]));
    const archived = familyBoard({ tasks: rows.map((row) => ({ ...row, archivedAt: 5 })) });
    expect((await send({ action: "restore", id, children: selected }, archived.run))?.status).toBe(200);
    expect(archived.calls).toEqual(checkedCalls([["restore", id], ["restore", "main/261"], ["restore", "main/262"]]));
  });

  it("stops working family members before archiving each of them", async () => {
    const working = new Set([id, "main/261"]);
    const fake = familyBoard({
      tasks: rows.map((row) => ({ ...row, state: working.has(row.id) || row.n === 262 ? "working" : "idle", stage: row.n === 262 ? "progress" : "" })),
      reply: ([action, taskId]) => {
        if (action === "stop" && taskId) working.delete(taskId);
        if (action === "archive" && taskId && working.has(taskId)) return { code: 1, stdout: "", stderr: "Stop its agent first" };
      },
    });
    const response = await send({ action: "archive", id, children }, fake.run);
    expect(response?.status).toBe(200);
    expect(fake.calls).toEqual(checkedCalls([...children, id].map((child) => ["archive", child]), [id, "main/261"]));
  });

  it("lets the board refuse an automatic merge without stopping it", async () => {
    const fake = familyBoard({
      tasks: rows.map((row) => row.n === 261 ? { ...row, state: "working", stage: "merging", autoMerge: true } : row),
      reply: ([action]) => action === "archive" ? { code: 1, stdout: "", stderr: "An automatic merge must finish first" } : undefined,
    });
    const response = await send({ action: "archive", id, children }, fake.run);
    expect(response?.status).toBe(422);
    expect(fake.calls).toEqual(checkedCalls([["archive", "main/261"]]));
  });

  it("leaves an approved merge intent on a reviewing child intact", async () => {
    const intent = { head: "approved-head", auto: false };
    const task = { ...rows[1]!, state: "working", stage: "reviewing", mergeIntent: intent };
    const fake = familyBoard({
      tasks: rows.map((row) => row.id === task.id ? task : row),
      reply: ([action]) => action === "archive" ? { code: 1, stdout: "", stderr: "An automatic merge must finish first" } : undefined,
    });
    const response = await send({ action: "archive", id, children }, fake.run);
    expect(response?.status).toBe(422);
    expect(await response?.json()).toMatchObject({ error: { message: expect.stringContaining("An automatic merge must finish first") } });
    expect(fake.calls).toEqual(checkedCalls([["archive", task.id]]));
    expect(fake.current.find((row) => row["id"] === task.id)).toEqual(task);
  });

  it("preserves a merge that takes effect after the final list", async () => {
    const fake = familyBoard({
      tasks: rows.map((row) => row.n === 261 ? { ...row, state: "working", stage: "reviewing" } : row),
      reply: ([action]) => action === "archive" ? { code: 1, stdout: "", stderr: "An automatic merge must finish first" } : undefined,
    });
    const child = fake.current.find((row) => row["id"] === "main/261")!;
    const intent = { head: "approved-head" };
    const response = await send({ action: "archive", id, children }, async (args) => {
      if (guardedRequest(args)?.id === "main/261") child["mergeIntent"] = intent;
      return fake.run(args);
    });
    expect(response?.status).toBe(422);
    expect(fake.calls).toEqual(checkedCalls([["archive", "main/261"]], ["main/261"]));
    expect(child).toMatchObject({ stage: "reviewing", mergeIntent: intent });
    expect(child["archivedAt"]).toBeUndefined();
  });

  const withoutGuards = (fake: ReturnType<typeof familyBoard>, action: string) => async (args: string[]) => {
    if (!guardedRequest(args)) return fake.run(args);
    fake.calls.push(args);
    return guardedReply({ ok: false, msg: `Unknown action guarded-${action}` });
  };

  it.each([
    ["archive", "Archived"],
  ])("falls back to plain commands for %s on a board without guarded actions", async (action, verb) => {
    const working = [id, "main/261"];
    const fake = familyBoard({
      tasks: rows.map((row) => working.includes(row.id) ? { ...row, state: "working", stage: "working" } : row),
      // what the real board prints for a plain clear or archive
      reply: ([command, taskId]) => command === action ? ok(`MAIN-${taskId?.split("/")[1]}: ${action === "clear" ? "removed" : "archived"}`) : undefined,
    });
    const response = await send({ action, id, children }, withoutGuards(fake, action));
    expect(response?.status).toBe(200);
    expect(await response?.json()).toEqual({
      message: [`${verb} MAIN-256 and its 3 child tasks: MAIN-261, MAIN-262, MAIN-263`, "Stopped main/261.", "Stopped main/256."].join("\n"),
    });
    expect(fake.calls).toEqual([...children, id].flatMap((taskId) => [
      ["remote", "list"],
      guardedCall([action, taskId], working.includes(taskId)),
      ...(working.includes(taskId) ? [["stop", taskId]] : []),
      [action, taskId],
    ]));
    if (action === "clear") expect(fake.current.map((row) => row["id"])).toEqual(["main/300"]);
    else expect(fake.current.filter((row) => row["archivedAt"] === 5).map((row) => row["id"])).toEqual([id, ...children]);
  });

  it("validates family actions before calling the board", async () => {
    const fake = board(rows);
    for (const request of [
      ...["stop", "approve", "archive-done", "split"].map((action) => ({ action, id, children })),
      ...[[id], ["main/261", "main/261"], Array.from({ length: 21 }, (_, index) => `main/${index + 1}`)].map((children) => ({ action: "clear", id, children })),
    ]) {
      const response = await send(request, fake.run);
      expect(response?.status).toBe(400);
      expect(await response?.json()).toMatchObject({ error: { code: "invalid_board_action" } });
    }
    expect(fake.calls).toEqual([]);
  });

  const removalsOf = async (run: ReturnType<typeof board>["run"]) => {
    const listed = await (await handleBoardRequest(getTasks(), "/api/board/tasks", run))!.json() as { removals: { id: string; state: string; message: string }[] };
    return Object.fromEntries(listed.removals.map(({ id: task, state, message }) => [task, { state, message }]));
  };

  it("answers a clear at once and removes the tasks in the background", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fake = familyBoard({ reply: ([action, taskId]) => action === "clear" ? ok(`${taskId}: removed`) : undefined });
    const timeouts: (number | undefined)[] = [];
    const run = async (args: string[], options?: { timeoutMs?: number }) => {
      if (guardedRequest(args)) {
        timeouts.push(options?.timeoutMs);
        await held;
      }
      return fake.run(args);
    };
    const response = await send({ action: "clear", id, children }, run);
    expect(response?.status).toBe(202);
    expect(await response?.json()).toEqual({ message: "Removing MAIN-261, MAIN-262, MAIN-263, MAIN-256…" });
    const during = await removalsOf(run);
    for (const task of [id, ...children]) expect(during[task]?.state).toBe("removing");
    release();
    await waitForRemovals();
    const after = await removalsOf(run);
    for (const task of [id, ...children]) expect(after[task]).toEqual({ state: "removed", message: `${task}: removed` });
    expect(timeouts).toEqual([600_000, 600_000, 600_000, 600_000]);
  });

  it("runs the children's clears together, then the parent", async () => {
    const fake = familyBoard();
    const events: string[] = [];
    const response = await send({ action: "clear", id, children }, async (args) => {
      const task = guardedRequest(args)?.id;
      if (!task) return fake.run(args);
      events.push(`start ${task}`);
      await Bun.sleep(5);
      events.push(`end ${task}`);
      return fake.run(args);
    });
    expect(response?.status).toBe(202);
    await waitForRemovals();
    expect(events.slice(0, 3)).toEqual(children.map((task) => `start ${task}`));
    expect(events.slice(-2)).toEqual([`start ${id}`, `end ${id}`]);
  });

  it("reports the board's own reason when one clear fails", async () => {
    const fake = familyBoard({ reply: ([action, taskId]) => {
      if (action !== "clear") return undefined;
      return taskId === "main/262" ? { code: 1, stdout: "", stderr: "main/262: worktree locked" } : ok(`${taskId}: removed`);
    } });
    expect((await send({ action: "clear", id, children }, fake.run))?.status).toBe(202);
    await waitForRemovals();
    const after = await removalsOf(fake.run);
    expect(after["main/262"]).toEqual({ state: "failed", message: "MAIN-262 could not be removed: main/262: worktree locked" });
    expect(after["main/261"]?.state).toBe("removed");
    expect(after["main/263"]?.state).toBe("removed");
    // the parent waits for all its children
    expect(after[id]).toEqual({ state: "failed", message: "MAIN-256 could not be removed: MAIN-262 is still on the board" });
    expect(fake.current.map((row) => row["id"])).toEqual([id, "main/262", "main/300"]);
    for (const { message } of Object.values(after)) expect(message).not.toContain("refused");
  });

  it("treats a task the board no longer has as removed", async () => {
    const fake = familyBoard();
    const response = await send({ action: "clear", id: "main/9" }, fake.run);
    expect(response?.status).toBe(202);
    expect(await response?.json()).toEqual({ message: "main/9 was already removed" });
    expect(fake.calls).toEqual([["remote", "list"]]);
    expect((await removalsOf(fake.run))["main/9"]).toEqual({ state: "removed", message: "main/9 was already removed" });
    // a family whose members are gone is no change either
    const gone = await send({ action: "clear", id: "main/391", children: ["main/392", "main/393"] }, fake.run);
    expect(gone?.status).toBe(202);
  });

  it("counts a failed clear as removed when the task is gone afterwards", async () => {
    const fake = familyBoard();
    const response = await send({ action: "clear", id: "main/300" }, async (args) => {
      if (!guardedRequest(args)) return fake.run(args);
      fake.current.splice(fake.current.findIndex((row) => row["id"] === "main/300"), 1);
      return { code: 1, stdout: "", stderr: "no such task" };
    });
    expect(response?.status).toBe(202);
    await waitForRemovals();
    expect((await removalsOf(fake.run))["main/300"]).toEqual({ state: "removed", message: "MAIN-300 was already removed" });
  });

  it("does not start a second clear for a task already being removed", async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fake = familyBoard();
    const run = async (args: string[]) => {
      if (guardedRequest(args)) await held;
      return fake.run(args);
    };
    expect((await send({ action: "clear", id: "main/300" }, run))?.status).toBe(202);
    const again = await send({ action: "clear", id: "MAIN-300" }, run);
    expect(again?.status).toBe(202);
    expect(await again?.json()).toEqual({ message: "MAIN-300 is already being removed" });
    release();
    await waitForRemovals();
    expect(fake.calls.filter((args) => guardedRequest(args))).toHaveLength(1);
  });

  it("keeps the board's kept-work notice", async () => {
    const notice = "MAIN-300: removed. Kept, so no work is lost: ~/wt (uncommitted changes)";
    const fake = familyBoard({ reply: ([action]) => action === "clear" ? ok(notice) : undefined });
    await send({ action: "clear", id: "main/300" }, fake.run);
    await waitForRemovals();
    expect((await removalsOf(fake.run))["main/300"]).toEqual({ state: "removed", message: notice });
  });

  it("leaves a child the board reparented, and its parent, on the board", async () => {
    const fake = familyBoard();
    const moved = fake.current.find((row) => row["id"] === "main/262")!;
    const response = await send({ action: "clear", id, children }, async (args) => {
      if (guardedRequest(args)?.id === "main/262") moved["description"] = "Parent: MAIN-300";
      return fake.run(args);
    });
    expect(response?.status).toBe(202);
    await waitForRemovals();
    const after = await removalsOf(fake.run);
    expect(after["main/262"]).toEqual({ state: "failed", message: "MAIN-262 could not be removed: Child changed parents" });
    expect(after[id]?.state).toBe("failed");
    expect(fake.current.map((row) => row["id"])).toEqual([id, "main/262", "main/300"]);
  });

  it("reports the guarded parent refusal when another child attached meanwhile", async () => {
    const fake = familyBoard();
    const response = await send({ action: "clear", id, children }, async (args) => {
      const request = guardedRequest(args);
      if (request?.id === id) return guardedReply({ ok: false, code: "board_task_moved", msg: "main/300 is still a child of main/256." });
      return fake.run(args);
    });
    expect(response?.status).toBe(202);
    await waitForRemovals();
    const after = await removalsOf(fake.run);
    expect(after[id]).toEqual({ state: "failed", message: "MAIN-256 could not be removed: main/300 is still a child of main/256." });
    for (const child of children) expect(after[child]?.state).toBe("removed");
  });

  it("falls back to the plain stop and clear on a board without guarded actions", async () => {
    const working = [id, "main/261"];
    const fake = familyBoard({
      tasks: rows.map((row) => working.includes(row.id) ? { ...row, state: "working", stage: "working" } : row),
      reply: ([command, taskId]) => command === "clear" ? ok(`MAIN-${taskId?.split("/")[1]}: removed`) : undefined,
    });
    expect((await send({ action: "clear", id, children }, withoutGuards(fake, "clear")))?.status).toBe(202);
    await waitForRemovals();
    for (const task of [id, ...children]) {
      const own = fake.calls.filter((args) => args[1] === task || guardedRequest(args)?.id === task);
      expect(own).toEqual([guardedCall(["clear", task]), ...(working.includes(task) ? [["stop", task]] : []), ["clear", task]]);
    }
    const after = await removalsOf(fake.run);
    expect(after["main/261"]).toEqual({ state: "removed", message: "Stopped main/261.\nMAIN-261: removed" });
    expect(fake.current.map((row) => row["id"])).toEqual(["main/300"]);
  });
});
