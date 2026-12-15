import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetClaudeSessions } from "../agents/claude/claude-store.ts";
import { foregroundChoice, forgetAbsentClaudePanes } from "../agents/claude/claude-selection.ts";
import { claudeQueue } from "../core/claude-queue.fake.ts";
import * as herdr from "../herdr/client.ts";
import { processStartedAt } from "../platform/process-start.ts";

const pane = "claude-sandboxed";
const original = crypto.randomUUID();
const next = crypto.randomUUID();

/** Claude in a sandbox that denies `ps` writes its PID record without procStart (OVS-114). */
describe.skipIf(process.platform === "win32")("a queued message to a sandboxed Claude", () => {
  let root: string;
  let front: ReturnType<typeof Bun.spawn>;
  let startedAt: number;
  let configDir: string | undefined;
  function select(sessionId: string, extra: Record<string, unknown> = {}) {
    writeFileSync(join(root, "sessions", `${front.pid}.json`),
      JSON.stringify({ pid: front.pid, kind: "interactive", sessionId, startedAt, status: "idle", ...extra }));
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "sandboxed-"));
    mkdirSync(join(root, "sessions"));
    configDir = process.env["CLAUDE_CONFIG_DIR"];
    process.env["CLAUDE_CONFIG_DIR"] = root;
    front = Bun.spawn(["bash", "-c", "echo; read -r line"], {
      env: { PATH: process.env["PATH"] ?? "", CLAUDE_CONFIG_DIR: root }, stdin: "pipe", stdout: "pipe", stderr: "ignore",
    });
    await (front.stdout as ReadableStream<Uint8Array>).getReader().read();
    startedAt = Date.now();
    spyOn(herdr, "paneProcessInfo").mockResolvedValue({
      pane_id: pane, foreground_processes: [{ pid: front.pid, name: "claude", argv: ["claude"] }],
    });
    spyOn(herdr, "agentGet").mockResolvedValue({
      pane_id: pane, terminal_id: "term", workspace_id: "work", tab_id: "tab", focused: true, revision: 1,
      agent_status: "idle", agent: "claude", agent_session: { agent: "claude", kind: "id", source: "herdr:claude", value: original },
    });
    select(original);
  });

  afterEach(async () => {
    forgetAbsentClaudePanes([]);
    mock.restore();
    forgetClaudeSessions();
    if (configDir === undefined) delete process.env["CLAUDE_CONFIG_DIR"];
    else process.env["CLAUDE_CONFIG_DIR"] = configDir;
    front.kill();
    await front.exited;
    rmSync(root, { recursive: true, force: true });
  });

  it("sends a queued message to a sandboxed Claude whose PID record has no procStart", async () => {
    expect((await foregroundChoice(pane))?.value).toBe(original);
    const queue = claudeQueue(pane, Promise.resolve());
    await queue.submit();
    expect(await queue.drain()).toEqual(["paste", "Enter"]);
    expect(queue.list()).toEqual([]);
  });

  it("sends it while that Claude rewrites its record for the same session", async () => {
    await foregroundChoice(pane);
    const queue = claudeQueue(pane, Promise.resolve());
    await queue.submit();
    let n = 0;
    spyOn(herdr, "paneRead").mockImplementation(async () => {
      select(original, { status: n % 2 ? "idle" : "busy", updatedAt: ++n });
      return { text: "", pane_id: pane, tab_id: "t", workspace_id: "w", revision: 0, truncated: false, source: "visible", format: "text" };
    });
    expect(await queue.drain()).toEqual(["paste", "Enter"]);
    expect(queue.list()).toEqual([]);
  });

  it("holds it when that Claude switches to another session", async () => {
    await foregroundChoice(pane);
    const queue = claudeQueue(pane, Promise.resolve());
    await queue.submit();
    select(next);
    const log = spyOn(console, "info");
    expect(await queue.drain()).toEqual([]);
    expect(queue.list()).toMatchObject([{ state: "held", error: { code: "pending_target_changed" } }]);
    const line = log.mock.calls.map(([text]) => JSON.parse(String(text)) as Record<string, unknown>)
      .find(entry => entry["event"] === "pending.target_changed");
    expect(line?.["changes"]).toContain("claudeSession");
    expect(line?.["site"]).toMatch(/^apps\/host\/core\/pending\.ts:\d+$/);
  });

  it("holds it when the record belongs to an earlier process of that PID", async () => {
    await foregroundChoice(pane);
    const queue = claudeQueue(pane, Promise.resolve());
    await queue.submit();
    select(original, { startedAt: processStartedAt(front.pid)! - 60_000 });
    expect(await queue.drain()).toEqual([]);
    expect(queue.list()).toMatchObject([{ state: "held", error: { code: "pending_target_changed" } }]);
  });
});
