import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeProcessRecord } from "./claude-sessions.ts";
import { processStartedAt } from "../../platform/process-start.ts";

/** The write guard a confirmed Claude read hands to the paste (claudeWriteTarget), through the win32 branch on every OS. */
describe("claudeProcessRecord write guard", () => {
  const pid = process.pid;
  const started = 1_700_000_000_000;
  const procStart = String((BigInt(started) + 11_644_473_600_000n) * 10_000n);
  const S = "00000000-0000-4000-8000-000000000001";
  const T = "00000000-0000-4000-8000-000000000002";
  const table = async () => [{ pid, parent: 1, path: null, commandLine: null, started }];
  let dir: string;
  let path: string;
  let unchanged: () => boolean;

  function writeRecord(extra: Record<string, unknown> = {}): void {
    writeFileSync(path, JSON.stringify({ pid, kind: "interactive", sessionId: S, procStart, status: "busy", updatedAt: 1, ...extra }));
  }
  const read = () => claudeProcessRecord(dir, pid, dir, "win32", table, "none", "interactive", check => { unchanged = check; });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-guard-"));
    mkdirSync(join(dir, "sessions"));
    path = join(dir, "sessions", `${pid}.json`);
    writeRecord();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("passes the write guard when Claude rewrites the record for the same session", async () => {
    expect((await read())?.sessionId).toBe(S);
    writeRecord({ status: "idle", updatedAt: 2, statusUpdatedAt: 2 });
    expect(unchanged()).toBe(true);
  });

  it.each([
    ["another session", () => writeRecord({ sessionId: T })],
    ["a torn write", () => writeFileSync(path, "{")],
    ["no record", () => rmSync(path)],
  ])("fails the write guard after %s", async (_, change) => {
    expect((await read())?.sessionId).toBe(S);
    change();
    expect(unchanged()).toBe(false);
  });

  it("passes the untouched record", async () => {
    await read();
    expect(unchanged()).toBe(true);
  });
});

/** Claude in a sandbox that denies `ps` writes its record without procStart: its startedAt proves the process. */
describe.skipIf(process.platform === "win32")("a PID record without procStart (Claude in a sandbox that denies ps)", () => {
  const pid = process.pid;
  const S = "00000000-0000-4000-8000-000000000001";
  const T = "00000000-0000-4000-8000-000000000002";
  let dir: string;
  let path: string;
  let start: number;
  let unchanged: () => boolean;

  function writeRecord(extra: Record<string, unknown> = {}): void {
    writeFileSync(path, JSON.stringify({ pid, kind: "interactive", sessionId: S, startedAt: start + 300, status: "busy", ...extra }));
  }
  const read = () => claudeProcessRecord(dir, pid, dir, process.platform, async () => [], "none", "interactive", check => { unchanged = check; });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "claude-guard-"));
    mkdirSync(join(dir, "sessions"));
    path = join(dir, "sessions", `${pid}.json`);
    start = processStartedAt(pid)!;
    writeRecord();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("names the session of the live process", async () => {
    expect((await read())?.sessionId).toBe(S);
  });

  it.each([
    ["a reused PID (written before this process started)", { startedAt: -60_000 }],
    ["no start at all", { startedAt: undefined }],
  ])("rejects %s", async (_, patch) => {
    writeRecord(patch.startedAt === undefined ? patch : { startedAt: start + patch.startedAt });
    expect(await read()).toBeNull();
  });

  it("passes the write guard when Claude rewrites the record for the same session", async () => {
    expect((await read())?.sessionId).toBe(S);
    writeRecord({ status: "idle", updatedAt: 2 });
    expect(unchanged()).toBe(true);
  });

  it("fails the write guard after another session", async () => {
    expect((await read())?.sessionId).toBe(S);
    writeRecord({ sessionId: T });
    expect(unchanged()).toBe(false);
  });
});
