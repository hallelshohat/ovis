import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missionSnapshotSchema } from "../../../packages/protocol/mission-control.ts";
import { createMissionControlFeed } from "./feed.ts";
import { expect, mock, test } from "bun:test";
import { createMissionSource, readMissionControlTask } from "./source.ts";
import { missionHistorySchema, updateMissionHistory } from "./history.ts";

const base = { id: "test/1", repo: "test", n: 1, title: "Ship", stage: "working", at: 1_000, created: 500 };

test("projects only public board fields and tolerates newer stages", () => {
  const task = readMissionControlTask({ ...base, stage: "next-version", description: "private", plan: { text: "private" }, events: ["private"], msg: "Line one\nLine two", pr: "javascript:alert(1)" });
  expect(task?.lane).toBe("building");
  expect(task?.reason).toBe("Line one");
  expect(task?.pr).toBeNull();
  expect(task?.description).toBe("private");
  expect(task).not.toHaveProperty("events");
  expect(task).not.toHaveProperty("plan");
  expect(readMissionControlTask({ ...base, id: "../../other" })).toBeNull();
});

test("keeps stage transitions from the old history and drops old context growth", () => {
  const old = missionHistorySchema.parse({
    version: 1, coverageFrom: 1_500, events: [{ id: base.id, at: base.at, lane: "building", wait: false }],
    usage: [{ repo: "test", at: 1_000, tokens: 850 }], counters: { "test/1": { value: 850, epoch: "term" } },
  });
  const waiting = readMissionControlTask({ ...base, stage: "asks", kind: "question", at: 2_000 })!;
  const final = updateMissionHistory({ previous: old, tasks: [waiting], now: 2_100 });
  expect(final.events.map(event => [event.at, event.wait])).toEqual([[1_000, false], [2_000, true]]);
  expect(final).not.toHaveProperty("usage");
  expect(final).not.toHaveProperty("counters");
  expect(final.coverageFrom).toBe(1_500);
  expect(readMissionControlTask({ ...base, stage: "stopped" })?.lane).toBe("building");
});

test("shares one scan across viewers and observes atomic replacements and new repos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mission-board-"));
  const dataDir = join(dir, "data");
  const configDir = join(dir, "settings");
  const tasksDir = join(dataDir, "tasks");
  const firstDir = join(tasksDir, "test", "1");
  mkdirSync(firstDir, { recursive: true });
  mkdirSync(configDir);
  const now = Date.now();
  writeFileSync(join(firstDir, "task.json"), JSON.stringify({ ...base, description: "private", at: now, created: now }));
  const read = createMissionSource({ dataDir, configDir });
  const source = mock(read);
  const historyPath = join(dir, "history.json");
  const feed = createMissionControlFeed({ dataDir, configDir, historyPath, source });
  const url = "http://localhost/api/board/mission-control";
  const first = feed.respond(new Request(url)).body!.getReader();
  const second = feed.respond(new Request(url)).body!.getReader();
  try {
    const message = await readMessage(first);
    expect(JSON.stringify(message)).not.toContain("private");
    const opened = missionSnapshotSchema.parse(message);
    expect(opened.tasks[0]?.lane).toBe("building");
    expect(await readSnapshot(second)).toEqual(opened);
    expect(source).toHaveBeenCalledTimes(1);
    const add = join(tasksDir, "new", "2");
    mkdirSync(add, { recursive: true });
    writeFileSync(join(add, "task.json"), JSON.stringify({ ...base, repo: "new", id: "new/2", n: 2, stage: "todo", at: now, created: now }));
    for (const stage of ["working", "reviewing", "approval"]) {
      writeFileSync(join(firstDir, "task.tmp"), JSON.stringify({ ...base, stage, at: now + 1, created: now }));
      renameSync(join(firstDir, "task.tmp"), join(firstDir, "task.json"));
    }
    const update = await readSnapshot(first);
    expect(update.tasks.map(task => task.id).sort()).toEqual(["new/2", "test/1"]);
    expect(update.tasks.find(task => task.id === "test/1")?.need).toBe("merge");
    expect(source).toHaveBeenCalledTimes(2);
    writeFileSync(join(firstDir, "task.json"), "{");
    rmSync(add, { recursive: true });
    expect((await readSnapshot(first)).tasks).toEqual([]);
    expect(source).toHaveBeenCalledTimes(3);
    expect((await readSnapshot(second)).tasks.find(task => task.id === "test/1")?.stage).toBe("approval");
    expect((await readSnapshot(second)).tasks).toEqual([]);
    expect(JSON.parse(readFileSync(historyPath, "utf8")).events.some((event: { wait: boolean }) => event.wait)).toBe(true);
    const restarted = createMissionControlFeed({ dataDir, configDir, historyPath });
    try { expect((await readSnapshot(restarted.respond(new Request(url)).body!.getReader())).coverageFrom).toBe(opened.coverageFrom); }
    finally { restarted.close(); }
  } finally {
    feed.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 4_000);

async function readSnapshot(reader: ReadableStreamDefaultReader<Uint8Array>) {
  return missionSnapshotSchema.parse(await readMessage(reader));
}

test("starts after a late install and recovers from an oversized snapshot", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mission-board-late-"));
  const dataDir = join(dir, "data");
  const configDir = join(dir, "settings");
  const folder = join(dataDir, "tasks", "test", "1");
  const request = new Request("http://localhost/api/board/mission-control");
  const source = mock(createMissionSource({ dataDir, configDir }));
  const feed = createMissionControlFeed({ dataDir, configDir, historyPath: join(dir, "history.json"), source, maxSnapshotBytes: 500 });
  try {
    expect(feed.respond(request).status).toBe(404);
    expect(source).not.toHaveBeenCalled();
    mkdirSync(folder, { recursive: true });
    mkdirSync(configDir);
    const path = join(folder, "task.json");
    writeFileSync(path, JSON.stringify({ ...base, at: Date.now(), title: "x".repeat(240) }));
    const first = feed.respond(request).body!.getReader();
    const second = feed.respond(request).body!.getReader();
    expect(await readMessage(first)).toEqual({ unavailable: "snapshot-too-large" });
    expect(await readMessage(second)).toEqual({ unavailable: "snapshot-too-large" });
    expect(source).toHaveBeenCalledTimes(1);
    rmSync(path);
    expect((await readSnapshot(first)).tasks).toEqual([]);
    expect(source).toHaveBeenCalledTimes(2);
  } finally {
    feed.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 4_000);

async function readMessage(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<unknown> {
  const line = await reader.read();
  return JSON.parse(new TextDecoder().decode(line.value).slice("data: ".length)); // no-smell: The assertion validates the message.
}

test("finishes cold usage scans above the batch budget without a board change", async () => {
  const root = mkdtempSync(join(tmpdir(), "mission-feed-usage-"));
  const dataDir = join(root, "data");
  const configDir = join(root, "settings");
  const sessions = join(root, "sessions");
  const now = Date.now();
  const filler = " ".repeat(4 * 1024 * 1024 - 1) + "\n";
  mkdirSync(sessions);
  mkdirSync(configDir);
  for (let n = 1; n <= 7; n++) {
    const folder = join(dataDir, "tasks", "test", String(n));
    const transcript = join(sessions, `rollout-${n}.jsonl`);
    mkdirSync(folder, { recursive: true });
    const row = (total: number) => JSON.stringify({
      timestamp: new Date(now).toISOString(), type: "event_msg",
      payload: { type: "token_count", info: { total_token_usage: { total_tokens: total } } },
    }) + "\n";
    writeFileSync(transcript, row(100) + filler + row(200));
    writeFileSync(join(folder, "task.json"), JSON.stringify({ ...base, id: `test/${n}`, n, at: now, agent: "codex", transcript }));
  }
  const source = mock(createMissionSource({ dataDir, configDir }));
  const feed = createMissionControlFeed({ dataDir, configDir, codexHome: root, historyPath: join(root, "history.json"), source });
  const stream = feed.respond(new Request("http://localhost/api/board/mission-control")).body!.getReader();
  try {
    let snapshot = await readSnapshot(stream);
    expect(snapshot.usagePartialRepos).toEqual(["test"]);
    expect(snapshot.usage[0]?.tokens).toBe(600);
    while (snapshot.usagePartialRepos?.length) snapshot = await readSnapshot(stream);
    expect(snapshot.usage[0]?.tokens).toBe(1_400);
    expect(source).toHaveBeenCalledTimes(3);
    await stream.cancel();
  } finally {
    feed.close();
    rmSync(root, { recursive: true, force: true });
  }
}, 4_000);
