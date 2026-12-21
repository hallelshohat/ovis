import { z } from "zod";
import { match } from "ts-pattern";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isBoardRepoName, isBoardTaskId } from "../../../packages/protocol/board-tasks.ts";
import type { MissionControlTask } from "../../../packages/protocol/mission-control.ts";

const boardNumber = z.number().int().nonnegative().nullish().catch(null);
const boardText = z.string().nullish().catch(null);
const boardFlag = z.boolean().nullish().catch(null);
const transcriptRef = z.object({ kind: z.string(), file: boardText, session: boardText, cwd: boardText });
export type MissionTranscript = z.infer<typeof transcriptRef>;
const rawTask = z.object({
  id: z.string(), repo: z.string().refine(isBoardRepoName), n: z.union([z.number().int(), z.string()]), title: z.string(), stage: z.string(),
  description: boardText, kind: boardText, msg: boardText, agent: boardText, model: boardText, worktree: boardText, reviewedHead: boardText, pr: boardText,
  root: boardText, transcript: boardText, session: boardText, reviewSession: boardText,
  spent: z.object({ owed: z.array(transcriptRef).default([]), files: z.record(z.string(), z.unknown()).default({}) }).nullish().catch(null),
  prState: boardText, checkShort: boardText, checkFails: boardNumber, reviewRounds: boardNumber, retried: boardNumber,
  created: boardNumber, at: boardNumber, workedAt: boardNumber, workAt: boardNumber, reviewAt: boardNumber,
  mergedAt: boardNumber, archivedAt: boardNumber, progress: boardNumber, eta: boardNumber, autoMerge: boardFlag,
  link: z.object({ pane: boardText, terminal: boardText, workspace: boardText, space: boardText, reviewer: z.object({ kind: boardText }).nullish().catch(null) }).nullish().catch(null),
  last: z.object({ at: boardNumber, term: boardText }).nullish().catch(null),
  plan: z.object({ asked: boardNumber, approvedAt: boardNumber, built: boardNumber }).nullish().catch(null),
  review: z.object({ pass: boardFlag }).nullish().catch(null),
  failure: z.object({ title: boardText }).nullish().catch(null),
  watch: z.object({ progress: boardNumber, eta: boardNumber }).nullish().catch(null),
  attemptOf: boardText,
});
const keysSchema = z.object({ had: z.record(z.string(), z.string()).default({}), standIn: z.record(z.string(), z.string()).default({}) });
const settingsSchema = z.object({ board: z.object({ agents: z.number().int().positive().optional() }).optional() });
const SLOT_STAGES = new Set(["starting", "setup", "working", "checking", "pushing", "reviewing", "merging"]);
const MAX_TASK_BYTES = 2 * 1024 * 1024;
const SCAN_BATCH = 16;

export type SourceTask = MissionControlTask & { transcripts: MissionTranscript[]; occupiesSlot: boolean; attempt: boolean; pane: string | null; description: string | null };

export function missionBoardDirectories(env = process.env) {
  const home = env["HERDR_PROJECTS_HOME"] || join(homedir(), ".herdr-projects");
  return {
    dataDir: env["HERDR_PROJECTS_DATA_DIR"] || join(home, "data"),
    configDir: env["HERDR_PROJECTS_CONFIG_DIR"] || join(home, "settings"),
  };
}

export function readMissionControlTask(raw: unknown): SourceTask | null {
  const parsed = rawTask.safeParse(raw);
  if (!parsed.success) return null;
  const task = parsed.data;
  if (task.id !== `${task.repo}/${task.n}` || (!isBoardTaskId(task.id) && !(task.attemptOf && /^\d+[a-e]$/.test(String(task.n))))) return null;
  const terminal = task.link?.terminal || null;
  const need = needOf(task);
  const planOpen = Boolean(task.plan?.asked && !task.plan.approvedAt && !task.plan.built);
  return {
    id: task.id, repo: task.repo, key: task.id, title: singleLine(task.title), stage: task.stage, kind: task.kind ?? "",
    lane: laneOf({ stage: task.stage, planOpen }), need, reason: singleLine((need === "failed" && task.failure?.title) || task.msg || ""),
    agent: task.agent || null, model: task.model || null, terminal, workspace: task.link?.workspace || task.link?.space || null,
    worktree: task.worktree || null, pr: pullUrl(task.pr), reviewedHead: task.reviewedHead || null,
    check: task.prState || task.checkShort || null, archived: Boolean(task.archivedAt), created: task.created ?? 0,
    entered: task.at || task.created || 0, activity: Math.max(task.workedAt ?? 0, task.last?.at ?? 0) || null,
    began: task.workAt || null, planAt: task.plan?.asked || null,
    reviewAt: task.reviewAt || null, merged: task.mergedAt || null,
    progress: percent(task.progress ?? task.watch?.progress), eta: task.eta ?? task.watch?.eta ?? null,
    rounds: task.reviewRounds ?? 0, retries: task.retried ?? 0, reviewFailed: task.review?.pass === false,
    transcripts: taskTranscripts(task), occupiesSlot: !task.archivedAt && !task.autoMerge && SLOT_STAGES.has(task.stage),
    description: task.description || null, attempt: Boolean(task.attemptOf), pane: task.link?.pane || null,
  };
}

export function createMissionSource({ dataDir, configDir }: { dataDir: string; configDir: string }) {
  const cache = new Map<string, { stamp: string; task: SourceTask | null }>();
  async function readTask(path: string) {
    const info = await stat(path, { bigint: true }).catch(() => null);
    if (!info?.isFile() || info.size > MAX_TASK_BYTES) { cache.delete(path); return null; }
    const stamp = `${info.ino}:${info.mtimeNs}:${info.size}`;
    const last = cache.get(path);
    if (last?.stamp === stamp) return last.task;
    const task = readMissionControlTask(await readJson(path));
    cache.set(path, { stamp, task });
    return task;
  }
  return async () => {
    const root = join(dataDir, "tasks");
    const repos = (await directories(root)).filter(isBoardRepoName);
    const paths: string[] = [];
    for (const repo of repos.sort()) {
      for (const number of (await directories(join(root, repo))).filter(name => /^\d+[a-e]?$/.test(name)).sort()) {
        paths.push(join(root, repo, number, "task.json"));
      }
    }
    const present = new Set(paths);
    for (const path of cache.keys()) if (!present.has(path)) cache.delete(path);
    const tasks: SourceTask[] = [];
    for (let offset = 0; offset < paths.length; offset += SCAN_BATCH) {
      const batch = await Promise.all(paths.slice(offset, offset + SCAN_BATCH).map(readTask));
      for (const task of batch) if (task) tasks.push(task);
    }
    const [keys, settings] = await Promise.all([readJson(join(dataDir, "repo-keys.json")), readJson(join(configDir, "config.json"))]);
    const parsedKeys = keysSchema.safeParse(keys);
    const parsedSettings = settingsSchema.safeParse(settings ?? {});
    const names = new Map<string, string>();
    if (parsedKeys.success) {
      for (const [key, repo] of Object.entries(parsedKeys.data.had)) names.set(repo, key);
      for (const [repo, key] of Object.entries(parsedKeys.data.standIn)) if (!names.has(repo)) names.set(repo, key);
    }
    return { slotsTotal: parsedSettings.success ? parsedSettings.data.board?.agents ?? 4 : null,
      tasks: tasks.map(task => ({ ...task, key: names.has(task.repo) ? `${names.get(task.repo)}-${task.id.slice(task.repo.length + 1)}` : task.key })) };
  };
}

function taskTranscripts(task: z.infer<typeof rawTask>): MissionTranscript[] {
  const refs = [...(task.spent?.owed ?? [])];
  const cwd = task.worktree || task.root;
  if (task.agent && (task.transcript || task.session)) refs.push({ kind: task.agent, file: task.transcript, session: task.session, cwd });
  const reviewer = task.link?.reviewer?.kind;
  if (reviewer && task.reviewSession) refs.push({ kind: reviewer, session: task.reviewSession, cwd });
  for (const file of Object.keys(task.spent?.files ?? {})) {
    const known = refs.find(ref => ref.file === file);
    if (known) continue;
    const kind = file.split(/[\\/]/).at(-1)?.startsWith("rollout-") ? "codex" : "claude";
    refs.push({ kind, file, cwd });
  }
  return refs;
}

function laneOf({ stage, planOpen }: { stage: string; planOpen: boolean }): MissionControlTask["lane"] {
  return match(stage)
    .with("todo", "queued", "after", () => "todo" as const)
    .with("plan", () => "plan" as const)
    .with("stopped", () => "building" as const)
    .with("checking", "reviewing", "reviewneeds", "pick", () => planOpen ? "plan" as const : "review" as const)
    .with("approval", "pushing", "merging", () => "merging" as const)
    .with("done", () => "done" as const)
    // The board ships independently; a newer in-flight stage still has a card.
    .otherwise(() => planOpen ? "plan" as const : "building" as const); // no-smell: Open board stage.
}

function needOf(task: z.infer<typeof rawTask>): MissionControlTask["need"] {
  return match(task.stage)
    .with("plan", () => "plan" as const)
    .with("approval", () => "merge" as const)
    .with("pick", () => "pick" as const)
    .with("asks", "reviewneeds", () => match(task.kind)
      .with("permission", "auth", kind => kind)
      // Board versions can omit the kind for a reviewer hold.
      .otherwise(() => "question" as const)) // no-smell: Open board reason.
    .with("failed", "nosummary", "tried", () => "failed" as const)
    // Stages from another board version do not imply an approval.
    .otherwise(() => null); // no-smell: Open board stage.
}

const singleLine = (text: string) => text.trim().split(/[\r\n]/, 1)[0]
  ?.replace(/\[([^\]]+)\]\(https?:\/\/[^)]*\)/g, "$1").trim().slice(0, 240) ?? "";
const percent = (value: number | null | undefined) => value != null && value <= 100 ? value : null;

function pullUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password && /\/pull\/\d+\/?$/.test(url.pathname) ? url.href : null;
}

async function directories(path: string): Promise<string[]> {
  const entries = await readdir(path, { withFileTypes: true }).catch(() => []);
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name);
}

async function readJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")); // no-smell: The caller parses the file with its schema.
  } catch { return null; }
}
