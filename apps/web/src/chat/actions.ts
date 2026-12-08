import type { ChatInputGuard } from "../../../../packages/protocol/chat.ts";
import { submitNotTyped } from "../../../../packages/protocol/submit-outcome.ts";
import { composerMessage, composerPayload } from "../lib/compose.ts";
import type { HerdrSocket, SubmitResult } from "../lib/ws.ts";
import type { ChatActions } from "./Composer.tsx";

type Socket = Pick<HerdrSocket, "submit" | "pendingAction" | "sendKeys">;
type Input = { socket: Socket; bracketed: boolean };

export function createChatActions({ input, notReady }: {
  input: (paneId: string) => Input | undefined;
  notReady: () => string;
}): ChatActions {
  return {
    send: async ({ guard, paneId, text, steer }) => {
      const current = input(paneId);
      if (!current) return refuse();
      const { socket, bracketed } = current;
      const sent = socket.submit(paneId, composerMessage(text), composerPayload(text, bracketed),
        false, steer ? "hold" : "immediate", undefined, false, undefined, undefined, true, steer, undefined, undefined, undefined, guard);
      if (!sent) return refuse();
      const receipt = await sent;
      return steer ? steerHeld({ socket, paneId, guard, receipt }) : receipt;
    },
    resolveHeld: async ({ guard, paneId, pendingId, action, generation }) =>
      input(paneId)?.socket.pendingAction(paneId, pendingId, action, generation, action === "discard", false, undefined, guard) ?? refuse(),
    interrupt: ({ guard, paneId }) => input(paneId)?.socket.sendKeys(paneId, ["Escape"], undefined, guard) ?? false,
  };

  function refuse(): SubmitResult {
    return { ok: false, code: "input_not_ready", message: notReady() };
  }

  async function steerHeld({ socket, paneId, guard, receipt }: {
    socket: Socket; paneId: string; guard: ChatInputGuard; receipt: SubmitResult;
  }): Promise<SubmitResult> {
    if (!receipt.ok || !receipt.pending || receipt.pending.state !== "held" || receipt.pending.waiting || receipt.pending.error
      || input(paneId)?.socket !== socket) return receipt;
    const steered = socket.pendingAction(paneId, receipt.pending.id, "steer", undefined, false, true, undefined, guard);
    if (!steered) return receipt;
    const result = await steered;
    if (!result.ok && (submitNotTyped(result.code) || result.code === "disconnected")) {
      return { ...receipt, pending: { ...receipt.pending, error: { code: result.code, message: result.message } } };
    }
    return result;
  }
}
