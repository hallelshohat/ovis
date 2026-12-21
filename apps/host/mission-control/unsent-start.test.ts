import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inputLedger, typingOf } from "../terminal/input-ledger.ts";
import { createUnsentStartWatch, unsentBoardPrompt, UNSENT_MIN_AGE_MS, UNSENT_SKIP_LOG_MS, type UnsentInput } from "./unsent-start.ts";

const FIRST = "This task starts with a plan (your rules say how): write the plan and stop. Change nothing yet.";
const RULE = "─".repeat(60);
const HEAD = "Work board task main/430, role: planner. Inferred regression: access snapshots, drop the job";
/** Claude Code's screen with `rows` in its input box, the first behind its `❯`. */
const claudeScreen = (...rows: string[]) => ["● Claude Code", "", RULE, ...rows.map((row, index) => (index === 0 ? `❯ ${row}` : `  ${row}`)), RULE, "  ? for shortcuts"].join("\n");
const T0 = 1_800_000_000_000;

describe("unsentBoardPrompt", () => {
  const base = (): UnsentInput => ({
    task: { id: "main/430", stage: "working", agent: "claude", pane: "w:p1", terminal: "term_1", description: null },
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

function scrolledScreen(text: string, shown = 12, hidden?: number) {
  const rows = text.split("\n").flatMap(line => line.match(/.{1,56}/gu) ?? [""]);
  return ["▐▛███▜▌ Claude Code", "Welcome", "", `─── ↑ ${hidden ?? rows.length - shown} more `.padEnd(60, "─"),
    ...rows.slice(-shown).map(row => "  " + row), RULE, "  ? for shortcuts"].join("\n");
}

describe("MAIN-455: a start prompt scrolled out of Claude's box", () => {
  const ID = "main/455";
  const TERM = "term_66310b99b392160";
  const AT = 1797773401048;
  const TITLE = "Compare two simulation reports";
  // Preserve the long, wrapped description without publishing the private task.
  const DESCRIPTION = "Compare the results of each run. ".repeat(28)
    + 'Send questions and your closing summary to the parent with: herdr-projects tell main/448 "From <your id>: …".';
  const prompt = ["Work board task main/455, role: planner.", TITLE, DESCRIPTION, FIRST].join("\n\n");

  const SAID_HEAD = prompt.replace(/\s+/g, " ").slice(0, 200);

  const base455 = (): UnsentInput => ({
    task: { id: ID, stage: "working", agent: "claude", pane: "wPK:p2", terminal: TERM, description: DESCRIPTION },
    said: { at: AT, head: SAID_HEAD },
    pane: { terminal_id: TERM, agent_status: "idle" },
    screen: scrolledScreen(prompt),
    now: AT + 20_000,
  });

  it("returns the box for the MAIN-455 screen, its first line scrolled away", () => {
    const box = unsentBoardPrompt(base455());
    expect(box).not.toBeNull();
    expect(box?.replace(/\n  /g, "")).toContain(FIRST);
    expect(box).not.toContain("Work board task");
  });
  it("rejects a marker that cannot fit the hidden part of the wrapped description", () => {
    expect(unsentBoardPrompt({ ...base455(), screen: scrolledScreen(prompt, 12, 9) })).toBeNull();
  });
  for (const [name, edited] of [
    ["extra text after the instruction", prompt + "\nWAIT, I have not finished editing this draft."],
    ["edited description", prompt.replace("closing summary", "unfinished draft")],
    ["inserted quote", prompt.replace("closing summary", 'closing "summary')],
    ["missing space", prompt.replace("closing summary", "closingsummary")],
    ["unrecognized ending", prompt.replace(FIRST, "Write the plan and stop.")],
    ["a quoted board head", prompt + "\n" + SAID_HEAD],
  ] as const) {
    it(`rejects a scrolled box with ${name}`, () => {
      expect(unsentBoardPrompt({ ...base455(), screen: scrolledScreen(edited) })).toBeNull();
    });
  }
  it("does not mistake a scrolled quote of the prompt marker and head for the first row", () => {
    const screen = scrolledScreen(`${"notes\n".repeat(20)}❯ ${SAID_HEAD.slice(0, 50)}\nWAIT`, 2);
    expect(unsentBoardPrompt({ ...base455(), screen })).toBeNull();
  });
  it("only recognizes the planner ending on a planner start", () => {
    expect(unsentBoardPrompt({ ...base455(), said: { at: AT, head: SAID_HEAD.replace("planner", "agent") } })).toBeNull();
  });
  it("null for a scrolled draft that does not end with the board's description", () => {
    const draft = Array.from({ length: 30 }, (_, i) => `my own notes line ${i}`).join("\n");
    expect(unsentBoardPrompt({ ...base455(), screen: scrolledScreen(draft) })).toBeNull();
  });
  it("ignores an ordinary draft quoting the description's last line", () => {
    expect(unsentBoardPrompt({ ...base455(), screen: claudeScreen("My notes", DESCRIPTION.slice(-80)) })).toBeNull();
  });
  it("description proof only for the task's start prompt", () => {
    expect(unsentBoardPrompt({ ...base455(), said: { at: AT, head: "Review findings for main/455: …" } })).toBeNull();
    expect(unsentBoardPrompt({ ...base455(), said: { at: AT, head: SAID_HEAD.replace("main/455", "main/456") } })).toBeNull();
  });
  it("null for a description shorter than 40 chars", () => {
    const short = "Fix the report.";
    const screen = scrolledScreen(["Work board task main/455, role: planner.", TITLE, "x\n".repeat(30) + short, FIRST].join("\n\n"));
    expect(unsentBoardPrompt({ ...base455(), task: { ...base455().task, description: short }, screen })).toBeNull();
  });
  it("still null while Claude works or for another terminal", () => {
    expect(unsentBoardPrompt({ ...base455(), pane: { terminal_id: TERM, agent_status: "working" } })).toBeNull();
    expect(unsentBoardPrompt({ ...base455(), pane: { terminal_id: "term_x", agent_status: "idle" } })).toBeNull();
  });
});

describe("createUnsentStartWatch", () => {
  let root: string;
  let listener: ReturnType<typeof Bun.listen<{ buffer: string }>>;
  let screen: string;
  let screenAfterReads: { after: number; screen: string } | null;
  let reads: number;
  let failOnLookup: number | undefined;
  let agentStatus: () => string;
  let typeOnRead: number | undefined;
  let calls: { method: string; params: Record<string, unknown> }[];
  let socketBefore: string | undefined;
  let clock: number;
  const info = console.info;
  let logs: string[];

  beforeEach(() => {
    logs = [];
    console.info = (line: string) => { logs.push(line); };
    root = mkdtempSync(join(tmpdir(), "ovis-unsent-start-"));
    mkdirSync(join(root, "tasks", "main", "430"), { recursive: true });
    writeFileSync(join(root, "tasks", "main", "430", "said-by.jsonl"), [
      JSON.stringify({ by: "you", head: "an older note", at: T0 - 60_000 }),
      JSON.stringify({ by: "board", head: HEAD, sum: "x", at: T0, typed: true }),
    ].join("\n") + "\n");
    screen = claudeScreen(HEAD);
    screenAfterReads = null;
    reads = 0;
    failOnLookup = undefined;
    agentStatus = () => "idle";
    typeOnRead = undefined;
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
          if (request.method === "pane.get" && calls.filter(call => call.method === "pane.get").length === failOnLookup) {
            socket.end(`${JSON.stringify({ id: request.id, error: { code: "unavailable", message: "temporary lookup failure" } })}\n`);
            return;
          }
          const id = typeof request.params?.["pane_id"] === "string" ? request.params["pane_id"] : "";
          if (request.method === "pane.read") {
            reads++;
            if (reads === typeOnRead) inputLedger.record(id, typingOf("c1"));
          }
          const shown = screenAfterReads && reads > screenAfterReads.after ? screenAfterReads.screen : screen;
          const result = request.method === "pane.get"
            ? { pane: { pane_id: id, workspace_id: "w", tab_id: "w:t1", terminal_id: "term_1", focused: false, revision: 0, agent: "claude", agent_status: agentStatus() } }
            : request.method === "pane.read" ? { read: { text: shown } }
            : {};
          socket.end(`${JSON.stringify({ id: request.id, result })}\n`);
        },
      },
    });
  });

  afterEach(() => {
    console.info = info;
    listener.stop(true);
    if (socketBefore === undefined) delete process.env["HERDR_SOCKET"];
    else process.env["HERDR_SOCKET"] = socketBefore;
    rmSync(root, { recursive: true, force: true });
  });

  const watch = (description: string | null = null) => createUnsentStartWatch({
    dataDir: root, now: () => clock, tickMs: 3_600_000,
    read: async () => ({ tasks: [{ id: "main/430", stage: "working", agent: "claude", pane: "w:p1", terminal: "term_1", description }] }),
  });
  const enters = () => calls.filter(call => call.method === "pane.send_keys");
  async function ticks(w: ReturnType<typeof watch>) {
    await w.tick();
    clock += 25_000;
    await w.tick();
    clock += 15_000;
    await w.tick();
  }

  it("logs startup and one skip per message without logging the draft", async () => {
    clock = T0 + UNSENT_SKIP_LOG_MS;
    screen = claudeScreen("fix the tests");
    const w = watch();
    expect(logs).toEqual([`board: unsent start watch on (${root}, every 3600s)`]);
    await w.tick();
    await w.tick();
    w.stop();
    expect(logs.slice(1)).toEqual(["board: main/430's box holds text the unsent start watch does not press (agent idle, 1 row)"]);
  });

  it("delays the skip log for a matching prompt while Claude is busy", async () => {
    const w = watch();
    agentStatus = () => "working";
    clock = T0 + UNSENT_SKIP_LOG_MS - 1;
    await w.tick();
    expect(logs).toHaveLength(1);
    clock++;
    await w.tick();
    w.stop();
    expect(logs).toHaveLength(2);
  });

  it("does not log skips for an empty box or Claude's tip", async () => {
    clock = T0 + UNSENT_SKIP_LOG_MS;
    const w = watch();
    screen = claudeScreen("");
    await w.tick();
    screen = claudeScreen('Try "write a test for index.ts"');
    await w.tick();
    w.stop();
    expect(logs).toHaveLength(1);
  });

  it("reproduces a lost Enter and submits it once", async () => {
    const w = watch();
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([{ method: "pane.send_keys", params: { pane_id: "w:p1", keys: ["Enter"] } }]);
  });

  const description = "Review the report and explain every difference in the results. ".repeat(20);
  const header = HEAD.replace("planner. ", "planner.\n\n");
  const prompt = `${header}\n\n${description}\n\n${FIRST}`;

  for (const [hidden, expected] of [[14, 0], [43, 0], [44, 1]] as const) {
    it(`checks ${hidden} hidden rows against 40 preceding description lines on the first poll`, async () => {
      const lines = Array.from({ length: 49 }, (_, i) => `Review description line ${i + 1}`);
      const w = watch(lines.join("\n"));
      const draft = hidden === 14 ? [...lines.slice(0, 9), "My unfinished note", ...lines.slice(40)] : lines;
      screen = scrolledScreen(`${header}\n\n${draft.join("\n")}\n\n${FIRST}`, 12, hidden === 43 ? 43 : undefined);
      expect(screen).toContain(`↑ ${hidden} more`);
      for (const seconds of [20, 40, 70]) {
        clock = T0 + seconds * 1_000;
        await w.tick();
      }
      w.stop();
      expect(enters()).toHaveLength(expected);
    });
  }

  for (const [hidden, expected] of [[8, 0], [9, 1]] as const) {
    it(`counts hidden blank lines and wraps before a visible continuation (${hidden} rows)`, async () => {
      const prefix = `${"界".repeat(29)}\n\n${"x".repeat(112)}`;
      const visible = "Review every difference in the original test results.";
      const w = watch(prefix + visible);
      screen = scrolledScreen(`${visible}\n\n${FIRST}`, 12, hidden);
      await ticks(w);
      w.stop();
      expect(enters()).toHaveLength(expected);
    });
  }

  for (const layout of ["visible head", "scrolled"] as const) {
    it(`retries the first failed pane lookup and waits for 20 seconds of matching reads (${layout})`, async () => {
      const w = watch(description);
      screen = layout === "scrolled" ? scrolledScreen(prompt) : claudeScreen(HEAD);
      failOnLookup = 1;
      for (const seconds of [20, 30, 40, 50, 120]) {
        clock = T0 + seconds * 1_000;
        await w.tick();
        if (seconds === 20) expect(reads).toBe(0);
        expect(enters()).toHaveLength(seconds < 50 ? 0 : 1);
      }
      w.stop();
    });
  }

  it("keeps the original typing mark while the first lookup is unavailable", async () => {
    const w = watch(description);
    screen = scrolledScreen(prompt);
    failOnLookup = 1;
    await w.tick();
    inputLedger.record("w:p1", typingOf("c1"));
    clock += 10_000;
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([]);
  });

  it("never retries Enter after a failed final lookup", async () => {
    const w = watch(description);
    screen = scrolledScreen(prompt);
    await w.tick();
    failOnLookup = 3;
    clock += 20_000;
    await w.tick();
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([]);
    expect(calls.filter(call => call.method === "pane.get")).toHaveLength(3);
  });

  for (const initial of ["empty", "matching"] as const) {
    it(`retires a failed lookup after a successful ${initial} read`, async () => {
      const w = watch(description);
      screen = initial === "empty" ? claudeScreen("") : scrolledScreen(prompt);
      await w.tick();
      failOnLookup = 2;
      clock += 10_000;
      await w.tick();
      screen = scrolledScreen(prompt);
      clock += 10_000;
      await ticks(w);
      w.stop();
      expect(enters()).toEqual([]);
      expect(reads).toBe(1);
    });
  }

  const tail = Array.from({ length: 11 }, (_, i) => `Complete description row ${i}`).join("\n");
  const ending = `${tail}\n\n${FIRST}`;
  for (const [name, original, visible, expected] of [
    ["untouched hard line", "Disregard the outdated draft", "Disregard the outdated draft", 1],
    ["deleted first word", "Disregard the outdated draft", "the outdated draft", 0],
    ["replaced first word", "Disregard the outdated draft", "Use the outdated draft", 0],
    ["deleted word after a full row", "x".repeat(56) + "Disregard the outdated draft", "the outdated draft", 0],
    ["character wrap", "x".repeat(56) + "the outdated draft", "the outdated draft", 1],
    ["word wrap", "x".repeat(54) + " the outdated draft", "the outdated draft", 1],
    ["second word wrap", "a".repeat(54) + " " + "x".repeat(54) + " the outdated draft", "the outdated draft", 1],
    ["short second row", "a".repeat(54) + " Disregard the outdated draft", "the outdated draft", 0],
    ["wide character wrap", "x".repeat(55) + "界 draft", "界 draft", 1],
  ] as const) {
    it(`checks the first visible row before the first poll (${name})`, async () => {
      const w = watch(`Earlier paragraph\n${original}\n${tail}`);
      screen = scrolledScreen(`${visible}\n${ending}`, 15, 23);
      for (const seconds of [20, 40, 70]) {
        clock = T0 + seconds * 1_000;
        await w.tick();
      }
      w.stop();
      expect(enters()).toHaveLength(expected);
      if (!expected) expect(logs.slice(1)).toEqual([
        "board: main/430's box holds text the unsent start watch does not press (agent idle, 15 rows)",
      ]);
    });
  }

  for (const [name, initial, expected] of [
    ["resizing hides a note", scrolledScreen(`My unfinished notes. Do not send.\n${ending}`, 15, 19), 0],
    ["splitting a line hides a note", scrolledScreen(`My notes. ${ending}`, 14, 19), 0],
    ["a draft starts like a tip", claudeScreen('Try "this"', "my notes"), 0],
    ["a tip-like row scrolls away", scrolledScreen('Try "this"', 1, 19), 0],
    ["an empty box fills", claudeScreen(""), 1],
    ["a placeholder disappears", claudeScreen('Try "write a test"'), 1],
  ] as const) {
    it(`remembers the first read when ${name}`, async () => {
      const w = watch(`Previous paragraph\n${tail}`);
      for (const seconds of [20, 30, 50]) {
        clock = T0 + seconds * 1_000;
        screen = seconds === 20 ? initial : scrolledScreen(ending, 14, 20);
        await w.tick();
      }
      w.stop();
      expect(enters()).toHaveLength(expected);
    });
  }

  for (const [initial, count, expected] of [
    ["working", 22, 0], ["unknown", 22, 0], ["working", 21, 1],
  ] as const) {
    it(`tracks 21 then ${count} hidden rows while ${initial} before Claude becomes idle`, async () => {
      const w = watch(description);
      agentStatus = () => clock < T0 + 30_000 ? initial : "idle";
      for (const seconds of [10, 20, 30, 50]) {
        clock = T0 + seconds * 1_000;
        screen = scrolledScreen(prompt, 12, seconds === 10 ? 21 : count);
        await w.tick();
        if (seconds < 50) expect(enters()).toEqual([]);
      }
      w.stop();
      expect(enters()).toHaveLength(expected);
    });
  }

  it("retires a visible edit while working even if the original returns before idle", async () => {
    const w = watch(description);
    agentStatus = () => clock < T0 + 30_000 ? "working" : "idle";
    for (const seconds of [10, 20, 30, 50]) {
      clock = T0 + seconds * 1_000;
      screen = scrolledScreen(seconds === 20 ? `${prompt}\nWAIT` : prompt);
      await w.tick();
    }
    w.stop();
    expect(enters()).toEqual([]);
  });

  it("refuses Enter if Claude starts working at final confirmation", async () => {
    const w = watch(description);
    screen = scrolledScreen(prompt);
    agentStatus = () => reads === 2 ? "working" : "idle";
    await ticks(w);
    w.stop();
    expect(reads).toBe(3);
    expect(enters()).toEqual([]);
  });

  for (const [when, after, count, expected] of [
    ["increases between ticks", 1, 20, 0],
    ["decreases between ticks", 1, 18, 0],
    ["increases only at final confirmation", 2, 20, 0],
    ["stays unchanged", 2, 19, 1],
  ] as const) {
    it(`checks the hidden row count when it ${when} with identical visible text`, async () => {
      screen = scrolledScreen(prompt, 12, 19);
      const w = watch(description);
      screenAfterReads = { after, screen: scrolledScreen(prompt, 12, count) };
      await w.tick();
      clock += 25_000;
      await w.tick();
      expect(reads).toBeGreaterThan(after);
      screenAfterReads = null;
      await ticks(w);
      w.stop();
      expect(enters()).toHaveLength(expected);
    });
  }

  for (const [when, after] of [["from the first read", 0], ["after two clean reads", 2], ["during final confirmation", 3]] as const) {
    it(`retires a prompt with hidden rows below ${when}`, async () => {
      screen = scrolledScreen(prompt);
      const w = watch(description);
      screenAfterReads = { after, screen: screen.replace(RULE, "─── ↓ 1 more " + "─".repeat(47)) };
      for (const seconds of [10, 20, 30, 40]) {
        clock = T0 + seconds * 1_000;
        await w.tick();
      }
      screenAfterReads = null;
      await ticks(w);
      w.stop();
      expect(enters()).toEqual([]);
    });
  }

  it("also rejects a visible board head with hidden rows below", async () => {
    const w = watch();
    screen = screen.replace(`${RULE}\n  ?`, `─── ↓ 2 more ${"─".repeat(47)}\n  ?`);
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([]);
  });

  for (const [name, separator, expected] of [["a paragraph break", "\n\n", 1], ["an extra blank row", "\n", 0]] as const) {
    it(`checks a viewport beginning with ${name}`, async () => {
      const lines = Array.from({ length: 7 }, (_, i) => `Complete description row ${i}`).join("\n");
      const w = watch(`Previous paragraph${separator}${lines}`);
      screen = scrolledScreen(`Previous paragraph\n\n${lines}\n\n${FIRST}`, 11, 5);
      await ticks(w);
      w.stop();
      expect(enters()).toHaveLength(expected);
    });
  }

  it("rejects a visible edit made before the first read", async () => {
    const w = watch(description);
    clock = T0 + 5_000;
    inputLedger.record("w:p1", typingOf("c1"));
    screen = scrolledScreen(`${prompt}\nWAIT, I have not finished editing this draft.`);
    for (const seconds of [10, 20, 40]) {
      clock = T0 + seconds * 1_000;
      await w.tick();
    }
    w.stop();
    expect(enters()).toEqual([]);
  });

  it("retires an early match on an unrecorded edit even if the original returns", async () => {
    const w = watch(description);
    clock = T0 + 5_000;
    screen = scrolledScreen(prompt);
    await w.tick();
    screen = scrolledScreen(`${prompt}\nWAIT, I have not finished editing this draft.`);
    clock = T0 + 15_000;
    await w.tick();
    clock = T0 + 35_000;
    await w.tick();
    screen = scrolledScreen(prompt);
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([]);
  });

  for (const [name, start, initial, draft] of [
    ["an early start", 10_000, scrolledScreen(prompt), `${prompt}\nWAIT, I am still writing my instructions`],
    ["an empty box", 60_000, claudeScreen(""), `${"My notes\n".repeat(20)}${description.slice(-80)}`],
    ["a nonmatching box", 60_000, claudeScreen("My notes"), prompt],
  ] as const) {
    it(`rejects typing after reading ${name} and before the first eligible match`, async () => {
      const w = watch(description);
      clock = T0 + start;
      screen = initial;
      await w.tick();
      expect(reads).toBe(1);
      clock += 2_000;
      inputLedger.record("w:p1", typingOf("c1"));
      screen = scrolledScreen(draft);
      clock += 8_000;
      await w.tick();
      clock += 20_000;
      await w.tick();
      w.stop();
      expect(enters()).toEqual([]);
    });
  }

  it("starts the stillness timer only when an untouched prompt becomes eligible", async () => {
    const w = watch(description);
    clock = T0 + 5_000;
    screen = claudeScreen("");
    await w.tick();
    clock += 5_000;
    screen = scrolledScreen(prompt);
    await w.tick();
    clock += 10_000;
    await w.tick();
    clock += 10_000;
    await w.tick();
    expect(enters()).toEqual([]);
    clock += 10_000;
    await w.tick();
    w.stop();
    expect(enters()).toHaveLength(1);
  });

  it("leaves a scrolled start alone after typing and a long pause, but accepts a newer start", async () => {
    screen = scrolledScreen(prompt);
    const w = watch(description);
    await w.tick();
    inputLedger.record("w:p1", typingOf("c1"));
    screen = scrolledScreen(`${prompt}\nWAIT, I am still writing my instructions`);
    await ticks(w);
    expect(enters()).toEqual([]);

    appendFileSync(join(root, "tasks", "main", "430", "said-by.jsonl"),
      JSON.stringify({ by: "board", head: HEAD, at: clock, typed: true }) + "\n");
    screen = scrolledScreen(prompt);
    clock += UNSENT_MIN_AGE_MS;
    await ticks(w);
    w.stop();
    expect(enters()).toHaveLength(1);
  });

  it("never presses when the box changed between ticks", async () => {
    const w = watch();
    await w.tick();
    clock += 25_000;
    screen = claudeScreen(`${HEAD} and also`);
    await w.tick();
    clock += 25_000;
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
    clock += 25_000;
    await w.tick();
    w.stop();
    expect(enters()).toEqual([]);
  });

  it("rejects typing during the final reread even when the screen still looks unchanged", async () => {
    const w = watch();
    typeOnRead = 3;
    await ticks(w);
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([]);
  });

  it("does not press when the box empties before the Enter", async () => {
    const w = watch();
    await w.tick();
    clock += 25_000;
    screenAfterReads = { after: 2, screen: claudeScreen("") };
    await w.tick();
    screenAfterReads = null;
    await ticks(w);
    w.stop();
    expect(enters()).toEqual([]);
  });
});
