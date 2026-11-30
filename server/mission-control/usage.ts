import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { MissionControlSnapshot } from "../../shared/mission-control.ts";
import { claudeTranscriptFile, defaultClaudeConfigDir } from "../claude-store.ts";
import { defaultCodexHome, reportedRollout } from "../codex.ts";
import { TRANSCRIPT_WINDOW_BYTES, transcriptReader, transcriptVersion } from "../transcript-reader.ts";
import { authorizedTranscript } from "../transcript-store.ts";
import type { MissionTranscript, SourceTask } from "./source.ts";

const RETAIN_MS = 48 * 60 * 60 * 1_000;
const FILE_BYTES = 4 * 1024 * 1024;
const BATCH_BYTES = 24 * 1024 * 1024;
const READ_MS = 250;
const MINUTE = 60_000;
const sessionId = /^[0-9a-f-]{36}$/i;
const tokens = z.number().int().nonnegative().optional();
const at = z.string().transform(Date.parse).pipe(z.number().int().nonnegative());
const claudeEvent = z.object({
  type: z.literal("assistant"), timestamp: at, isApiErrorMessage: z.boolean().optional(),
  message: z.object({ id: z.string().min(1), usage: z.object({
    input_tokens: tokens, cache_read_input_tokens: tokens, cache_creation_input_tokens: tokens, output_tokens: tokens,
  }) }),
});
const codexCount = z.object({ total_tokens: tokens, input_tokens: tokens, output_tokens: tokens });
const codexEvent = z.object({
  type: z.literal("event_msg"), timestamp: at, payload: z.object({ type: z.literal("token_count"), info: z.object({
    total_token_usage: codexCount, last_token_usage: codexCount.optional(),
  }).nullable() }),
});
type Kind = "claude" | "codex";
type RequestUsage = { at: number; tokens: number };
type Scan = { rows: RequestUsage[]; replies: Map<string, RequestUsage>; total: number | null; partial: boolean };
type Counted = { scan: Scan; offset: number };
type Cached = { stamp: string; size: number; value: Counted };
type Proof = NonNullable<ReturnType<typeof authorizedTranscript>>;
type Resolved = { kind: Kind; file: Proof };

export function createMissionUsageReader({ codexHome = defaultCodexHome(), claudeHome = defaultClaudeConfigDir(homedir()) }: {
  codexHome?: string; claudeHome?: string;
} = {}) {
  const counts = new Map<string, Cached>();
  const resolved = new Map<string, Resolved>();
  return async ({ tasks, now }: { tasks: readonly SourceTask[]; now: number }) => {
    const cutoff = now - RETAIN_MS;
    const partial = new Set<string>();
    const searched = new Set<string>();
    const found = new Set<string>();
    const visited = new Set<string>();
    const usageByRepo = new Map<string, Map<number, number>>();
    let budget = BATCH_BYTES;

    for (const task of [...tasks].sort((a, b) => recency(b) - recency(a))) {
      if (recency(task) < cutoff || (!task.agent && task.transcripts.length === 0)) continue;
      if (task.transcripts.length === 0) partial.add(task.repo);
      for (const ref of task.transcripts) {
        const key = JSON.stringify(ref);
        searched.add(key);
        let entry = resolved.get(key);
        if (!entry) {
          entry = await resolveTranscript({ ref, codexHome, claudeHome }) ?? undefined;
          if (entry) resolved.set(key, entry);
        }
        if (!entry) { partial.add(task.repo); continue; }
        const { file, kind } = entry;
        const version = await stat(file.path).then(transcriptVersion, () => null);
        if (!version || version.id !== file.identity) {
          resolved.delete(key);
          partial.add(task.repo);
          continue;
        }
        if (found.has(file.identity)) continue;
        found.add(file.identity);
        if (version.mtimeMs < cutoff) continue;
        visited.add(file.identity);
        const stamp = `${version.size}:${version.mtimeMs}`;
        const saved = counts.get(file.identity);
        let counted = saved?.stamp === stamp ? saved.value : undefined;
        if (!counted) {
          const append = saved && version.size > saved.size && version.size - saved.value.offset <= FILE_BYTES;
          const prior = append ? saved.value : undefined;
          const from = prior?.offset ?? Math.max(0, version.size - FILE_BYTES);
          const length = version.size - from;
          if (length > budget) { partial.add(task.repo); continue; }
          budget -= length;
          counted = await readUsage({ kind, file, from, length, prior, cutoff }).catch(() => undefined);
          if (counted) counts.set(file.identity, { stamp, size: version.size, value: counted });
        }
        if (!counted || counted.scan.partial) partial.add(task.repo);
        if (!counted) continue;
        const bucket = usageByRepo.get(task.repo) ?? new Map<number, number>();
        usageByRepo.set(task.repo, bucket);
        const rows = kind === "claude" ? counted.scan.replies.values() : counted.scan.rows;
        for (const row of rows) {
          if (row.at < cutoff || row.at > now) continue;
          const time = Math.floor(row.at / MINUTE) * MINUTE;
          bucket.set(time, (bucket.get(time) ?? 0) + row.tokens);
        }
      }
    }

    for (const key of counts.keys()) if (!visited.has(key)) counts.delete(key);
    for (const key of resolved.keys()) if (!searched.has(key)) resolved.delete(key);
    const usage: MissionControlSnapshot["usage"] = [];
    for (const [repo, minutes] of usageByRepo) for (const [at, tokens] of minutes) usage.push({ repo, at, tokens });
    return { usage, partialRepos: [...partial].sort() };
  };
}

function scanRequests({ kind, text, tail, prior, cutoff }: { kind: Kind; text: string; tail: boolean; prior?: Scan | undefined; cutoff: number }): Scan {
  const rows = prior?.rows.filter(row => row.at >= cutoff) ?? [];
  const replies = new Map([...prior?.replies ?? []].filter(([, row]) => row.at >= cutoff));
  let previous = prior?.total ?? null;
  let partial = prior?.partial ?? tail;
  for (const line of text.split("\n")) {
    if (kind === "claude" && line.includes('"usage"')) {
      const event = claudeEvent.safeParse(parseEvent(line));
      if (!event.success || event.data.isApiErrorMessage) continue;
      const { id, usage } = event.data.message;
      const amount = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.output_tokens ?? 0);
      const earlier = replies.get(id);
      if (earlier) replies.set(id, { ...earlier, tokens: Math.max(earlier.tokens, amount) });
      else if (event.data.timestamp >= cutoff) replies.set(id, { at: event.data.timestamp, tokens: amount });
    }
    if (kind === "codex" && line.includes('"token_count"')) {
      const event = codexEvent.safeParse(parseEvent(line));
      if (!event.success || event.data.payload.info === null) continue;
      const { total_token_usage, last_token_usage } = event.data.payload.info;
      const total = codexTotal(total_token_usage);
      if (total === null) { partial = true; continue; }
      let amount: number;
      if (previous === null) {
        const last = last_token_usage && codexTotal(last_token_usage);
        amount = last ?? (tail ? 0 : total);
      } else amount = total >= previous ? total - previous : total;
      previous = total;
      if (amount > 0 && event.data.timestamp >= cutoff) rows.push({ at: event.data.timestamp, tokens: amount });
    }
  }
  return { rows, replies, total: previous, partial };
}

export function countMissionRequests({ kind, text, tail }: { kind: Kind; text: string; tail: boolean }) {
  const scan = scanRequests({ kind, text, tail, cutoff: 0 });
  return { rows: kind === "claude" ? [...scan.replies.values()] : scan.rows, partial: scan.partial };
}

function recency(task: SourceTask) {
  return Math.max(task.entered, task.activity ?? 0, task.merged ?? 0, task.reviewAt ?? 0);
}

async function resolveTranscript({ ref, codexHome, claudeHome }: { ref: MissionTranscript; codexHome: string; claudeHome: string }): Promise<Resolved | null> {
  const { kind } = ref;
  const claudeStore = join(claudeHome, "projects");
  if (kind !== "codex" && kind !== "claude") return null;
  const prove = (path: string) => kind === "claude"
    ? authorizedTranscript(path, claudeStore)
    : authorizedTranscript(path, join(codexHome, "sessions")) ?? authorizedTranscript(path, join(codexHome, "archived_sessions"));
  if (ref.file) {
    const file = prove(ref.file);
    if (file) return { kind, file };
  }
  if (!ref.session || !sessionId.test(ref.session)) return null;
  try {
    const path = kind === "claude" ? await claudeTranscriptFile(homedir(), ref.session, [ref.cwd], claudeHome)
      : reportedRollout({ session: { agent: "codex", kind: "id", source: "board", value: ref.session }, home: codexHome });
    const file = path && prove(path);
    return file ? { kind, file } : null;
  } catch { return null; }
}

async function readUsage({ kind, file, from, length, prior, cutoff }: Resolved & {
  from: number; length: number; prior?: Counted | undefined; cutoff: number;
}): Promise<Counted> {
  return transcriptReader.read(file.path, async transcript => {
    if (transcript.initial.id !== file.identity || transcript.initial.size < from + length) throw new Error("transcript version changed");
    const bytes = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length; offset += TRANSCRIPT_WINDOW_BYTES) {
      const size = Math.min(length - offset, TRANSCRIPT_WINDOW_BYTES);
      const chunk = await transcript.read(from + offset, size, bytes.subarray(offset, offset + size));
      if (chunk.length !== size) throw new Error("transcript ended during the read");
    }
    const tail = prior === undefined && from > 0;
    const start = tail ? bytes.indexOf(10) + 1 : 0;
    const end = bytes.lastIndexOf(10) + 1;
    const text = bytes.subarray(start, end).toString("utf8");
    return { scan: scanRequests({ kind, text, tail, prior: prior?.scan, cutoff }), offset: from + end };
  }, { budget: READ_MS });
}

function codexTotal(count: z.infer<typeof codexCount>): number | null {
  if (count.total_tokens !== undefined) return count.total_tokens;
  if (count.input_tokens === undefined && count.output_tokens === undefined) return null;
  return (count.input_tokens ?? 0) + (count.output_tokens ?? 0);
}

function parseEvent(line: string): unknown {
  try { return JSON.parse(line); } catch { return null; } // no-smell: Each consumer validates the provider event.
}
