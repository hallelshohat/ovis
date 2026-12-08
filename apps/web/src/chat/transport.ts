import { machinePath } from "../../../../packages/protocol/machines.ts";
import type { ClientMessage } from "../../../../packages/protocol/protocol.ts";
import { getTransport } from "../lib/transport.ts";
import type { ChatResume } from "../../../../packages/protocol/chat.ts";
import type { ChatConnection, ChatTransport } from "./store.ts";
import { chatFrame, chatRead, chatReadProblem } from "./wire.ts";

const DEADLINE_MS = 3_000;
const HEARTBEAT_MS = 15_000;

export const chatTransport: ChatTransport = { connect, read };

function connect({ key, resume, onEvent, onClose }: Parameters<ChatTransport["connect"]>[0]): ChatConnection {
  const url = new URL("/ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("machine_id", key.machineId);
  url.searchParams.set("chat_stream", "1");
  const socket = getTransport().openSocket(url.toString());
  let active = true;
  let pong = 0;
  let ping = 0;
  const heartbeat = setInterval(() => {
    if (socket.readyState !== socket.OPEN) return;
    if (ping !== pong) { end("connection"); return; }
    send({ type: "ping", id: ++ping });
  }, HEARTBEAT_MS);
  socket.onmessage = ({ data }) => {
    if (!active || typeof data !== "string") return;
    const frame = chatFrame.safeParse(parseJson(data));
    if (!frame.success) return;
    const message = frame.data;
    if (message.type === "chat-event") { onEvent(message.event); return; }
    if (message.type === "pong") { pong = message.id; return; }
    if (!message.features.includes("chat-stream")) { end("unsupported"); return; }
    subscribe(resume);
  };
  socket.onclose = () => end("connection");
  socket.onerror = () => end("connection");
  return { close, resubscribe: subscribe };

  function subscribe(from: ChatResume | undefined): void {
    if (active) send({ type: "chat-subscribe", workspace_id: key.workspaceId, ...(key.paneId ? { pane_id: key.paneId } : {}), ...(from ? { resume: from } : {}) });
  }

  function send(frame: ClientMessage): void {
    if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(frame));
  }

  function end(reason: "connection" | "unsupported"): void {
    if (!active) return;
    close();
    onClose(reason);
  }

  function close(): void {
    if (!active) return;
    active = false;
    clearInterval(heartbeat);
    send({ type: "chat-unsubscribe" });
    socket.onmessage = socket.onclose = socket.onerror = null;
    socket.close(1000);
  }
}

async function read({ key, binding, historyId, before, signal }: Parameters<ChatTransport["read"]>[0]): ReturnType<ChatTransport["read"]> {
  const query = new URLSearchParams({ workspace_id: key.workspaceId });
  if (key.paneId) query.set("pane_id", key.paneId);
  if (binding) query.set("binding", binding);
  if (historyId) query.set("history_id", historyId);
  if (before) query.set("before", before);
  const deadline = new AbortController();
  const cancel = () => deadline.abort(signal.reason);
  if (signal.aborted) cancel();
  signal.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => deadline.abort(), DEADLINE_MS);
  try {
    const response = await getTransport().fetch(`${machinePath(key.machineId, "chat/space")}?${query}`, { signal: deadline.signal, cache: "no-store" });
    const body: unknown = await response.json();
    if (!response.ok) {
      const result = chatReadProblem.safeParse(body);
      return { reason: result.success ? result.data.reason : "connection" };
    }
    const result = chatRead.safeParse(body);
    return result.success ? result.data : { reason: "unavailable" };
  } catch {
    return { reason: deadline.signal.aborted ? "timeout" : "connection" };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}

function parseJson(value: string): unknown {
  try { const parsed: unknown = JSON.parse(value); return parsed; } catch { return null; }
}
