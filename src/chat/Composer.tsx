import { ArrowUp, CornerDownRight, Square } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import type { ChatInputGuard } from "../../shared/chat.ts";
import { submitNotTyped } from "../../shared/submit-outcome.ts";
import { useT } from "../lib/i18n.ts";
import type { SubmitResult } from "../lib/ws.ts";
import type { ChatRow } from "./store.ts";

type Pending = {
  id: string; binding?: string; text: string; from: number; state: "sending" | "sent" | "held" | "failed" | "uncertain";
  reason?: string;
};
type Draft = { text: string; pending: Pending[]; consumed: number[] };
const MAX_DRAFTS = 16;
const drafts = new Map<string, Draft>();
const empty: Draft = { text: "", pending: [], consumed: [] };
let nextOptimisticId = 0;

export type ChatActions = {
  send: (request: { guard: ChatInputGuard; paneId: string; text: string; steer: boolean }) => Promise<SubmitResult>;
  interrupt: (request: { guard: ChatInputGuard; paneId: string }) => boolean;
};

export function Composer({ scope, guard, paneId, agent, working, canSend, readOnly, rows, actions }: {
  scope: string; guard?: ChatInputGuard; paneId: string; agent: string; working: boolean; canSend: boolean; readOnly: boolean;
  rows: readonly ChatRow[]; actions?: ChatActions;
}) {
  const t = useT();
  const [draft, setDraft] = useState(() => drafts.get(scope) ?? empty);
  const [stopError, setStopError] = useState(false);
  const pendingRows = guard ? draft.pending.filter((message) => message.binding === guard.binding) : draft.pending;
  const echoed = echoedMessages({ rows, pending: pendingRows, consumed: draft.consumed });
  const busy = pendingRows.some((message) => message.state === "sending");

  useEffect(() => {
    if (!echoed.size) return;
    update((current) => ({
      ...current,
      pending: current.pending.filter((message) => !echoed.has(message.id)),
      consumed: [...current.consumed, ...echoed.values()].slice(-64),
    }));
  }, [rows, draft.pending]);

  function update(fn: (current: Draft) => Draft): void {
    const next = fn(drafts.get(scope) ?? empty);
    drafts.delete(scope);
    drafts.set(scope, next);
    if (drafts.size > MAX_DRAFTS) {
      const oldest = drafts.keys().next().value;
      if (oldest !== undefined) drafts.delete(oldest);
    }
    setDraft(next);
  }

  async function submit(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    const text = draft.text.trim();
    if (!actions || !guard || !text || !canSend || busy) return;
    const pending: Pending = { id: String(++nextOptimisticId), binding: guard.binding, text, from: rows.at(-1)?.id ?? 0, state: "sending" };
    update((current) => ({ ...current, text: "", pending: [...current.pending, pending] }));
    try {
      const receipt = await actions.send({ guard, paneId, text, steer: working });
      if (receipt.ok) settle({ ...pending, state: receipt.pending ? "held" : "sent" });
      else settle({ ...pending, reason: receipt.message, state: submitNotTyped(receipt.code) ? "failed" : "uncertain" });
    } catch { settle({ ...pending, state: "uncertain" }); }
  }

  function settle(result: Pending): void {
    update((current) => ({ ...current, pending: current.pending.map((message) => message.id === result.id ? result : message) }));
  }

  return <footer className="next-chat-footer">
    {pendingRows.filter((message) => !echoed.has(message.id)).map((message) => <div key={message.id} className="next-chat-pending">
      <div className="next-chat-bubble">{message.text}</div>
      <small role="status">{message.reason ?? statusText({ state: message.state, t })}</small>
      {message.state === "failed" && <button type="button" disabled={draft.text !== ""} onClick={() => {
        update((current) => ({ ...current, text: message.text, pending: current.pending.filter((row) => row.id !== message.id) }));
      }}>{t("Edit")}</button>}
    </div>)}
    <form className="next-chat-composer" onSubmit={(event) => { void submit(event); }}>
      <textarea rows={1} value={draft.text} maxLength={32_768} aria-label={t("Message {agent}…", { agent })}
        placeholder={t("Message {agent}…", { agent })} disabled={readOnly} onChange={(event) => {
          const text = event.currentTarget.value;
          update((current) => ({ ...current, text }));
        }} onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || matchMedia("(pointer: coarse)").matches) return;
          event.preventDefault();
          void submit();
        }} />
      <div className="next-chat-composer-bar">
        {working && <span className="next-chat-delivery"><CornerDownRight aria-hidden="true" />{t("Sends into the current turn")}</span>}
        <div className="next-chat-actions">
          {working && <button type="button" aria-label={t("Stop")} disabled={!canSend || !guard} onClick={() => {
            if (guard && actions) setStopError(!actions.interrupt({ guard, paneId }));
          }}><Square aria-hidden="true" fill="currentColor" /></button>}
          <button type="submit" className="next-chat-send" aria-label={t("Send")} disabled={!canSend || !draft.text.trim() || busy}>
            <ArrowUp aria-hidden="true" />
          </button>
        </div>
      </div>
    </form>
    {stopError && <p role="status">{t("Terminal input is not ready. Nothing was sent.")}</p>}
  </footer>;
}

export function echoedMessages({ rows, pending, consumed = [] }: {
  rows: readonly ChatRow[]; pending: readonly Pending[]; consumed?: readonly number[];
}): Map<string, number> {
  const used = new Set(consumed);
  const echoed = new Map<string, number>();
  for (const message of pending) {
    if (message.state === "failed" || message.state === "held") continue;
    const after = rows.findIndex((row) => row.id === message.from);
    if (message.from !== 0 && after < 0) continue;
    const match = rows.slice(after + 1).find(({ id, turn }) => !used.has(id) && turn.role === "user"
      && turn.parts.some((part) => part.kind === "text" && part.text.trim() === message.text));
    if (!match) continue;
    used.add(match.id);
    echoed.set(message.id, match.id);
  }
  return echoed;
}

function statusText({ state, t }: { state: Pending["state"]; t: ReturnType<typeof useT> }): string {
  return ({
    sending: t("Sending…"), sent: t("Sent"), held: t("Held until the agent is ready"),
    failed: t("Message failed to send"), uncertain: t("Delivery could not be confirmed"),
  })[state];
}
