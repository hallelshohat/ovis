import type { ChatPage, ChatResume, ChatSpaceResolution, ChatStreamEvent, ChatTarget } from "../../shared/chat.ts";
import type { ConversationTurn } from "../../shared/protocol.ts";

const CACHE_SIZE = 16;
const DEADLINE_MS = 3_000;
type Key = ChatTarget & { machineId: string };
export type ChatKey = Key;
export type ChatRow = { id: number; turn: ConversationTurn };
type Problem = Extract<ChatStreamEvent, { kind: "problem" }>["reason"] | "timeout" | "unsupported";
type Status = "opening" | "ready" | "empty" | "unavailable" | "problem";

export type ChatSnapshot = {
  status: Status;
  space?: ChatSpaceResolution;
  problem?: Problem;
  online: boolean;
  source?: ChatPage["source"];
  historyId?: string;
  before?: string | null;
  older: "idle" | "loading" | "problem";
  rows: readonly ChatRow[];
};

type Entry = {
  snapshot: ChatSnapshot;
  order: number[];
  entities: Map<number, ChatRow>;
  anchors: Map<string | null, number>;
  listeners: Set<() => void>;
  connection?: () => void;
  olderRead?: AbortController;
  prefetch?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  revision: number;
  binding?: string;
  latest?: string | null;
  connections: number;
};
type ChatRead =
  | { space: ChatSpaceResolution; page?: ChatPage }
  | { reason: "changed" | "timeout" | "connection" | "unavailable" | "pending" };

export type ChatTransport = {
  connect: (request: { key: ChatKey; resume?: ChatResume; onEvent: (event: ChatStreamEvent) => void; onClose: (reason: "connection" | "unsupported") => void }) => () => void;
  read: (request: { key: ChatKey; binding?: string; historyId?: string; before?: string; signal: AbortSignal }) => Promise<ChatRead>;
};

const opening: ChatSnapshot = { status: "opening", online: false, rows: [], older: "idle" };

export function createChatStore(transport: ChatTransport) {
  const cache = new Map<string, Entry>();
  let nextId = 0;
  let prefetching: Entry | undefined;

  return { getSnapshot, subscribe, open, retry, loadOlder, prefetch };

  function getSnapshot(key: ChatKey): ChatSnapshot {
    return cache.get(keyOf(key))?.snapshot ?? opening;
  }

  function subscribe({ key, listener }: { key: ChatKey; listener: () => void }): () => void {
    const entry = entryFor(key);
    entry.listeners.add(listener);
    return () => { entry.listeners.delete(listener); };
  }

  function open(key: ChatKey): () => void {
    const entry = entryFor(key);
    if (++entry.connections === 1) activate({ key, entry });
    return () => {
      if (--entry.connections > 0) return;
      close(entry);
      trim();
    };
  }

  function retry(key: ChatKey): void {
    const entry = entryFor(key);
    if (!entry.connections) return;
    close(entry);
    activate({ key, entry });
  }

  async function prefetch(key: ChatKey): Promise<void> {
    if (prefetching || cache.has(keyOf(key))) return;
    const entry = entryFor(key);
    const request = new AbortController();
    prefetching = entry;
    entry.prefetch = request;
    try {
      const result = await transport.read({ key, signal: request.signal });
      if (entry.prefetch !== request || request.signal.aborted) return;
      if ("space" in result) {
        receiveBinding({ entry, space: result.space, online: false });
        if (result.page) fillPage({ entry, page: result.page });
      } else if (!entry.listeners.size) {
        cache.delete(keyOf(key));
      }
    } finally {
      if (prefetching === entry) prefetching = undefined;
      if (entry.prefetch === request) entry.prefetch = undefined;
      trim();
    }
  }

  async function loadOlder(key: ChatKey): Promise<void> {
    const entry = entryFor(key);
    const { space, historyId, before } = entry.snapshot;
    if (entry.olderRead || !before || !historyId || space?.status !== "bound") return;
    const request = new AbortController();
    entry.olderRead = request;
    show({ entry, next: { older: "loading" } });
    try {
      const result = await transport.read({ key, binding: space.binding, historyId, before, signal: request.signal });
      if (entry.olderRead !== request || request.signal.aborted || historyId !== entry.snapshot.historyId) return;
      if (!("space" in result) || result.space.status !== "bound" || !result.page || result.page.history_id !== historyId) {
        show({ entry, next: { older: "problem" } });
        return;
      }
      const rows = normalize({ entry, turns: result.page.turns });
      entry.order = [...rows, ...entry.order];
      entry.anchors.set(result.page.cursor ?? null, rows[0] ?? entry.order[0] ?? 0);
      publish({ entry, next: { before: result.page.cursor ?? null, older: "idle" } });
    } finally {
      if (entry.olderRead === request) entry.olderRead = undefined;
    }
  }

  function activate({ key, entry }: { key: ChatKey; entry: Entry }): void {
    entry.prefetch?.abort();
    entry.prefetch = undefined;
    entry.revision = 0;
    show({ entry, next: { problem: undefined, online: false, status: entry.snapshot.rows.length ? "ready" : "opening" } });
    let active = true;
    const { binding, latest, snapshot: { historyId } } = entry;
    const resume = binding && historyId && latest !== undefined ? { binding, historyId, cursor: latest } : undefined;
    const disconnect = transport.connect({
      key, resume,
      onEvent: (event) => { if (active) receive({ entry, event }); },
      onClose: (reason) => {
        if (!active) return;
        clearTimeout(entry.timer);
        show({ entry, next: { status: "problem", problem: reason, online: false } });
      },
    });
    entry.connection = () => { active = false; disconnect(); };
    entry.timer = setTimeout(() => {
      show({ entry, next: { status: "problem", problem: entry.snapshot.problem ?? "timeout", online: false } });
    }, DEADLINE_MS);
  }

  function receive({ entry, event }: { entry: Entry; event: ChatStreamEvent }): void {
    if (event.kind === "binding") {
      receiveBinding({ entry, space: event.space, online: true });
      return;
    }
    if (event.kind === "problem") {
      if (entry.snapshot.status === "unavailable") return;
      show({ entry, next: { status: entry.snapshot.rows.length ? "problem" : entry.snapshot.status, online: false, problem: event.reason } });
      return;
    }
    const current = entry.snapshot.space;
    if (current?.status !== "bound" || current.binding !== event.binding || event.revision <= entry.revision) return;
    entry.revision = event.revision;
    clearTimeout(entry.timer);
    fillPage({ entry, ...event });
  }

  function receiveBinding({ entry, space, online }: { entry: Entry; space: ChatSpaceResolution; online: boolean }): void {
    const changed = space.status === "bound" && entry.binding !== undefined && entry.binding !== space.binding;
    if (space.status === "bound") entry.binding = space.binding;
    if (changed || space.status === "no_agent" || space.status === "workspace_missing" || space.status === "link_changed") {
      clearPage(entry);
      entry.snapshot = { ...entry.snapshot, historyId: undefined, before: undefined, older: "idle" };
    }
    if (space.status !== "bound") {
      clearTimeout(entry.timer);
      publish({ entry, next: { space, online: false, status: space.status === "no_agent" ? "empty" : "unavailable" } });
      return;
    }
    publish({ entry, next: { space, online: online && entry.snapshot.online && !changed, ...(changed ? { status: "opening" as const, historyId: undefined, before: undefined } : {}) } });
  }

  function fillPage({ entry, page, replaceFrom, gap = [], reuse = 0 }: { entry: Entry; page: ChatPage; replaceFrom?: string | null; gap?: ConversationTurn[]; reuse?: number }): void {
    const cursor = page.cursor ?? null;
    const generationChanged = entry.snapshot.historyId !== page.history_id;
    if (generationChanged) clearPage(entry);
    entry.latest = cursor;
    const anchor = replaceFrom === undefined ? cursor : replaceFrom;
    const anchorId = entry.anchors.get(anchor);
    const at = anchorId === undefined ? -1 : entry.order.indexOf(anchorId);
    const old = at < 0 ? [] : entry.order.slice(at);
    const before = at < 0 ? cursor : entry.snapshot.before;
    if (at < 0) {
      entry.anchors.clear();
      entry.entities.clear();
    }
    const turns = [...gap, ...page.turns];
    const retained = old.slice(0, reuse);
    const rows = [...retained, ...normalize({ entry, turns, previous: old.slice(reuse) })];
    for (const id of old) if (!rows.includes(id)) entry.entities.delete(id);
    entry.order = at < 0 ? rows : [...entry.order.slice(0, at), ...rows];
    if (rows[0] !== undefined) entry.anchors.set(anchor, rows[0]);
    const newest = rows[gap.length];
    if (newest !== undefined) entry.anchors.set(cursor, newest);
    publish({ entry, next: {
      status: "ready", online: true, problem: undefined, source: page.source, historyId: page.history_id,
      before, older: generationChanged ? "idle" : entry.snapshot.older,
    } });
  }

  function normalize({ entry, turns, previous = [] }: { entry: Entry; turns: ConversationTurn[]; previous?: number[] }): number[] {
    return turns.map((turn, index) => {
      const prior = entry.entities.get(previous[index] ?? 0);
      const old = prior?.turn;
      const id = old && old.role === turn.role && old.ts === turn.ts && old.native_turn_id === turn.native_turn_id ? prior.id : ++nextId;
      if (!old || prior.id !== id || JSON.stringify(old) !== JSON.stringify(turn)) entry.entities.set(id, { id, turn });
      return id;
    });
  }

  function entryFor(key: ChatKey): Entry {
    const id = keyOf(key);
    const entry = cache.get(id) ?? { snapshot: opening, order: [], entities: new Map(), anchors: new Map(), listeners: new Set(), revision: 0, connections: 0 };
    cache.delete(id);
    cache.set(id, entry);
    return entry;
  }

  function trim(): void {
    for (const [id, entry] of cache) {
      if (cache.size <= CACHE_SIZE) return;
      if (entry.connections || entry.listeners.size || entry.prefetch) continue;
      cache.delete(id);
    }
  }
}

function clearPage(entry: Entry): void {
  entry.olderRead?.abort();
  entry.olderRead = undefined;
  entry.order = [];
  entry.latest = undefined;
  entry.anchors.clear();
  entry.entities.clear();
}

function close(entry: Entry): void {
  clearTimeout(entry.timer);
  entry.connection?.();
  entry.connection = undefined;
  entry.olderRead?.abort();
  entry.olderRead = undefined;
}

function keyOf({ machineId, workspaceId, paneId }: ChatKey): string {
  return JSON.stringify([machineId, workspaceId, paneId]);
}

function publish({ entry, next }: { entry: Entry; next: Partial<ChatSnapshot> }): void {
  const rows = entry.order.flatMap((id) => {
    const row = entry.entities.get(id);
    return row ? [row] : [];
  });
  show({ entry, next: { ...next, rows } });
}

function show({ entry, next }: { entry: Entry; next: Partial<ChatSnapshot> }): void {
  entry.snapshot = { ...entry.snapshot, ...next };
  for (const listener of entry.listeners) listener();
}
