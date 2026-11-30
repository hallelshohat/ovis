import { match } from "ts-pattern";
import type { ConversationPart } from "../../shared/protocol.ts";
import type { ToolPart } from "../lib/workBlocks.ts";
import type { ChatRow } from "./store.ts";

type Row = { id: string; row: ChatRow; first: boolean; last: boolean };
export type Activity = Extract<ConversationPart, { kind: "text" | "thinking" | "tool" }>;
export type ActivityStep = { id: string; part: Activity };
export type ActivityRow = Row & { kind: "activity"; steps: ActivityStep[]; current?: ActivityStep; update?: ActivityStep };
type MessageRow = Row & { kind: "message"; part?: ConversationPart; reply?: boolean };
export type DisplayRow = ActivityRow | MessageRow;

export function transcriptRows({ rows, workingTurnId }: { rows: readonly ChatRow[]; workingTurnId?: number }): DisplayRow[] {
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

  for (const [index, part] of parts.entries()) {
    const key = part.kind === "tool" ? `tool:${part.call_id ?? part.name}` : part.kind;
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const id = `${row.id}:${key}:${occurrence}`;
    const reply = part.kind === "text" && !part.failed && (part.phase === "final_answer" || index >= replyStart);
    if (isActivity(part) && !reply) {
      if (!run) {
        run = { kind: "activity", id: `${id}:activity`, row, first: result.length === 0, last: false, steps: [] };
        result.push(run);
      }
      run.steps.push({ id, part });
    } else {
      run = undefined;
      result.push({ kind: "message", id, row, part, reply, first: result.length === 0, last: false });
    }
  }

  const last = result.at(-1);
  if (last) last.last = true;
  if (working) markLiveSteps(result);
  return result;
}

function legacyReplyStart(parts: readonly ConversationPart[]): number {
  let index = parts.length;
  while (index > 0) {
    const part = parts[index - 1];
    if (part?.kind !== "image" && (part?.kind !== "text" || part.phase === "commentary" || part.failed)) break;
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

function markLiveSteps(rows: DisplayRow[]): void {
  const last = rows.at(-1);
  let foundUpdate = false;
  let foundCurrent = false;
  for (let rowIndex = rows.length - 1; rowIndex >= 0; rowIndex--) {
    const row = rows[rowIndex];
    if (row?.kind !== "activity") continue;
    for (let stepIndex = row.steps.length - 1; stepIndex >= 0; stepIndex--) {
      const step = row.steps[stepIndex];
      if (!step) continue;
      const { part } = step;
      if (!foundUpdate && part.kind === "text" && !part.failed) {
        row.update = step;
        foundUpdate = true;
      }
      if (!foundCurrent && (
        (part.kind === "tool" && toolRunning(part))
        || (part.kind === "thinking" && !part.completed && row === last && stepIndex === row.steps.length - 1)
      )) {
        row.current = step;
        foundCurrent = true;
      }
      if (foundUpdate && foundCurrent) return;
    }
  }
}
