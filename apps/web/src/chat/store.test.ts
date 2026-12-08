import { expect, jest, test } from "bun:test";
import type { ChatPage, ChatSpaceResolution, ChatStreamEvent } from "../../../../packages/protocol/chat.ts";
import { createChatStore, type ChatKey, type ChatTransport } from "./store.ts";

const key: ChatKey = { workspaceId: "workspace", machineId: "local" };
const space = (binding: string): Extract<ChatSpaceResolution, { status: "bound" }> => ({
  status: "bound", binding, paneId: "pane", workspaceId: key.workspaceId, agent: "codex",
  title: "Workspace", board: null, progress: null, recentAt: null, working: true,
});
const page = ({ text, cursor = "older", history = "history" }: { text: string; cursor?: string | null; history?: string }): ChatPage => ({
  source: "codex-transcript", history_id: history, cursor,
  turns: [{ role: "assistant", parts: [{ kind: "text", text }], ts: "2026-11-29T10:00:00Z" }],
});

test.each(["pending", "unavailable"] as const)("shows transcript problem %s without reopening a working chat", (reason) => {
  jest.useFakeTimers();
  const attempts: Parameters<ChatTransport["connect"]>[0][] = [];
  const resubscribes: unknown[] = [];
  const store = createChatStore({
    connect: (attempt) => { attempts.push(attempt); return { close: () => {}, resubscribe: (resume) => { resubscribes.push(resume); } }; },
    read: async () => ({ reason }),
  });
  const close = store.open(key);
  try {
    store.setAgentWorking({ key, working: true });
    attempts[0]?.onEvent({ kind: "binding", space: space("one") });
    attempts[0]?.onEvent({ kind: "problem", reason });
    expect(store.getSnapshot(key).status).toBe(reason === "pending" ? "opening" : "problem");
    jest.advanceTimersByTime(60_000);
    expect(attempts).toHaveLength(1);
    expect(store.getSnapshot(key)).toMatchObject({ status: "problem", problem: reason, reconnecting: false, online: false });

    attempts[0]?.onClose("connection");
    jest.advanceTimersByTime(250);
    expect(store.getSnapshot(key).reconnecting).toBe(true);
    attempts[1]?.onEvent({ kind: "binding", space: space("one") });
    attempts[1]?.onEvent({ kind: "problem", reason });
    expect(store.getSnapshot(key).reconnecting).toBe(false);
    store.setAgentWorking({ key, working: false });
    store.setAgentWorking({ key, working: true });
    jest.advanceTimersByTime(60_000);
    expect(attempts).toHaveLength(2);
    expect(store.getSnapshot(key)).toMatchObject({ status: "problem", problem: reason, reconnecting: false });
    attempts[1]?.onEvent({ kind: "page", page: page({ text: "late transcript" }), binding: "one", revision: 1 });
    expect(store.getSnapshot(key)).toMatchObject({ status: "ready", online: true, problem: undefined });

    attempts[1]?.onEvent({ kind: "problem", reason });
    expect(store.getSnapshot(key).status).toBe("problem");
    store.retry(key);
    expect(attempts).toHaveLength(3);
    attempts[2]?.onEvent({ kind: "binding", space: space("one") });
    attempts[2]?.onEvent({ kind: "problem", reason });
    jest.advanceTimersByTime(3_000);
    attempts[2]?.onEvent({ kind: "binding", space: space("two") });
    expect(store.getSnapshot(key).problem).toBeUndefined();
    jest.advanceTimersByTime(4_250);
    expect(attempts).toHaveLength(3);
    expect(resubscribes).toEqual([undefined]);
  } finally {
    close();
    jest.useRealTimers();
  }
});

test("tries again without a saved cursor and clears the provisional state on verification", () => {
  const attempts: Parameters<ChatTransport["connect"]>[0][] = [];
  const store = createChatStore({
    connect: (attempt) => { attempts.push(attempt); return { close: () => {}, resubscribe: () => {} }; },
    read: async () => ({ reason: "pending" }),
  });
  const close = store.open(key);
  try {
    attempts[0]?.onEvent({ kind: "binding", space: space("one") });
    const candidate = page({ text: "latest" });
    attempts[0]?.onEvent({ kind: "page", page: { ...candidate, fallback: true }, binding: "one", revision: 1 });
    expect(attempts[0]?.resume).toBeUndefined();
    store.retry(key);
    expect(attempts[1]?.resume).toBeUndefined();
    expect(store.getSnapshot(key)).toMatchObject({ status: "ready", fallback: true, online: false });
    attempts[1]?.onEvent({ kind: "binding", space: space("one") });
    attempts[1]?.onEvent({ kind: "page", page: candidate, binding: "one", revision: 1 });
    expect(store.getSnapshot(key)).toMatchObject({ status: "ready", fallback: undefined, online: true });
  } finally { close(); }
});

test("resumes after a disconnect without losing rows or accepting retired frames", () => {
  jest.useFakeTimers();
  const attempts: Parameters<ChatTransport["connect"]>[0][] = [];
  const store = createChatStore({
    connect: (attempt) => { attempts.push(attempt); return { close: () => {}, resubscribe: () => {} }; },
    read: async () => ({ reason: "pending" }),
  });
  const close = store.open(key);
  try {
    attempts[0]?.onEvent({ kind: "binding", space: space("one") });
    attempts[0]?.onEvent({ kind: "page", page: page({ text: "existing" }), binding: "one", revision: 1 });
    const rows = store.getSnapshot(key).rows;
    attempts[0]?.onClose("connection");
    expect(store.getSnapshot(key)).toMatchObject({ online: false, reconnecting: true, rows });
    jest.advanceTimersByTime(250);
    expect(attempts[1]?.resume).toEqual({ binding: "one", historyId: "history", cursor: "older" });
    attempts[0]?.onEvent({ kind: "page", page: page({ text: "retired" }), binding: "one", revision: 2 });
    expect(store.getSnapshot(key).rows).toBe(rows);
    attempts[1]?.onEvent({ kind: "binding", space: space("one") });
    attempts[1]?.onEvent({ kind: "page", page: page({ text: "after reconnect" }), binding: "one", revision: 1 });
    expect(store.getSnapshot(key)).toMatchObject({ online: true, reconnecting: false, rows: [{ turn: { parts: [{ text: "after reconnect" }] } }] });
    attempts[1]?.onClose("unsupported");
    jest.advanceTimersByTime(10_000);
    expect(attempts).toHaveLength(2);
  } finally {
    close();
    jest.useRealTimers();
  }
});

test("resyncs a quiet busy chat once on its open socket until transcript activity or a new turn", () => {
  jest.useFakeTimers();
  const attempts: Parameters<ChatTransport["connect"]>[0][] = [];
  const resubscribes: unknown[] = [];
  const store = createChatStore({
    connect: (attempt) => { attempts.push(attempt); return { close: () => {}, resubscribe: (resume) => { resubscribes.push(resume); } }; },
    read: async () => ({ reason: "pending" }),
  });
  let close: (() => void) | undefined = store.open(key);
  const sendPage = ({ revision, text = "latest" }: { revision: number; text?: string }) => attempts[0]?.onEvent({
    kind: "page", page: page({ text }), binding: "one", revision,
  });
  try {
    attempts[0]?.onEvent({ kind: "binding", space: { ...space("one"), working: false } });
    sendPage({ revision: 1 });
    jest.advanceTimersByTime(8_000);
    attempts[0]?.onEvent({ kind: "binding", space: { ...space("one"), blocked: true } });
    jest.advanceTimersByTime(8_000);
    expect(resubscribes).toHaveLength(0);
    store.setAgentWorking({ key, working: true });
    jest.advanceTimersByTime(4_000);
    expect(attempts).toHaveLength(1);
    expect(resubscribes).toEqual([{ binding: "one", historyId: "history", cursor: "older" }]);
    expect(store.getSnapshot(key)).toMatchObject({ online: true, reconnecting: false });
    attempts[0]?.onEvent({ kind: "binding", space: { ...space("one"), working: false } });
    sendPage({ revision: 2 });
    jest.advanceTimersByTime(8_000);
    expect(resubscribes).toHaveLength(1);
    sendPage({ revision: 3, text: "new agent event" });
    jest.advanceTimersByTime(4_250);
    expect(resubscribes).toHaveLength(2);
    expect(attempts).toHaveLength(1);
    attempts[0]?.onClose("connection");
    close();
    close = undefined;
    jest.advanceTimersByTime(10_000);
    expect(attempts).toHaveLength(1);
    expect(resubscribes).toHaveLength(2);
  } finally {
    close?.();
    jest.useRealTimers();
  }
});

test("switching back paints the cache and ignores a late page from a replaced connection", () => {
  const listeners: ((event: ChatStreamEvent) => void)[] = [];
  const store = createChatStore({
    connect: ({ onEvent }) => { listeners.push(onEvent); return { close: () => {}, resubscribe: () => {} }; },
    read: async () => ({ reason: "pending" }),
  });
  const close = store.open(key);
  listeners[0]?.({ kind: "binding", space: space("one") });
  listeners[0]?.({ kind: "page", page: page({ text: "ready" }), binding: "one", revision: 1 });
  const first = store.getSnapshot(key).rows[0];
  close();

  const closeAgain = store.open(key);
  expect(store.getSnapshot(key).rows[0]).toBe(first);
  listeners[0]?.({ kind: "page", page: page({ text: "late" }), binding: "one", revision: 2 });
  expect(store.getSnapshot(key).rows[0]).toBe(first);
  listeners[1]?.({ kind: "binding", space: space("two") });
  expect(store.getSnapshot(key).rows).toEqual([]);
  closeAgain();
});

test("prepends a page without replacing the visible row and drops an obsolete revision", async () => {
  const listeners: ((event: ChatStreamEvent) => void)[] = [];
  const transport: ChatTransport = {
    connect: ({ onEvent }) => { listeners.push(onEvent); return { close: () => {}, resubscribe: () => {} }; },
    read: async () => ({ space: space("one"), page: page({ text: "first", cursor: null }) }),
  };
  const store = createChatStore(transport);
  const close = store.open(key);
  listeners[0]?.({ kind: "binding", space: space("one") });
  listeners[0]?.({ kind: "page", page: page({ text: "latest" }), binding: "one", revision: 2 });
  const latest = store.getSnapshot(key).rows[0];
  await store.loadOlder(key);
  expect(store.getSnapshot(key).before).toBeNull();
  expect(store.getSnapshot(key).rows[1]).toBe(latest);
  listeners[0]?.({ kind: "page", page: page({ text: "late" }), binding: "one", revision: 1 });
  expect(store.getSnapshot(key).rows[1]).toBe(latest);
  close();
});

test("filling a live gap retains messages already paged above the replaced anchor", async () => {
  const listeners: ((event: ChatStreamEvent) => void)[] = [];
  const store = createChatStore({
    connect: ({ onEvent }) => { listeners.push(onEvent); return { close: () => {}, resubscribe: () => {} }; },
    read: async () => ({ space: space("one"), page: page({ text: "first", cursor: null }) }),
  });
  const close = store.open(key);
  listeners[0]?.({ kind: "binding", space: space("one") });
  listeners[0]?.({ kind: "page", page: page({ text: "second" }), binding: "one", revision: 1 });
  await store.loadOlder(key);
  const [first, second] = store.getSnapshot(key).rows;
  listeners[0]?.({ kind: "page", page: page({ text: "third", cursor: "newer" }), gap: page({ text: "second" }).turns,
    replaceFrom: "older", binding: "one", revision: 2 });
  expect(store.getSnapshot(key).rows[0]).toBe(first);
  expect(store.getSnapshot(key).rows[1]).toBe(second);
  expect(store.getSnapshot(key).rows).toHaveLength(3);
  close();
});

test("an unchanged stream prefix retains its normalized rows", () => {
  let emit: ((event: ChatStreamEvent) => void) | undefined;
  const store = createChatStore({
    connect: ({ onEvent }) => { emit = onEvent; return { close: () => {}, resubscribe: () => {} }; },
    read: async () => ({ reason: "pending" }),
  });
  const close = store.open(key);
  emit?.({ kind: "binding", space: space("one") });
  emit?.({ kind: "page", page: page({ text: "stable" }), binding: "one", revision: 1 });
  const stable = store.getSnapshot(key).rows[0];
  emit?.({ kind: "page", page: page({ text: "new suffix" }), binding: "one", revision: 2, replaceFrom: "older", reuse: 1 });
  expect(store.getSnapshot(key).rows[0]).toBe(stable);
  expect(store.getSnapshot(key).rows).toHaveLength(2);
  close();
});

test("a working chat waits for a slow first page on the socket it has", () => {
  jest.useFakeTimers();
  const attempts: Parameters<ChatTransport["connect"]>[0][] = [];
  const store = createChatStore({
    connect: (attempt) => { attempts.push(attempt); return { close: () => {}, resubscribe: () => {} }; },
    read: async () => ({ reason: "pending" }),
  });
  const close = store.open(key);
  try {
    store.setAgentWorking({ key, working: true });
    attempts[0]?.onEvent({ kind: "binding", space: space("one") });
    jest.advanceTimersByTime(10_000);
    expect(attempts).toHaveLength(1);
    expect(store.getSnapshot(key)).toMatchObject({ status: "opening", reconnecting: false });
    attempts[0]?.onEvent({ kind: "page", page: page({ text: "slow" }), binding: "one", revision: 1 });
    expect(store.getSnapshot(key)).toMatchObject({ status: "ready", online: true, reconnecting: false });
  } finally {
    close();
    jest.useRealTimers();
  }
});
