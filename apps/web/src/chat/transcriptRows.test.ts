import { expect, test } from "bun:test";
import type { ConversationPart, ConversationTurn } from "../../../../packages/protocol/protocol.ts";
import { transcriptRows, toolFailed } from "./transcriptRows.ts";

const tool = (overrides: Partial<Extract<ConversationPart, { kind: "tool" }>> = {}): Extract<ConversationPart, { kind: "tool" }> =>
  ({ kind: "tool", name: "Bash", summary: "git status", input: "", output: "", ...overrides });
const assistant = (parts: ConversationPart[]) => ({ id: 1, turn: { role: "assistant", ts: null, parts } satisfies ConversationTurn });
const update = (text: string): ConversationPart => ({ kind: "text", phase: "commentary", text });

test("starts a Codex block at each update and leaves the final reply and notices visible", () => {
  const initial = tool({ name: "exec" });
  const check = update("Checking");
  const checked = tool({ name: "wait" });
  const done = update("Checks passed");
  const final = { kind: "text", phase: "final_answer", text: "Ready" } as const;
  const notice = { kind: "notice", text: "Notice" } as const;
  const row = assistant([initial, check, update(" "), tool({ native_wrapper: true }), checked, done, final, notice]);
  const user = { id: 2, turn: { role: "user", ts: null, parts: [{ kind: "text", text: "Continue" }] } satisfies ConversationTurn };
  const rows = transcriptRows({ rows: [row, user] });
  expect(rows.map((entry) => entry.kind)).toEqual(["activity", "activity", "activity", "message", "message", "message"]);
  expect(rows[0]).toMatchObject({ steps: [{ part: initial }], first: true, live: false, latest: false, connectBefore: false, connectAfter: true });
  expect(rows[1]).toMatchObject({ heading: check, steps: [{ part: checked }], latest: false, connectBefore: true, connectAfter: true });
  expect(rows[2]).toMatchObject({ heading: done, steps: [], latest: true, connectBefore: true, connectAfter: false });
  expect(rows[3]).toMatchObject({ part: final, reply: true, afterActivity: true });
  expect(rows[4]).toMatchObject({ part: notice, last: true });
  expect(rows[5]).toMatchObject({ row: user });
});

test("uses the final recorded block outcome while keeping original failures in the steps", () => {
  const failed = tool({ state: "error" });
  const retry = tool({ state: "ok" });
  const fatal = { kind: "text", text: "Request failed", failed: true } as const;
  const interrupted = tool({ state: "pending" });
  const row = assistant([update("Retrying"), failed, retry, update("Waiting"), retry, fatal, interrupted]);
  const [recovered, stopped] = transcriptRows({ rows: [row] });
  expect(recovered).toMatchObject({ failed: false, steps: [{ part: failed }, { part: retry }] });
  expect(stopped).toMatchObject({ failed: true });
  const [, running] = transcriptRows({ rows: [row], workingTurnId: row.id });
  expect(running).toMatchObject({ live: true, failed: false });
});

test("uses unphased Claude interim prose as a heading and includes failed steps", () => {
  const first = { kind: "text", text: "Inspecting the files" } as const;
  const second = { kind: "text", text: "Running the tests" } as const;
  const failed = { kind: "text", text: "Request failed", failed: true } as const;
  const command = tool({ exit_code: 1 });
  const row = assistant([first, second, command, failed, { kind: "text", text: "Fixed" }]);
  const [initial, activity, reply] = transcriptRows({ rows: [row] });
  expect(initial).toMatchObject({ kind: "activity", heading: first, steps: [] });
  expect(activity).toMatchObject({ kind: "activity", heading: second, steps: [{ part: command }, { part: failed }] });
  expect(reply).toMatchObject({ kind: "message", reply: true, part: { text: "Fixed" } });
  expect(toolFailed(command)).toBe(true);
  expect(toolFailed(tool({ state: "error" }))).toBe(true);
  expect(toolFailed(tool())).toBe(false);
});

test("keeps block IDs across settlement and only opens the newest block when calls overlap", () => {
  const older = tool({ call_id: "older", state: "pending" });
  const current = tool({ call_id: "current", state: "pending" });
  const heading = update("Checking the result");
  const row = assistant([older, heading]);
  const [initial, waiting] = transcriptRows({ rows: [row], workingTurnId: row.id });
  expect(initial).toMatchObject({ kind: "activity", live: false, steps: [{ part: older }] });
  expect(waiting).toMatchObject({ kind: "activity", live: true, heading, steps: [] });
  row.turn.parts.push(current, tool({ state: "ok" }));
  const [, running] = transcriptRows({ rows: [row], workingTurnId: row.id });
  expect(running).toMatchObject({ kind: "activity", id: waiting?.id, live: true, current: { part: current } });

  row.turn.parts[2] = { ...current, state: "ok" };
  row.turn.parts.push({ kind: "text", text: "Finished", phase: "final_answer" });
  const [previous, settled, reply] = transcriptRows({ rows: [row] });
  expect(previous?.id).toBe(initial?.id);
  expect(settled).toMatchObject({ kind: "activity", id: waiting?.id, live: false, heading });
  expect(settled?.kind === "activity" && settled.current).toBeUndefined();
  expect(reply).toMatchObject({ kind: "message", reply: true, part: { text: "Finished" } });
});

test("keeps a legacy reply beside its trailing standalone picture", () => {
  const reply = { kind: "text", text: "Here is the generated picture" } as const;
  const picture = { kind: "image", ref: "generated", media_type: "image/png" } as const;
  const rows = transcriptRows({ rows: [assistant([tool(), reply, picture])] });
  expect(rows.map((row) => row.kind)).toEqual(["activity", "message", "message"]);
  expect(rows[1]).toMatchObject({ part: reply, reply: true });
  expect(rows[2]).toMatchObject({ part: picture, last: true });
});

test("keeps a trailing unphased update before an explicit reply in its own block", () => {
  const heading = { kind: "text", text: "Tests passed" } as const;
  const final = { kind: "text", phase: "final_answer", text: "The fix is ready." } as const;
  const rows = transcriptRows({ rows: [assistant([tool(), heading, final, tool()])] });
  expect(rows).toHaveLength(4);
  expect(rows[1]).toMatchObject({ kind: "activity", heading, steps: [], latest: true, connectAfter: false });
  expect(rows[2]).toMatchObject({ kind: "message", part: final, reply: true });
  expect(rows[3]).toMatchObject({ kind: "activity", latest: false, connectBefore: false });
});
