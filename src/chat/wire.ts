import { z } from "zod";

// The browser policy blocks the eval probe used by JIT validation.
z.config({ jitless: true });

const image = z.object({ media_type: z.string(), ref: z.string() });
const skill = z.object({
  name: z.string(), evidence: z.enum(["invocation", "instructions"]),
  status: z.enum(["requested", "loaded", "failed"]), path: z.string().optional(),
});
const part = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("text"), text: z.string(), phase: z.enum(["commentary", "final_answer"]).optional(), failed: z.literal(true).optional() }),
  z.object({ kind: z.literal("thinking"), text: z.string(), native: z.literal(true).optional(),
    completed: z.literal(true).optional(), duration_ms: z.number().nonnegative().optional() }),
  z.object({ kind: z.literal("tool"), name: z.string(), summary: z.string(), input: z.string(), output: z.string(),
    error: z.boolean().optional(), state: z.enum(["pending", "ok", "error"]).optional(), exit_code: z.number().optional(), duration_ms: z.number().nonnegative().optional(),
    started_at_ms: z.number().nonnegative().optional(),
    output_ref: z.string().optional(), output_size: z.number().optional(), images: z.array(image).optional(), call_id: z.string().optional(),
    native: z.literal(true).optional(), native_wrapper: z.literal(true).optional() }),
  image.extend({ kind: z.literal("image") }),
  z.object({ kind: z.literal("skill"), skill }),
  z.object({ kind: z.literal("compact"), text: z.string() }),
  z.object({ kind: z.literal("notice"), text: z.string() }),
  z.object({ kind: z.literal("shell"), command: z.string(), stdout: z.string().optional(), stderr: z.string().optional() }),
  z.object({ kind: z.literal("task_result"), tasks: z.array(z.object({
    id: z.string(), title: z.string(), agent: z.string().nullable(), model: z.string().nullable(),
    status: z.enum(["completed", "failed", "cancelled"]), duration_ms: z.number().nullable(),
    turns: z.number().nullable(), tool_calls: z.number().nullable(), tokens: z.number().nullable(),
    result: z.string(), result_cut: z.literal(true).optional(),
  })) }),
  z.object({ kind: z.literal("goal_wait"), due_at: z.string(), waiting_on: z.object({
    tasks: z.number(), monitors: z.number(), terminals: z.number(), dags: z.number(), cells: z.number(),
  }) }),
]);

const turn = z.object({
  role: z.enum(["user", "assistant"]), ts: z.string().nullable(), parts: z.array(part),
  native_turn_id: z.string().optional(), end_ts: z.string().optional(), turn_complete: z.boolean().optional(),
  input_kind: z.enum(["steering", "queued", "interrupted"]).optional(),
});

const page = z.object({
  source: z.enum([
    "dsh-transcript", "kiro-transcript", "copilot-transcript", "grok-transcript", "agy-transcript",
    "muse-transcript", "letta-transcript", "kimi-transcript", "claude-transcript", "omp-transcript",
    "omo-transcript", "gjc-transcript", "pi-transcript", "cmd-transcript", "codex-transcript",
    "devin-transcript", "opencode-transcript", "hermes-transcript", "scrollback",
  ]),
  turns: z.array(turn), cursor: z.string().nullish(), history_id: z.string(), fallback: z.literal(true).optional(),
});

const header = z.object({
  workspaceId: z.string(), title: z.string(), board: z.string().nullable(),
  progress: z.string().nullable(), recentAt: z.number().nullable(),
});

const space = z.discriminatedUnion("status", [
  header.extend({ status: z.literal("bound"), paneId: z.string(), binding: z.string(), agent: z.string(), working: z.boolean(), blocked: z.boolean().optional() }),
  header.extend({ status: z.enum(["workspace_missing", "no_agent", "link_changed", "board_unavailable"]) }),
]);

const reason = z.enum(["pending", "unavailable", "connection"]);
const event = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("binding"), space }),
  z.object({ kind: z.literal("page"), binding: z.string(), revision: z.number().int(),
    page, replaceFrom: z.string().nullish(), reuse: z.number().int().nonnegative().optional(), gap: z.array(turn).optional() }),
  z.object({ kind: z.literal("problem"), reason }),
]);

export const chatFrame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("features"), features: z.array(z.string()) }),
  z.object({ type: z.literal("chat-event"), event }),
  z.object({ type: z.literal("pong"), id: z.number() }),
]);
export const chatRead = z.object({ space, page: page.optional() });
export const chatReadProblem = z.object({ reason: reason.or(z.literal("changed")) });
