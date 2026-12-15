import { ArrowUp, CornerDownRight, FileText, Plus, Square, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import { MAX_COMPOSER_ATTACHMENTS } from "../../../../packages/protocol/attachments.ts";
import type { ChatInputGuard } from "../../../../packages/protocol/chat.ts";
import { submitNotTyped } from "../../../../packages/protocol/submit-outcome.ts";
import { QuickReplies } from "../components/QuickReplies.tsx";
import { assertAttachable, AttachmentTooLargeError, uploadPaneImage } from "../lib/api.ts";
import { imageMention } from "../lib/compose.ts";
import { normalizeComposerImageFile } from "../lib/composerImageMime.ts";
import { useT } from "../lib/i18n.ts";
import { userFailure } from "../lib/userError.ts";
import type { SubmitResult } from "../lib/ws.ts";
import { ChatImageGallery } from "./ChatImage.tsx";
import { chatPromptImages } from "./imageSources.ts";
import type { ChatRow } from "./store.ts";

type Pending = {
  id: string; binding?: string | undefined; text: string; from: number; state: "sending" | "sent" | "held" | "failed" | "uncertain";
  reason?: string | undefined; held?: { id: string; generation: number } | undefined;
};
type Attachment = { id: number; file: File; normalized: Promise<File>; saved?: { target: string; path: string } | undefined };
type Draft = {
  text: string; pending: Pending[]; consumed: number[];
  attachments: readonly Attachment[]; uploading: boolean; attachmentError?: string | undefined;
};
const MAX_MESSAGE_CHARS = 32_768;
const MAX_DRAFTS = 16;
const drafts = new Map<string, Draft>();
const draftListeners = new Set<() => void>();
const empty: Draft = { text: "", pending: [], consumed: [], attachments: [], uploading: false };
let nextOptimisticId = 0;
let nextAttachmentId = 0;

function subscribeToDrafts(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => { draftListeners.delete(listener); };
}

export type ChatActions = {
  send: (request: { guard: ChatInputGuard; paneId: string; text: string; steer: boolean }) => Promise<SubmitResult>;
  resolveHeld: (request: { guard: ChatInputGuard; paneId: string; pendingId: string; action: "steer" | "discard"; generation: number }) => Promise<SubmitResult>;
  interrupt: (request: { guard: ChatInputGuard; paneId: string }) => boolean;
};

export function Composer({ scope, guard, machineId, paneId, agent, working, canSend, canDiscard, readOnly, rows, actions }: {
  scope: string; guard?: ChatInputGuard | undefined; machineId: string; paneId: string; agent: string; working: boolean; canSend: boolean; canDiscard: boolean; readOnly: boolean;
  rows: readonly ChatRow[]; actions?: ChatActions | undefined;
}) {
  const t = useT();
  const draft = useSyncExternalStore(subscribeToDrafts, () => drafts.get(scope) ?? empty);
  const [stopError, setStopError] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const activeTarget = useRef<object | null>(null);
  const binding = guard?.binding;
  const target = JSON.stringify([machineId, paneId, binding]);
  const canStage = !readOnly && !!binding;
  const pendingRows = guard ? draft.pending.filter((message) => message.binding === guard.binding) : draft.pending;
  const echoed = echoedMessages({ rows, pending: pendingRows, consumed: draft.consumed });
  const busy = sending(draft);

  // An upload started in one binding or connection cannot send after that target becomes inactive.
  useLayoutEffect(() => {
    activeTarget.current = canSend && canStage ? {} : null;
    return () => { activeTarget.current = null; };
  }, [canSend, canStage, scope, target]);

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
    const current = drafts.get(scope) ?? empty;
    const token = activeTarget.current;
    if (!actions || !guard || !token || sending(current)) return;
    const text = current.text.trim();
    if (current.attachments.length === 0) {
      if (text) await deliver({ text, clearDraft: true });
      return;
    }
    const attachedText = await saveAttachments({ text, attachments: current.attachments, token });
    if (attachedText !== null && activeTarget.current === token) await deliver({ text: attachedText, clearDraft: true });
  }

  async function saveAttachments({ text, attachments, token }: {
    text: string; attachments: readonly Attachment[]; token: object;
  }): Promise<string | null> {
    update((current) => ({ ...current, uploading: true, attachmentError: undefined }));
    const mentions: string[] = [];
    try {
      for (const attachment of attachments) {
        if (activeTarget.current !== token) break;
        const path = await saveAttachment({ attachment, token });
        if (path === null) return null;
        mentions.push(imageMention(path));
      }
      if (activeTarget.current !== token) {
        showAttachmentError(t("Terminal input is not ready. Nothing was sent."));
        return null;
      }
      const refs = mentions.join("").trimEnd();
      const message = text.startsWith("/") ? `${text} ${refs}` : `${refs} ${text}`.trimEnd();
      if (message.length <= MAX_MESSAGE_CHARS) return message;
      showAttachmentError(t("Shorten the message or remove a file so the attachment paths fit."));
      return null;
    } finally {
      update((current) => ({ ...current, uploading: false }));
    }
  }

  async function saveAttachment({ attachment, token }: { attachment: Attachment; token: object }): Promise<string | null> {
    if (attachment.saved?.target === target) return attachment.saved.path;
    try {
      const normalized = await attachment.normalized;
      if (activeTarget.current !== token) return null;
      const file = normalized.type === "image/jpeg" ? attachment.file : normalized;
      const path = await uploadPaneImage(paneId, file, machineId);
      update((current) => ({
        ...current,
        attachments: current.attachments.map((item) => item.id === attachment.id ? { ...item, saved: { target, path } } : item),
      }));
      return path;
    } catch (error) {
      showAttachmentError(attachmentError({ error, file: attachment.file, t }));
      return null;
    }
  }

  function stageFiles(files: readonly File[]): void {
    const current = drafts.get(scope) ?? empty;
    if (!canStage || current.uploading || files.length === 0) return;
    const available = MAX_COMPOSER_ATTACHMENTS - current.attachments.length;
    const added: Attachment[] = [];
    let error: string | undefined;
    for (const file of files.slice(0, available)) {
      try {
        assertAttachable(file);
        added.push({ id: ++nextAttachmentId, file, normalized: normalizeComposerImageFile(file) });
      } catch (cause) {
        error ??= attachmentError({ error: cause, file, t });
      }
    }
    const overflow = files.length > available
      ? t("Only the first {count} of {total} files were taken.", { count: available, total: files.length })
      : undefined;
    update((draft) => ({ ...draft, attachments: [...draft.attachments, ...added], attachmentError: [error, overflow].filter(Boolean).join(" ") }));
  }

  function removeAttachment(id: number): void {
    update((current) => current.uploading ? current : {
      ...current, attachments: current.attachments.filter((item) => item.id !== id), attachmentError: undefined,
    });
  }

  function showAttachmentError(attachmentError: string): void {
    update((current) => ({ ...current, attachmentError }));
  }

  function sending(current: Draft): boolean {
    return current.uploading || current.pending.some((message) => (!guard || message.binding === binding) && message.state === "sending");
  }

  async function deliver({ text, clearDraft }: { text: string; clearDraft: boolean }): Promise<void> {
    if (!actions || !guard || !activeTarget.current || sending(drafts.get(scope) ?? empty)) return;
    const pending: Pending = { id: String(++nextOptimisticId), binding: guard.binding, text, from: rows.at(-1)?.id ?? 0, state: "sending" };
    update((current) => ({
      ...current,
      ...(clearDraft ? { text: "", attachments: [], attachmentError: undefined } : {}),
      pending: [...current.pending, pending],
    }));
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
    const current = drafts.get(scope) ?? empty;
    const row = current.pending.find((item) => item.id === message.id);
    if (row?.state !== "held" || row.binding !== guard.binding || !row.held || sending(current)) return;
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
      <PendingBubble machineId={machineId} paneId={paneId} text={message.text} />
      <small role="status">{message.reason ?? statusText({ state: message.state, t })}</small>
      {message.state === "held" && message.held && <div className="next-chat-pending-actions">
        <button type="button" disabled={!canSend || !guard || busy} onClick={() => {
          void resolveHeld({ message, action: "steer" });
        }}>{t("Send now")}</button>
        <button type="button" disabled={!canDiscard || !guard || busy} onClick={() => {
          void resolveHeld({ message, action: "discard" });
        }}>{t("Discard")}</button>
      </div>}
      {message.state === "failed" && <button type="button" disabled={draft.text !== "" || draft.uploading} onClick={() => {
        update((current) => ({ ...current, text: message.text, pending: current.pending.filter((row) => row.id !== message.id) }));
      }}>{t("Edit")}</button>}
    </div>)}
    <QuickReplies disabled={!canSend || !guard || readOnly || busy} onSend={(text) => { void deliver({ text, clearDraft: false }); }} />
    <form className="next-chat-composer" onSubmit={(event) => { void submit(event); }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = canStage && !draft.uploading ? "copy" : "none";
      }} onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        stageFiles(Array.from(event.dataTransfer.files));
      }}>
      {draft.attachments.length > 0 && <div className="next-chat-attachments" role="group" aria-label={t("Attached files")}>
        {draft.attachments.map(({ id, file, normalized }) => <AttachmentChip key={id} file={file} normalized={normalized}
          disabled={readOnly || draft.uploading} remove={() => removeAttachment(id)} />)}
      </div>}
      {draft.attachmentError && <p className="next-chat-attachment-note" role="alert">{draft.attachmentError}</p>}
      {draft.uploading && <p className="next-chat-attachment-note" role="status">{t("Uploading file…")}</p>}
      <textarea rows={1} value={draft.text} maxLength={MAX_MESSAGE_CHARS} aria-label={t("Message {agent}…", { agent })}
        placeholder={t("Message {agent}…", { agent })} disabled={readOnly} onChange={(event) => {
          const text = event.currentTarget.value;
          update((current) => current.uploading ? current : { ...current, text });
        }} readOnly={draft.uploading} onPaste={(event) => {
          const files = clipboardFiles(event.clipboardData);
          if (files.length === 0) return;
          event.preventDefault();
          stageFiles(files);
        }} onKeyDown={(event) => {
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || matchMedia("(pointer: coarse)").matches) return;
          event.preventDefault();
          void submit();
        }} />
      <div className="next-chat-composer-bar">
        <input ref={fileInput} type="file" multiple hidden onChange={(event) => {
          const files = Array.from(event.currentTarget.files ?? []);
          event.currentTarget.value = "";
          stageFiles(files);
        }} />
        <div className="next-chat-attach">
          <button type="button" aria-label={t("Attach files")} title={t("Attach files")}
            disabled={!canStage || draft.uploading} onClick={() => fileInput.current?.click()}><Plus aria-hidden="true" /></button>
        </div>
        {working && <span className="next-chat-delivery"><CornerDownRight aria-hidden="true" />{t("Sends into the current turn")}</span>}
        <div className="next-chat-actions">
          {working && <button type="button" aria-label={t("Stop")} disabled={!canSend || !guard} onClick={() => {
            if (guard && actions) setStopError(!actions.interrupt({ guard, paneId }));
          }}><Square aria-hidden="true" fill="currentColor" /></button>}
          <button type="submit" className="next-chat-send" aria-label={t("Send")}
            disabled={!canSend || !guard || busy || (!draft.text.trim() && draft.attachments.length === 0)}>
            <ArrowUp aria-hidden="true" />
          </button>
        </div>
      </div>
    </form>
    {stopError && <p role="status">{t("Terminal input is not ready. Nothing was sent.")}</p>}
  </footer>;
}

function PendingBubble({ machineId, paneId, text }: { machineId: string; paneId: string; text: string }) {
  const prompt = chatPromptImages({ resource: { machineId, paneId }, text });
  return <div className="next-chat-bubble">{prompt.images.length > 0 ? prompt.text.trim() : prompt.text}<ChatImageGallery images={prompt.images} /></div>;
}

function clipboardFiles(clipboard: DataTransfer): File[] {
  if (clipboard.files.length > 0) return Array.from(clipboard.files);
  return Array.from(clipboard.items).filter((item) => item.kind === "file")
    .map((item) => item.getAsFile()).filter((file) => file !== null);
}

function attachmentError({ error, file, t }: { error: unknown; file: File; t: ReturnType<typeof useT> }): string {
  if (error instanceof AttachmentTooLargeError) return error.message;
  const failure = userFailure(error);
  const reason = failure.cause ?? failure.detail;
  return reason ? t("{name} could not be attached: {reason}", { name: file.name, reason })
    : t("{name} could not be attached", { name: file.name });
}

function AttachmentChip({ file, normalized, disabled, remove }: { file: File; normalized: Promise<File>; disabled: boolean; remove: () => void }) {
  const t = useT();
  const [preview, setPreview] = useState("");
  useEffect(() => {
    let url: string | null = null;
    let mounted = true;
    void normalized.then((image) => {
      if (!mounted || !image.type.startsWith("image/")) return;
      url = URL.createObjectURL(image);
      setPreview(url);
    }, () => { setPreview(""); });
    return () => {
      mounted = false;
      if (url !== null) URL.revokeObjectURL(url);
    };
  }, [normalized]);

  return <div className="next-chat-attachment">
    {preview ? <img src={preview} alt={file.name} onError={() => setPreview("")} /> :
      <span title={file.name}><FileText aria-hidden="true" />{file.name}</span>}
    <button type="button" disabled={disabled} aria-label={t("Remove {file}", { file: file.name })} onClick={remove}>
      <X aria-hidden="true" />
    </button>
  </div>;
}

export function echoedMessages({ rows, pending, consumed = [] }: {
  rows: readonly ChatRow[]; pending: readonly Pending[]; consumed?: readonly number[] | undefined;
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
