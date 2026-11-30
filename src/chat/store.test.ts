import { expect, test } from "bun:test";
import type { ChatPage, ChatSpaceResolution, ChatStreamEvent } from "../../shared/chat.ts";
import { createChatStore, type ChatKey, type ChatTransport } from "./store.ts";

const key: ChatKey = { workspaceId: "workspace", machineId: "local" };
const space = (binding: string): ChatSpaceResolution => ({
  status: "bound", binding, paneId: "pane", workspaceId: key.workspaceId, agent: "codex",
  title: "Workspace", board: null, progress: null, recentAt: null, working: true,
});
const page = ({ text, cursor = "older", history = "history" }: { text: string; cursor?: string | null; history?: string }): ChatPage => ({
  source: "codex-transcript", history_id: history, cursor,
  turns: [{ role: "assistant", parts: [{ kind: "text", text }], ts: "2026-11-29T10:00:00Z" }],
});

test("switching back paints the cache and ignores a late page from a replaced connection", () => {
  const listeners: ((event: ChatStreamEvent) => void)[] = [];
  const store = createChatStore({
    connect: ({ onEvent }) => { listeners.push(onEvent); return () => {}; },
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
    connect: ({ onEvent }) => { listeners.push(onEvent); return () => {}; },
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
    connect: ({ onEvent }) => { listeners.push(onEvent); return () => {}; },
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
    connect: ({ onEvent }) => { emit = onEvent; return () => {}; },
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
