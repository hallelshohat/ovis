import { CHAT_PENDING_TIMEOUT_MS, type ChatPage, type ChatResume, type ChatSpaceResolution, type ChatStreamEvent, type ChatTarget } from "../../../packages/protocol/chat.ts";
import type { readChatPage } from "../chat-space.ts";
import type { ConversationPage } from "../panes/conversation.ts";

const MAX_CATCHUP_PAGES = 8;
const REBIND_MS = 1_500;
const PENDING_RETRY_MS = 160;
const INITIAL_RETRIES = 2;
type BoundSpace = Extract<ChatSpaceResolution, { status: "bound" }>;
type Read = ReturnType<typeof readChatPage>;
type Watch = (paneId: string, changed: () => void) => () => void;
type Reader = (request: { paneId: string; binding?: string | undefined; page?: ConversationPage | undefined; allowFallback?: boolean | undefined }) => Read;

type Subscription = {
  target: ChatTarget;
  resume?: ChatResume | undefined;
  space?: ChatSpaceResolution | undefined;
  unwatch?: () => void;
  checking?: Promise<void> | undefined;
  reading?: object | undefined;
  retry?: ReturnType<typeof setTimeout> | undefined;
  retries: number;
  pendingUntil?: number | undefined;
  dirty: boolean;
  revision: number;
  tail?: { cursor: string | null; historyId: string; version: string; turns: ChatPage["turns"]; fallback?: true | undefined } | undefined;
  problem?: string | undefined;
};

export function createChatStream<Socket>({ resolve, read, watch, emit }: {
  resolve: (target: ChatTarget) => Promise<ChatSpaceResolution>;
  read: Reader;
  watch: Watch;
  emit: (socket: Socket, event: ChatStreamEvent) => void;
}) {
  const subscriptions = new Map<Socket, Subscription>();
  let timer: ReturnType<typeof setInterval> | undefined;

  return { open, close, refresh, verify, stop };

  function open({ socket, target, resume }: { socket: Socket; target: ChatTarget; resume?: ChatResume | undefined }): Promise<void> {
    // the client drops a page whose revision is not above the last one it took, so a resubscribe goes on counting
    const revision = subscriptions.get(socket)?.revision ?? 0;
    close(socket);
    subscriptions.set(socket, { target, resume, dirty: true, revision, retries: 0 });
    if (!timer) {
      timer = setInterval(() => { for (const client of subscriptions.keys()) void refresh(client); }, REBIND_MS);
      timer.unref();
    }
    return refresh(socket);
  }

  function close(socket: Socket): void {
    const sub = subscriptions.get(socket);
    sub?.unwatch?.();
    clearTimeout(sub?.retry);
    subscriptions.delete(socket);
    if (subscriptions.size > 0) return;
    clearInterval(timer);
    timer = undefined;
  }

  function stop(): void {
    for (const socket of subscriptions.keys()) close(socket);
  }

  function refresh(socket: Socket): Promise<void> {
    const sub = subscriptions.get(socket);
    if (!sub) return Promise.resolve();
    sub.checking ??= check({ socket, sub }).finally(() => { sub.checking = undefined; });
    return sub.checking;
  }

  async function verify({ socket, binding }: { socket: Socket; binding: string }): Promise<BoundSpace | null> {
    const sub = subscriptions.get(socket);
    if (!sub || sub.space?.status !== "bound" || sub.space.binding !== binding) return null;
    await refresh(socket);
    const space = sub.space;
    return subscriptions.get(socket) === sub && space?.status === "bound" && space.binding === binding ? space : null;
  }

  async function check({ socket, sub }: { socket: Socket; sub: Subscription }): Promise<void> {
    try {
      const space = await resolve(sub.target);
      if (subscriptions.get(socket) !== sub) return;
      updateBinding({ socket, sub, space });
      if (space.status === "bound" && (!sub.tail?.version || sub.tail.fallback || sub.problem)) scheduleRead({ socket, sub });
    } catch {
      if (subscriptions.get(socket) !== sub) return;
      if (sub.space) updateBinding({ socket, sub, space: { ...sub.space, status: "board_unavailable" } });
      report({ socket, sub, reason: "connection" });
    }
  }

  function updateBinding({ socket, sub, space }: { socket: Socket; sub: Subscription; space: ChatSpaceResolution }): void {
    const previous = sub.space;
    sub.space = space;
    if (JSON.stringify(previous) === JSON.stringify(space)) return;
    emit(socket, { kind: "binding", space });
    if (space.status === "bound" && previous?.status === "bound" && space.binding === previous.binding) return;
    sub.unwatch?.();
    delete sub.unwatch;
    clearTimeout(sub.retry);
    sub.retry = undefined;
    sub.retries = 0;
    sub.pendingUntil = undefined;
    sub.reading = undefined;
    const resume = sub.resume;
    sub.tail = space.status === "bound" && resume?.binding === space.binding
      ? { historyId: resume.historyId, cursor: resume.cursor, version: "", turns: [] }
      : undefined;
    sub.resume = undefined;
    sub.problem = undefined;
    if (space.status === "bound") {
      sub.unwatch = watch(space.paneId, () => {
        if (sub.unwatch) scheduleRead({ socket, sub });
      });
    }
  }

  function scheduleRead({ socket, sub }: { socket: Socket; sub: Subscription }): void {
    sub.dirty = true;
    const space = sub.space;
    if (space?.status !== "bound" || sub.reading || subscriptions.get(socket) !== sub) return;
    const token = {};
    sub.reading = token;
    sub.dirty = false;
    void publishPage({ socket, sub, space, token }).finally(() => {
      if (sub.reading !== token || subscriptions.get(socket) !== sub) return;
      sub.reading = undefined;
      if (sub.dirty) scheduleRead({ socket, sub });
    });
  }

  async function publishPage({ socket, sub, space, token }: { socket: Socket; sub: Subscription; space: BoundSpace; token: object }): Promise<void> {
    const stillCurrent = () => subscriptions.get(socket) === sub && sub.reading === token;
    try {
      const previous = sub.tail;
      const started = Date.now();
      const request = { paneId: space.paneId, binding: space.binding, allowFallback: sub.pendingUntil !== undefined && started >= sub.pendingUntil };
      let response = await read({ ...request, page: previous ? { history_id: previous.historyId, from: previous.cursor ?? undefined } : undefined });
      if (response.kind === "changed") response = await read(request);
      if (!stillCurrent()) return;
      if (response.kind !== "page") {
        const pending = response.kind === "pending" && !request.allowFallback;
        report({ socket, sub, reason: pending ? "pending" : "unavailable" });
        if (pending && !sub.retry) {
          sub.pendingUntil ??= started + CHAT_PENDING_TIMEOUT_MS;
          const remaining = Math.max(0, sub.pendingUntil - Date.now());
          const delay = sub.retries++ < INITIAL_RETRIES ? Math.min(PENDING_RETRY_MS, remaining) : remaining;
          sub.retry = setTimeout(() => { sub.retry = undefined; scheduleRead({ socket, sub }); }, delay);
        }
        return;
      }
      if (!response.page.history_id) { report({ socket, sub, reason: "unavailable" }); return; }
      if (!response.page.fallback) {
        sub.pendingUntil = undefined;
        sub.retries = 0;
      }
      if (previous?.version === response.version && !sub.problem) return;
      let gap: ChatPage["turns"] | null = null;
      if (previous?.historyId === response.page.history_id) gap = await catchUp({ read, paneId: space.paneId, binding: space.binding, previous: previous.cursor, latest: response.page });
      if (!stillCurrent()) return;
      const cursor = response.page.cursor ?? null;
      const reuse = previous?.cursor === cursor && previous.historyId === response.page.history_id
        ? equalPrefix({ before: previous.turns, after: response.page.turns })
        : 0;
      sub.tail = { cursor, historyId: response.page.history_id, version: response.version, turns: response.page.turns, fallback: response.page.fallback };
      sub.problem = undefined;
      clearTimeout(sub.retry);
      sub.retry = undefined;
      emit(socket, {
        kind: "page", binding: space.binding, revision: ++sub.revision,
        page: reuse > 0 ? { ...response.page, turns: response.page.turns.slice(reuse) } : response.page,
        ...(reuse > 0 ? { reuse } : {}),
        ...(gap && previous ? { replaceFrom: previous.cursor, gap } : {}),
      });
    } catch {
      if (stillCurrent()) report({ socket, sub, reason: "connection" });
    }
  }

  function report({ socket, sub, reason }: { socket: Socket; sub: Subscription; reason: Extract<ChatStreamEvent, { kind: "problem" }>["reason"] }): void {
    if (sub.problem === reason) return;
    sub.problem = reason;
    emit(socket, { kind: "problem", reason });
  }
}

async function catchUp({ read, paneId, binding, previous, latest }: {
  read: Reader; paneId: string; binding: string; previous: string | null; latest: ChatPage;
}): Promise<ChatPage["turns"] | null> {
  let cursor = latest.cursor ?? null;
  const historyId = latest.history_id;
  const slices: ChatPage["turns"][] = [];
  for (let count = 0; cursor !== previous && cursor && count < MAX_CATCHUP_PAGES; count += 1) {
    const before = cursor;
    const result = await read({ paneId, binding, allowFallback: latest.fallback, page: { before, since: previous ?? undefined, history_id: historyId } });
    if (result.kind !== "page" || result.page.history_id !== historyId) return null;
    cursor = result.page.cursor ?? null;
    if (cursor === before) return null;
    slices.push(result.page.turns);
  }
  return cursor === previous ? slices.reverse().flat() : null;
}

function equalPrefix({ before, after }: { before: ChatPage["turns"]; after: ChatPage["turns"] }): number {
  const length = Math.min(before.length, after.length);
  let count = 0;
  while (count < length && JSON.stringify(before[count]) === JSON.stringify(after[count])) count += 1;
  return count;
}
