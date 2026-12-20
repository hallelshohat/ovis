import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inputLedger, typingOf } from "../terminal/input-ledger.ts";
import { createUnsentStartWatch, unsentBoardPrompt, UNSENT_MIN_AGE_MS, type UnsentInput } from "./unsent-start.ts";

const RULE = "─".repeat(60);
const HEAD = "Work board task main/430, role: agent. Inferred regression: access snapshots, drop the job";
/** Claude Code's screen with `rows` in its input box, the first behind its `❯`. */
const claudeScreen = (...rows: string[]) => ["● Claude Code", "", RULE, ...rows.map((row, index) => (index === 0 ? `❯ ${row}` : `  ${row}`)), RULE, "  ? for shortcuts"].join("\n");
const T0 = 1_800_000_000_000;

describe("unsentBoardPrompt", () => {
  const base = (): UnsentInput => ({
    task: { id: "main/430", stage: "working", agent: "claude", pane: "w:p1", terminal: "term_1" },
    said: { at: T0, head: HEAD },
    pane: { terminal_id: "term_1", agent_status: "idle" },
    screen: claudeScreen(HEAD),
    now: T0 + UNSENT_MIN_AGE_MS + 1,
  });

  it("returns the box for the board's text left unsent", () => {
    expect(unsentBoardPrompt(base())).toBe(`❯ ${HEAD}`);
  });
  it("matches a prompt Claude wrapped over several rows", () => {
    expect(unsentBoardPrompt({ ...base(), screen: claudeScreen(HEAD.slice(0, 20), HEAD.slice(20, 45), HEAD.slice(45)) })).not.toBeNull();
  });
  it("null while Claude works", () => {
    expect(unsentBoardPrompt({ ...base(), pane: { terminal_id: "term_1", agent_status: "working" } })).toBeNull();
  });
  it("null for text a person typed", () => {
    expect(unsentBoardPrompt({ ...base(), screen: claudeScreen("fix the tests") })).toBeNull();
  });
  it("null when the box is empty or shows Claude's grey tip", () => {
    expect(unsentBoardPrompt({ ...base(), screen: claudeScreen("") })).toBeNull();
    expect(unsentBoardPrompt({ ...base(), screen: claudeScreen('Try "write a test for index.ts"') })).toBeNull();
  });
  it("null when the terminal changed, the board's text is too new, or none is the newest", () => {
    expect(unsentBoardPrompt({ ...base(), pane: { terminal_id: "term_2", agent_status: "idle" } })).toBeNull();
    expect(unsentBoardPrompt({ ...base(), now: T0 + 1_000 })).toBeNull();
    expect(unsentBoardPrompt({ ...base(), said: null })).toBeNull();
  });
});

describe("createUnsentStartWatch", () => {
  let root: string;
  let listener: ReturnType<typeof Bun.listen<{ buffer: string }>>;
  let screen: string;
  let screenAfterReads: { after: number; screen: string } | null;
  let reads: number;
  let calls: { method: string; params: Record<string, unknown> }[];
  let socketBefore: string | undefined;
  let clock: number;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "ovis-unsent-start-"));
    mkdirSync(join(root, "tasks", "main", "430"), { recursive: true });
    writeFileSync(join(root, "tasks", "main", "430", "said-by.jsonl"), [
      JSON.stringify({ by: "you", head: "an older note", at: T0 - 60_000 }),
      JSON.stringify({ by: "board", head: HEAD, sum: "x", at: T0, typed: true }),
    ].join("\n") + "\n");
    screen = claudeScreen(HEAD);
    screenAfterReads = null;
    reads = 0;
    calls = [];
    clock = T0 + UNSENT_MIN_AGE_MS;
    socketBefore = process.env["HERDR_SOCKET"];
    const socket = join(root, "herdr.sock");
    process.env["HERDR_SOCKET"] = socket;
    listener = Bun.listen<{ buffer: string }>({
      unix: socket,
      socket: {
        open(socket) { socket.data = { buffer: "" }; },
        data(socket, chunk) {
          socket.data.buffer += chunk.toString();
          if (!socket.data.buffer.includes("\n")) return;
          const request = JSON.parse(socket.data.buffer) as { id: string; method: string; params?: Record<string, unknown> };
          calls.push({ method: request.method, params: request.params ?? {} });
          const id = typeof request.params?.["pane_id"] === "string" ? request.params["pane_id"] : "";
          if (request.method === "pane.read") reads++;
          const shown = screenAfterReads && reads > screenAfterReads.after ? screenAfterReads.screen : screen;
          const result = request.method === "pane.get"
            ? { pane: { pane_id: id, workspace_id: "w", tab_id: "w:t1", terminal_id: "term_1", focused: false, revision: 0, agent: "claude", agent_status: "idle" } }
            : request.method === "pane.read" ? { read: { text: shown } }
            : {};
          socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
        },
      },
    });
  });

  afterEach(() => {
    listener.stop(true);
    if (socketBefore === undefined) delete process.env["HERDR_SOCKET"];
    else process.env["HERDR_SOCKET"] = socketBefore;
    rmSync(root, { recursive: true, force: true });
  });

  const watch = () => createUnsentStartWatch({
    dataDir: root, now: () => clock, tickMs: 3_600_000,
    read: async () => ({ tasks: [{ id: "main/430", stage: "working", agent: "claude", pane: "w:p1", terminal: "term_1" }] }),
  });
  const enters = () => calls.filter(call => call.method === "pane.send_keys");
  async function ticks(w: ReturnType<typeof watch>) {
    await w.tick();
    clock += 25_000;
    await w.tick();
    clock += 15_000;
    await w.tick();
  }

  it("reproduces a lost Enter and submits it once", async () => {
    const w = watch();
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([{ method: "pane.send_keys", params: { pane_id: "w:p1", keys: ["Enter"] } }]);
  });

  it("never presses when the box changed between ticks", async () => {
    const w = watch();
    await w.tick();
    clock += 25_000;
    screen = claudeScreen(`${HEAD} and also`);
    await w.tick();
    clock += 5_000;
    await w.tick();
    w.stop();
    expect(enters()).toEqual([]);
  });

  it("never presses when Ovis wrote to the pane in between", async () => {
    const w = watch();
    await w.tick();
    clock += 25_000;
    inputLedger.record("w:p1", typingOf("c1"));
    await w.tick();
    clock += 5_000;
    await w.tick();
    w.stop();
    expect(enters()).toEqual([]);
  });

  it("does not press when the box empties before the Enter", async () => {
    const w = watch();
    await w.tick();
    clock += 25_000;
    screenAfterReads = { after: 2, screen: claudeScreen("") };
    await w.tick().catch(() => {});
    w.stop();
    expect(enters()).toEqual([]);
  });
});
