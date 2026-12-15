import { match } from "ts-pattern";
import type { ConversationPart } from "../../../../packages/protocol/protocol.ts";
import type { TextPart, ToolPart } from "../lib/workBlocks.ts";
import type { ChatRow } from "./store.ts";

type Row = { id: string; row: ChatRow; first: boolean; last: boolean };
export type Activity = Extract<ConversationPart, { kind: "text" | "thinking" | "tool" }>;
export type ActivityStep = { id: string; part: Activity };
export type ActivityRow = Row & {
  kind: "activity"; heading?: TextPart | undefined; steps: ActivityStep[]; live: boolean; current?: ActivityStep | undefined;
  latest: boolean; failed: boolean; connectBefore: boolean; connectAfter: boolean;
};
type MessageRow = Row & { kind: "message"; part?: ConversationPart | undefined; reply?: boolean | undefined; afterActivity?: boolean | undefined };
export type DisplayRow = ActivityRow | MessageRow;

export function transcriptRows({ rows, workingTurnId }: { rows: readonly ChatRow[]; workingTurnId?: number | undefined }): DisplayRow[] {
  return rows.flatMap((row) => projectTurn({ row, working: row.id === workingTurnId }));
}

export function toolFailed(tool: ToolPart): boolean {
  return tool.error === true || tool.state === "error" || (tool.exit_code ?? 0) !== 0 || tool.background?.status === "failed";
}

export function toolRunning(tool: ToolPart): boolean {
  return tool.state === "pending" && !toolFailed(tool);
}

function projectTurn({ row, working }: { row: ChatRow; working: boolean }): DisplayRow[] {
  if (row.turn.role === "user" || row.turn.parts.length === 0) {
    return [{ kind: "message", id: String(row.id), row, first: true, last: true }];
  }

  const parts = row.turn.parts.filter((part) => part.kind !== "tool" || !part.native_wrapper);
  const replyStart = working || row.turn.turn_complete === false ? parts.length : legacyReplyStart(parts);
  const result: DisplayRow[] = [];
  const occurrences = new Map<string, number>();
  let run: ActivityRow | undefined;
  let latest: ActivityRow | undefined;

  for (const [index, part] of parts.entries()) {
    const key = part.kind === "tool" ? `tool:${part.call_id ?? part.name}` : part.kind;
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const id = `${row.id}:${key}:${occurrence}`;
    const reply = part.kind === "text" && !part.failed && (part.phase === "final_answer" || index >= replyStart);
    if (isActivity(part) && !reply) {
      const heading = part.kind === "text" && !part.failed ? part : undefined;
      if (heading?.text.trim() === "") continue;
      if (!run || heading) {
        const connectBefore = run !== undefined;
        if (run) run.connectAfter = true;
        run = { kind: "activity", id: `${id}:activity`, row, first: result.length === 0, last: false, heading, steps: [],
          live: false, latest: false, failed: false, connectBefore, connectAfter: false };
        if (heading || !latest?.heading) {
          if (latest) latest.latest = false;
          run.latest = true;
          latest = run;
        }
        result.push(run);
      }
      if (!heading) {
        run.steps.push({ id, part });
        if (part.kind === "text" && part.failed) run.failed = true;
        if (part.kind === "tool" && !toolRunning(part)) run.failed = toolFailed(part);
      }
    } else {
      result.push({ kind: "message", id, row, part, reply, first: result.length === 0, last: false, afterActivity: run !== undefined });
      run = undefined;
    }
  }

  const last = result.at(-1);
  if (last) last.last = true;
  if (working) markLiveBlock(result);
  return result;
}

function legacyReplyStart(parts: readonly ConversationPart[]): number {
  let index = parts.length;
  while (index > 0) {
    const part = parts[index - 1];
    if (part?.kind !== "image" && (part?.kind !== "text" || part.phase !== undefined || part.failed)) break;
    index--;
  }
  return index;
}

function isActivity(part: ConversationPart): part is Activity {
  return match(part.kind)
    .with("text", "thinking", "tool", () => true)
    .with("image", "skill", "compact", "notice", "shell", "task_result", "goal_wait", () => false)
    .exhaustive();
}

function markLiveBlock(rows: DisplayRow[]): void {
  let index = rows.length - 1;
  let row = rows[index];
  while (row?.kind === "message" && !row.reply) row = rows[--index];
  if (row?.kind !== "activity") return;
  row.live = true;
  row.failed = false;
  const last = row.steps.at(-1);
  for (let index = row.steps.length - 1; index >= 0; index--) {
    const step = row.steps[index]!;
    const { part } = step;
    if ((part.kind === "tool" && toolRunning(part))
      || (part.kind === "thinking" && !part.completed && step === last)) {
      row.current = step;
      return;
    }
  }
}
