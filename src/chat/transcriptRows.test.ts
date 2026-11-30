import { expect, test } from "bun:test";
import type { ConversationPart, ConversationTurn } from "../../shared/protocol.ts";
import { transcriptRows, toolFailed } from "./transcriptRows.ts";

const tool = (overrides: Partial<Extract<ConversationPart, { kind: "tool" }>> = {}): Extract<ConversationPart, { kind: "tool" }> =>
  ({ kind: "tool", name: "Bash", summary: "git status", input: "", output: "", ...overrides });
const assistant = (parts: ConversationPart[]) => ({ id: 1, turn: { role: "assistant", ts: null, parts } satisfies ConversationTurn });

test("groups five Codex steps and keeps wrappers, messages and standalone notices in their proper places", () => {
  const final = { kind: "text", phase: "final_answer", text: "Ready" } as const;
  const notice = { kind: "notice", text: "Notice" } as const;
  const row = assistant([
    { kind: "text", phase: "commentary", text: "Checking" },
    { kind: "thinking", text: "Reasoning" },
    tool(), tool({ native_wrapper: true }), tool(), tool(), final, notice, tool(),
  ]);
  const user = { id: 2, turn: { role: "user", ts: null, parts: [{ kind: "text", text: "Continue" }] } satisfies ConversationTurn };
  const rows = transcriptRows({ rows: [row, user] });
  expect(rows.map((entry) => entry.kind)).toEqual(["activity", "message", "message", "activity", "message"]);
  expect(rows[0]).toMatchObject({ steps: Array.from({ length: 5 }, () => expect.anything()), first: true });
  expect(rows[1]).toMatchObject({ part: final, reply: true });
  expect(rows[2]).toMatchObject({ part: notice });
  expect(rows[4]).toMatchObject({ row: user });
});

test("preserves legacy trailing replies, keeps Claude interim prose and flags recorded failures", () => {
  const update = { kind: "text", text: "Running the tests" } as const;
  const failed = { kind: "text", text: "Request failed", failed: true } as const;
  const row = assistant([update, tool({ exit_code: 1 }), failed, { kind: "text", text: "Fixed" }]);
  const [activity, reply] = transcriptRows({ rows: [row] });
  expect(activity).toMatchObject({ kind: "activity", steps: [{ part: update }, { part: tool({ exit_code: 1 }) }, { part: failed }] });
  expect(reply).toMatchObject({ kind: "message", reply: true, part: { text: "Fixed" } });
  expect(toolFailed(tool({ exit_code: 1 }))).toBe(true);
  expect(toolFailed(tool({ state: "error" }))).toBe(true);
  expect(toolFailed(tool())).toBe(false);
});

test("uses a stable group ID and exposes only the latest pending tool when work overlaps", () => {
  const update = { kind: "text", text: "Running both checks" } as const;
  const older = tool({ call_id: "older", state: "pending" });
  const current = tool({ call_id: "current", state: "pending" });
  const row = assistant([update, older, current, tool({ state: "ok" })]);
  const [running] = transcriptRows({ rows: [row], workingTurnId: row.id });
  const [settled] = transcriptRows({ rows: [row] });
  expect(running).toMatchObject({ kind: "activity", current: { part: current }, update: { part: update } });
  expect(settled).toMatchObject({ kind: "activity", id: running?.id });
  expect(settled?.kind === "activity" && settled.current).toBeUndefined();
  expect(settled?.kind === "activity" && settled.update).toBeUndefined();
});

test("keeps a legacy reply beside its trailing standalone picture", () => {
  const reply = { kind: "text", text: "Here is the generated picture" } as const;
  const picture = { kind: "image", ref: "generated", media_type: "image/png" } as const;
  const rows = transcriptRows({ rows: [assistant([tool(), reply, picture])] });
  expect(rows.map((row) => row.kind)).toEqual(["activity", "message", "message"]);
  expect(rows[1]).toMatchObject({ part: reply, reply: true });
  expect(rows[2]).toMatchObject({ part: picture, last: true });
});
