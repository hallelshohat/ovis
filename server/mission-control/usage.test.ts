import { expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countMissionRequests, createMissionUsageReader } from "./usage.ts";
import { TRANSCRIPT_WINDOW_BYTES } from "../transcript-reader.ts";
import { readMissionControlTask } from "./source.ts";

const midnight = new Date(2026, 5, 4).getTime();
const today = midnight + 60_000;
const claude = ({ id, at, cached }: { id: string; at: number; cached: number }) => ({
  type: "assistant", timestamp: new Date(at).toISOString(), message: {
    id, usage: { input_tokens: 3, cache_read_input_tokens: cached, cache_creation_input_tokens: 5, output_tokens: 2 },
  },
});
const codex = ({ at, total, last }: { at: number; total: number; last: number }) => ({
  type: "event_msg", timestamp: new Date(at).toISOString(), payload: {
    type: "token_count", info: { total_token_usage: { total_tokens: total }, last_token_usage: { total_tokens: last } },
  },
});
const lines = (rows: object[]) => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

test("counts each Claude request once, including each request that reads the same cached context", () => {
  const before = claude({ id: "first", at: midnight - 1, cached: 400 });
  const a = claude({ id: "today-a", at: midnight, cached: 400 });
  const b = claude({ id: "today-b", at: today, cached: 400 });
  expect(countMissionRequests({ kind: "claude", text: lines([before, a, b, a]), tail: false }).rows)
    .toEqual([{ at: midnight - 1, tokens: 410 }, { at: midnight, tokens: 410 }, { at: today, tokens: 410 }]);
});

test("uses Codex lifetime increments through compaction and counts a real reset once", () => {
  const first = codex({ at: midnight - 1, total: 1000, last: 1000 });
  const afterCompaction = codex({ at: midnight, total: 1250, last: 250 });
  const reset = codex({ at: today, total: 60, last: 60 });
  expect(countMissionRequests({ kind: "codex", text: lines([first, afterCompaction, afterCompaction, reset]), tail: false }).rows)
    .toEqual([{ at: midnight - 1, tokens: 1000 }, { at: midnight, tokens: 250 }, { at: today, tokens: 60 }]);
  expect(countMissionRequests({ kind: "codex", text: lines([afterCompaction]), tail: true })).toMatchObject({
    rows: [{ at: midnight, tokens: 250 }], partial: true,
  });
});

test("deduplicates board references and flags missing coverage without exposing the transcript", async () => {
  const home = mkdtempSync(join(tmpdir(), "mission-token-store-"));
  try {
    const projects = join(home, "projects");
    mkdirSync(projects);
    const file = join(projects, "fixture.jsonl");
    const filler = { type: "user", text: "x".repeat(TRANSCRIPT_WINDOW_BYTES) };
    writeFileSync(file, lines([filler, claude({ id: "old", at: midnight - 1, cached: 400 }), claude({ id: "today", at: today, cached: 900 })]));
    const task = { id: "ovis/1", repo: "ovis", n: 1, title: "Fixture", agent: "claude", stage: "working", at: today };
    const source = readMissionControlTask({ ...task, transcript: file, spent: { owed: [{ kind: "claude", file }] }, usage: { context: 999_999 } })!;
    const repeated = readMissionControlTask({ ...task, id: "ovis/2", n: 2, transcript: file })!;
    const missing = readMissionControlTask({ ...task, id: "other/1", repo: "other", transcript: join(projects, "missing.jsonl") })!;
    const read = createMissionUsageReader({ claudeHome: home });
    const now = today + 60_000;
    const inputs = { tasks: [source, repeated, missing], now };
    const expected = {
      usage: [{ repo: "ovis", at: midnight - 60_000, tokens: 410 }, { repo: "ovis", at: today, tokens: 910 }],
      partialRepos: ["other"],
    };
    expect(await read(inputs)).toEqual(expected);
    expect(await read(inputs)).toEqual(expected);
    const next = claude({ id: "extra", at: now, cached: 900 });
    appendFileSync(file, lines([claude({ id: "today", at: today, cached: 900 })]) + JSON.stringify(next));
    expect(await read(inputs)).toEqual(expected);
    appendFileSync(file, "\n");
    expect((await read(inputs)).usage).toEqual([...expected.usage, { repo: "ovis", at: now, tokens: 910 }]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
