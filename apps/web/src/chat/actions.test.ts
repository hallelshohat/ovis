import { expect, mock, test } from "bun:test";
import type { PendingMessage } from "../../../../packages/protocol/protocol.ts";
import type { SubmitResult } from "../lib/ws.ts";
import { createChatActions } from "./actions.ts";

const held: PendingMessage = { id: "held", request_id: 1, text: "hello", state: "held", created_at: "2026-01-02T10:00:00Z" };
const guard = { workspaceId: "space", binding: "expected" };
const paneId = "pane";

test("a working turn holds the message and steers only the correlated pending item", async () => {
  const socket = {
    submit: mock(async (): Promise<SubmitResult> => ({ ok: true, pending: held })),
    pendingAction: mock(async (): Promise<SubmitResult> => ({ ok: true })),
    sendKeys: mock(() => true),
  };
  const actions = createChatActions({ input: () => ({ socket, bracketed: true }), notReady: () => "Not ready" });
  expect(await actions.send({ guard, paneId, text: "hello", steer: true })).toEqual({ ok: true });
  expect(socket.submit).toHaveBeenCalledWith(paneId, "hello", "\x1b[200~hello\x1b[201~", false, "hold", undefined, false, undefined, undefined, true, true, undefined, undefined, undefined, guard);
  expect(socket.pendingAction).toHaveBeenCalledWith(paneId, held.id, "steer", undefined, false, true, undefined, guard);
});

test("a switch or a turn that ends while steering keeps the held message", async () => {
  const submit = Promise.withResolvers<SubmitResult>();
  const socket = {
    submit: mock(() => submit.promise),
    pendingAction: mock(async (): Promise<SubmitResult> => ({ ok: false, code: "pending_wait", message: "Turn ended" })),
    sendKeys: mock(() => true),
  };
  let isCurrent = true;
  const actions = createChatActions({ input: () => isCurrent ? { socket, bracketed: true } : undefined, notReady: () => "Not ready" });
  const sending = actions.send({ guard, paneId, text: "hello", steer: true });
  isCurrent = false;
  submit.resolve({ ok: true, pending: held });
  expect(await sending).toEqual({ ok: true, pending: held });
  expect(socket.pendingAction).not.toHaveBeenCalled();
  expect(actions.interrupt({ guard, paneId })).toBe(false);
  const request = { paneId, guard, pendingId: held.id, generation: 1 };
  expect(await actions.resolveHeld({ ...request, action: "steer" })).toMatchObject({ ok: false, code: "input_not_ready" });
  expect(socket.pendingAction).not.toHaveBeenCalled();
  isCurrent = true;
  expect(await actions.send({ guard, paneId, text: "hello", steer: true })).toEqual({
    ok: true, pending: { ...held, error: { code: "pending_wait", message: "Turn ended" } },
  });
  expect(socket.pendingAction).toHaveBeenCalledTimes(1);
  socket.pendingAction.mockResolvedValue({ ok: true });
  expect(await actions.resolveHeld({ ...request, action: "steer" })).toEqual({ ok: true });
  expect(socket.pendingAction).toHaveBeenLastCalledWith(paneId, held.id, "steer", 1, false, false, undefined, guard);
  expect(await actions.resolveHeld({ ...request, action: "discard" })).toEqual({ ok: true });
  expect(socket.pendingAction).toHaveBeenLastCalledWith(paneId, held.id, "discard", 1, true, false, undefined, guard);
});
