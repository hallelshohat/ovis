import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { missionSnapshotSchema } from "../../shared/mission-control.ts";
import { createMissionControlFeed } from "./feed.ts";
import { expect, mock, test } from "bun:test";
import { createMissionSource, readMissionControlTask } from "./source.ts";
import { updateMissionHistory } from "./history.ts";

const base = { id: "test/1", repo: "test", n: 1, title: "Ship", stage: "working", at: 1_000, created: 500 };

test("projects only public board fields and tolerates newer stages", () => {
  const task = readMissionControlTask({ ...base, stage: "next-version", plan: { text: "private" }, events: ["private"], msg: "Line one\nLine two", pr: "javascript:alert(1)" });
  expect(task?.lane).toBe("building");
  expect(task?.reason).toBe("Line one");
  expect(task?.pr).toBeNull();
  expect(JSON.stringify(task)).not.toContain("private");
  expect(readMissionControlTask({ ...base, id: "../../other" })).toBeNull();
});

test("keeps stage transitions and counts only comparable usage deltas", () => {
  const first = readMissionControlTask({ ...base, usage: { in: 50, out: 10 }, last: { term: "term1" } })!;
  const waiting = readMissionControlTask({ ...base, stage: "asks", kind: "question", at: 2_000, usage: { in: 65, out: 15 }, last: { term: "term1" } })!;
  const after = readMissionControlTask({ ...base, at: 3_000, usage: { in: 250, out: 100 }, last: { term: "term2" } })!;
  const start = updateMissionHistory({ previous: null, tasks: [first], now: 1_500 });
  const next = updateMissionHistory({ previous: start, tasks: [waiting], now: 2_100 });
  const final = updateMissionHistory({ previous: next, tasks: [after], now: 3_100 });
  expect(final.events.filter(event => event.wait).map(event => event.at)).toEqual([2_000]);
  expect(final.usage.map(event => event.tokens)).toEqual([20]);
  expect(final.coverageFrom).toBe(1_500);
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
  writeFileSync(join(firstDir, "task.json"), JSON.stringify({ ...base, at: now, created: now }));
  const read = createMissionSource({ dataDir, configDir });
  const source = mock(read);
  const historyPath = join(dir, "history.json");
  const feed = createMissionControlFeed({ dataDir, configDir, historyPath, source });
  const url = "http://localhost/api/board/mission-control";
  const first = feed.respond(new Request(url)).body!.getReader();
  const second = feed.respond(new Request(url)).body!.getReader();
  try {
    const opened = await readSnapshot(first);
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
  const line = await reader.read();
  const text = new TextDecoder().decode(line.value);
  return missionSnapshotSchema.parse(JSON.parse(text.slice("data: ".length)));
}
