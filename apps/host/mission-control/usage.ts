import { defaultClaudeConfigDir } from "../agents/claude/claude-sessions.ts";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { MissionControlSnapshot } from "../../../packages/protocol/mission-control.ts";
import { claudeTranscriptFile } from "../agents/claude/claude-store.ts";
import { defaultCodexHome } from "../agents/codex/codex.ts";
import { reportedRollout } from "../agents/codex/codex-thread-owners.ts";
import { TRANSCRIPT_WINDOW_BYTES, transcriptReader, transcriptVersion } from "../platform/transcript-reader.ts";
import { authorizedTranscript } from "../agents/common/transcript-store.ts";
import type { MissionTranscript, SourceTask } from "./source.ts";

const RETAIN_MS = 48 * 60 * 60 * 1_000;
const FILE_BYTES = 4 * 1024 * 1024;
const BATCH_BYTES = 24 * 1024 * 1024;
const READ_MS = 250;
const RETRY_MS = 1_000;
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
type Counted = { scan: Scan; offset: number; carry: Buffer; skipping: boolean };
type Cached = { stamp: string; size: number; value: Counted };
type Proof = NonNullable<ReturnType<typeof authorizedTranscript>>;
type Resolved = { kind: Kind; file: Proof };

export function createMissionUsageReader({ codexHome = defaultCodexHome(), claudeHome = defaultClaudeConfigDir(homedir()) }: {
  codexHome?: string | undefined; claudeHome?: string;
} = {}) {
  const counts = new Map<string, Cached>();
  const resolved = new Map<string, Resolved>();
  const failed = new Map<string, { stamp: string; until: number }>();
  return async ({ tasks, now, signal }: { tasks: readonly SourceTask[]; now: number; signal?: AbortSignal }) => {
    const cutoff = now - RETAIN_MS;
    const partial = new Set<string>();
    const searched = new Set<string>();
    const found = new Set<string>();
    const visited = new Set<string>();
    const usageByRepo = new Map<string, Map<number, number>>();
    let budget = BATCH_BYTES;
    let hasMore = false;

    for (const task of [...tasks].sort((a, b) => recency(b) - recency(a))) {
      if (recency(task) < cutoff || (!task.agent && task.transcripts.length === 0)) continue;
      if (task.transcripts.length === 0) partial.add(task.repo);
      for (const ref of task.transcripts) {
        signal?.throwIfAborted();
        const key = JSON.stringify(ref);
        searched.add(key);
        let entry = resolved.get(key);
        let version = entry ? await stat(entry.file.path).then(transcriptVersion, () => null) : null;
        if (entry && version?.id !== entry.file.identity) {
          resolved.delete(key);
          entry = undefined;
        }
        if (!entry) {
          entry = await resolveTranscript({ ref, codexHome, claudeHome }) ?? undefined;
          if (entry) {
            version = await stat(entry.file.path).then(transcriptVersion, () => null);
            if (version?.id === entry.file.identity) resolved.set(key, entry);
          }
        }
        if (!entry || !version || version.id !== entry.file.identity) { partial.add(task.repo); continue; }
        const { file, kind } = entry;
        if (found.has(file.identity)) continue;
        found.add(file.identity);
        if (version.mtimeMs < cutoff) continue;
        visited.add(file.identity);
        const stamp = `${version.size}:${version.mtimeMs}`;
        const saved = counts.get(file.identity);
        const prior = saved && (saved.stamp === stamp || version.size > saved.size) ? saved.value : undefined;
        let counted = prior;
        const from = prior?.offset ?? 0;
        const failure = failed.get(file.identity);
        if (from < version.size && !(failure?.stamp === stamp && failure.until > now)) {
          const length = Math.min(version.size - from, FILE_BYTES, budget);
          if (length === 0) hasMore = true;
          else {
            budget -= length;
            const result = await readUsage({ kind, file, from, length, prior, cutoff, signal }).catch(() => undefined);
            signal?.throwIfAborted();
            if (result) {
              counted = result;
              counts.set(file.identity, { stamp, size: version.size, value: result });
              failed.delete(file.identity);
              if (result.offset < version.size) hasMore = true;
            } else failed.set(file.identity, { stamp, until: now + RETRY_MS });
          }
        }
        if ((!counted && version.size > 0) || (counted && (counted.scan.partial || counted.offset < version.size))) partial.add(task.repo);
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
    for (const key of failed.keys()) if (!visited.has(key)) failed.delete(key);
    for (const key of resolved.keys()) if (!searched.has(key)) resolved.delete(key);
    const usage: MissionControlSnapshot["usage"] = [];
    for (const [repo, minutes] of usageByRepo) for (const [at, tokens] of minutes) usage.push({ repo, at, tokens });
    return { usage, partialRepos: [...partial].sort(), hasMore };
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
      : reportedRollout({ agent: "codex", kind: "id", source: "board", value: ref.session }, codexHome);
    const file = path && prove(path);
    return file ? { kind, file } : null;
  } catch { return null; }
}

async function readUsage({ kind, file, from, length, prior, cutoff, signal }: Resolved & {
  from: number; length: number; prior?: Counted | undefined; cutoff: number; signal: AbortSignal | undefined;
}): Promise<Counted> {
  return transcriptReader.read(file.path, async transcript => {
    if (transcript.initial.id !== file.identity || transcript.initial.size < from + length) throw new Error("transcript version changed");
    const bytes = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length; offset += TRANSCRIPT_WINDOW_BYTES) {
      const size = Math.min(length - offset, TRANSCRIPT_WINDOW_BYTES);
      const chunk = await transcript.read(from + offset, size, bytes.subarray(offset, offset + size));
      if (chunk.length !== size) throw new Error("transcript ended during the read");
    }
    const boundary = prior?.skipping ? bytes.indexOf(10) : -1;
    const available = prior?.skipping ? bytes.subarray(boundary < 0 ? bytes.length : boundary + 1) : bytes;
    const joined = prior?.carry.length ? Buffer.concat([prior.carry, available]) : available;
    const end = joined.lastIndexOf(10) + 1;
    const remainder = joined.subarray(end);
    const oversized = remainder.length >= FILE_BYTES;
    const scan = scanRequests({ kind, text: joined.subarray(0, end).toString("utf8"), tail: false, prior: prior?.scan, cutoff });
    if (oversized && couldContainUsage({ kind, line: remainder })) scan.partial = true;
    return {
      scan, offset: from + length,
      carry: oversized ? Buffer.alloc(0) : Buffer.from(remainder),
      skipping: oversized || Boolean(prior?.skipping && boundary < 0),
    };
  }, { deadline: Date.now() + READ_MS, ...(signal ? { signal } : {}) });
}

function couldContainUsage({ kind, line }: { kind: Kind; line: Buffer }): boolean {
  const prefix = line.subarray(0, 2048).toString("utf8");
  const types = [...prefix.matchAll(/"type"\s*:\s*"([\w-]+)"/g)].map(match => match[1]);
  if (types.length === 0) return true;
  if (kind === "claude") return types.includes("assistant");
  return types.includes("event_msg") && (types.includes("token_count") || types.length === 1);
}

function codexTotal(count: z.infer<typeof codexCount>): number | null {
  if (count.total_tokens !== undefined) return count.total_tokens;
  if (count.input_tokens === undefined && count.output_tokens === undefined) return null;
  return (count.input_tokens ?? 0) + (count.output_tokens ?? 0);
}

function parseEvent(line: string): unknown {
  try { return JSON.parse(line); } catch { return null; } // no-smell: Each consumer validates the provider event.
}
