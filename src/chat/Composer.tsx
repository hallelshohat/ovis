import { ArrowUp, CornerDownRight, Square } from "lucide-react";
import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import type { ChatInputGuard } from "../../shared/chat.ts";
import { submitNotTyped } from "../../shared/submit-outcome.ts";
import { useT } from "../lib/i18n.ts";
import type { SubmitResult } from "../lib/ws.ts";
import type { ChatRow } from "./store.ts";

type Pending = {
  id: string; binding?: string; text: string; from: number; state: "sending" | "sent" | "held" | "failed" | "uncertain";
  reason?: string; held?: { id: string; generation: number };
};
type Draft = { text: string; pending: Pending[]; consumed: number[] };
const MAX_DRAFTS = 16;
const drafts = new Map<string, Draft>();
const draftListeners = new Set<() => void>();
const empty: Draft = { text: "", pending: [], consumed: [] };
let nextOptimisticId = 0;

function subscribeToDrafts(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}

export type ChatActions = {
  send: (request: { guard: ChatInputGuard; paneId: string; text: string; steer: boolean }) => Promise<SubmitResult>;
  resolveHeld: (request: { guard: ChatInputGuard; paneId: string; pendingId: string; action: "steer" | "discard"; generation: number }) => Promise<SubmitResult>;
  interrupt: (request: { guard: ChatInputGuard; paneId: string }) => boolean;
};

export function Composer({ scope, guard, paneId, agent, working, canSend, canDiscard, readOnly, rows, actions }: {
  scope: string; guard?: ChatInputGuard; paneId: string; agent: string; working: boolean; canSend: boolean; canDiscard: boolean; readOnly: boolean;
  rows: readonly ChatRow[]; actions?: ChatActions;
}) {
  const t = useT();
  const draft = useSyncExternalStore(subscribeToDrafts, () => drafts.get(scope) ?? empty);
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
    for (const listener of draftListeners) listener();
  }

  async function submit(event?: FormEvent<HTMLFormElement>): Promise<void> {
    event?.preventDefault();
    const text = draft.text.trim();
    if (!actions || !guard || !text || !canSend || busy) return;
    const pending: Pending = { id: String(++nextOptimisticId), binding: guard.binding, text, from: rows.at(-1)?.id ?? 0, state: "sending" };
    update((current) => ({ ...current, text: "", pending: [...current.pending, pending] }));
    try {
      const receipt = await actions.send({ guard, paneId, text, steer: working });
      if (receipt.ok && receipt.pending) {
        settle({ ...pending, state: "held", reason: receipt.pending.error?.message, held: { id: receipt.pending.id, generation: 1 } });
      } else if (receipt.ok) settle({ ...pending, state: receipt.unconfirmed ? "uncertain" : "sent" });
      else settle({ ...pending, reason: receipt.message, state: submitNotTyped(receipt.code) ? "failed" : "uncertain" });
    } catch { settle({ ...pending, state: "uncertain" }); }
  }

  function settle(result: Pending): void {
    update((current) => ({ ...current, pending: current.pending.map((message) => message.id === result.id ? result : message) }));
  }

  async function resolveHeld({ message, action }: { message: Pending; action: "steer" | "discard" }): Promise<void> {
    if (!actions || !guard || !(action === "steer" ? canSend : canDiscard)) return;
    const current = drafts.get(scope)?.pending;
    const row = current?.find((item) => item.id === message.id);
    if (row?.state !== "held" || row.binding !== guard.binding || !row.held
      || current?.some((item) => item.binding === guard.binding && item.state === "sending")) return;
    const { id, generation } = row.held;
    const from = rows.at(-1)?.id ?? 0;
    settle({ ...row, state: "sending", reason: undefined });
    try {
      const receipt = await actions.resolveHeld({ guard, paneId, pendingId: id, action, generation });
      if (receipt.ok && action === "discard") {
        update((draft) => ({ ...draft, pending: draft.pending.filter((item) => item.id !== row.id) }));
      } else if (receipt.ok) {
        settle({ ...row, from, held: undefined, reason: undefined, state: receipt.unconfirmed ? "uncertain" : "sent" });
      } else {
        settle({ ...row, reason: receipt.message, state: submitNotTyped(receipt.code) ? "held" : "uncertain",
          held: { id, generation: action === "steer" ? generation + 1 : generation } });
      }
    } catch { settle({ ...row, state: "uncertain", reason: undefined }); }
  }

  return <footer className="next-chat-footer">
    {pendingRows.filter((message) => !echoed.has(message.id)).map((message) => <div key={message.id} className="next-chat-pending">
      <div className="next-chat-bubble">{message.text}</div>
      <small role="status">{message.reason ?? statusText({ state: message.state, t })}</small>
      {message.state === "held" && message.held && <div className="next-chat-pending-actions">
        <button type="button" disabled={!canSend || !guard || busy} onClick={() => {
          void resolveHeld({ message, action: "steer" });
        }}>{t("Send now")}</button>
        <button type="button" disabled={!canDiscard || !guard || busy} onClick={() => {
          void resolveHeld({ message, action: "discard" });
        }}>{t("Discard")}</button>
      </div>}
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
    if (message.state === "failed" || message.state === "held" || (message.state === "sending" && message.held)) continue;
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
    sending: t("Sending…"), sent: t("Sent"), held: t("Waits for Send now"),
    failed: t("Message failed to send"), uncertain: t("Delivery could not be confirmed"),
  })[state];
}
