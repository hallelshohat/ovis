import { expect, test } from "bun:test";
import type { ChatPage, ChatSpaceResolution, ChatStreamEvent } from "../../packages/protocol/chat.ts";
import { createChatStream } from "./core/chat-stream.ts";

const bound = ({ paneId = "pane", binding = "binding" }: { paneId?: string; binding?: string } = {}): ChatSpaceResolution => ({
  status: "bound", paneId, workspaceId: "w", title: "Work", agent: "codex", binding, working: true,
  board: null, progress: null, recentAt: null,
});

test("watches before reading the initial tail", async () => {
  const socket = {};
  const firstRead = Promise.withResolvers<void>();
  const began = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<ChatPage>();
  let invalidate: (() => void) | undefined;
  let text = "before send";
  const stream = createChatStream({
    resolve: async () => bound(),
    read: async () => {
      const captured = text;
      began.resolve();
      await firstRead.promise;
      return { kind: "page", version: captured, page: { source: "codex-transcript", history_id: "history",
        turns: [{ role: "assistant", ts: null, parts: [{ kind: "text", text: captured }] }] } };
    },
    watch: (_pane, changed) => { invalidate = changed; return () => {}; },
    emit: (_socket: object, event) => { if (event.kind === "page" && event.revision === 2) reply.resolve(event.page); },
  });
  try {
    await stream.open({ socket, target: { workspaceId: "w" } });
    await began.promise;
    expect(invalidate).toBeDefined();
    text = "after send";
    invalidate?.();
    firstRead.resolve();
    expect((await reply.promise).turns[0]?.parts).toEqual([{ kind: "text", text: "after send" }]);
  } finally { stream.close(socket); }
});

test("follows the transcript while the first page is pending", async () => {
  const socket = {};
  const pending = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<ChatPage>();
  let invalidate: (() => void) | undefined;
  let available = false;
  const page = { source: "codex-transcript", turns: [], history_id: "new rollout" } satisfies ChatPage;
  const stream = createChatStream({
    resolve: async () => bound(),
    read: async () => available ? { kind: "page", page, version: "1" } : { kind: "pending" },
    watch: (_pane, changed) => { invalidate = changed; return () => {}; },
    emit: (_socket: object, event) => {
      if (event.kind === "problem" && event.reason === "pending") pending.resolve();
      if (event.kind === "page") ready.resolve(event.page);
    },
  });
  try {
    await stream.open({ socket, target: { workspaceId: "w" } });
    await pending.promise;
    expect(invalidate).toBeDefined();
    available = true;
    invalidate?.();
    expect(await ready.promise).toEqual(page);
  } finally { stream.close(socket); }
});

test("relink rejects an in-flight page and releases the superseded monitor", async () => {
  const socket = {};
  const changes: ChatStreamEvent[] = [];
  const watched = new Set<string>();
  const firstRead = Promise.withResolvers<{ kind: "page"; page: ChatPage; version: string }>();
  const began = Promise.withResolvers<void>();
  const page = { source: "codex-transcript", turns: [], history_id: "native" } satisfies ChatPage;
  const stream = createChatStream({
    resolve: async ({ paneId = "p1" }) => bound({ paneId, binding: paneId }),
    read: async ({ paneId }) => {
      if (paneId === "p1") { began.resolve(); return firstRead.promise; }
      return { kind: "page", page, version: "2" };
    },
    watch: (paneId) => { watched.add(paneId); return () => { watched.delete(paneId); }; },
    emit: (_socket: object, event) => { changes.push(event); },
  });
  await stream.open({ socket, target: { workspaceId: "w", paneId: "p1" } });
  await began.promise;
  await stream.open({ socket, target: { workspaceId: "w", paneId: "p2" } });
  firstRead.resolve({ kind: "page", page, version: "1" });
  await stream.refresh(socket);
  expect(changes.filter((event) => event.kind === "page").map((event) => event.binding)).toEqual(["p2"]);
  expect([...watched]).toEqual(["p2"]);
  stream.close(socket);
  expect(watched.size).toBe(0);
});

test.each([true, false])("bounds pending and keeps verifying after the deadline (candidate: %s)", async (hasCandidate) => {
  const socket = {};
  const first = Promise.withResolvers<void>();
  const expired = Promise.withResolvers<ChatStreamEvent>();
  const ready = Promise.withResolvers<ChatStreamEvent>();
  const page = { source: "codex-transcript", history_id: "newest", turns: [] } satisfies ChatPage;
  let verified = false;
  const stream = createChatStream({
    resolve: async () => bound(),
    read: async ({ allowFallback }) => {
      if (verified) return { kind: "page", page, version: "verified" };
      if (!allowFallback) return { kind: "pending" };
      return hasCandidate
        ? { kind: "page", page: { ...page, fallback: true }, version: "fallback" }
        : { kind: "unavailable" };
    },
    watch: () => () => {},
    emit: (_socket: object, event) => {
      if (event.kind === "problem" && event.reason === "pending") first.resolve();
      if ((event.kind === "problem" && event.reason === "unavailable") || (event.kind === "page" && event.page.fallback)) expired.resolve(event);
      if (event.kind === "page" && !event.page.fallback) ready.resolve(event);
    },
  });
  try {
    await stream.open({ socket, target: { workspaceId: "w" } });
    await first.promise;
    expect(await expired.promise).toMatchObject(hasCandidate
      ? { kind: "page", page: { history_id: "newest", fallback: true } }
      : { kind: "problem", reason: "unavailable" });
    verified = true;
    await stream.refresh(socket);
    expect(await ready.promise).toMatchObject({ kind: "page", page });
  } finally { stream.close(socket); }
});

test("streams only the changed suffix and restores an existing history anchor on reconnect", async () => {
  const socket = {};
  const events: ChatStreamEvent[] = [];
  const reading = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const turn = { role: "user", ts: null, parts: [{ kind: "text", text: "stable" }] } as const;
  const first = { ...turn, parts: [...turn.parts] };
  const historyId = "history";
  let revision = 0;
  let invalidated: (() => void) | undefined;
  const stream = createChatStream({
    resolve: async () => bound(),
    read: async ({ page }) => {
      if (revision === 0) expect(page?.from).toBe("start");
      const turns: ChatPage["turns"] = [first, { role: "assistant", ts: null, parts: [{ kind: "text", text: String(++revision) }] }];
      return { kind: "page", page: { turns, source: "codex-transcript", history_id: historyId, cursor: "start" }, version: String(revision) };
    },
    watch: (_pane, changed) => { invalidated = changed; return () => {}; },
    emit: (_socket: object, event) => {
      events.push(event);
      if (event.kind === "page" && event.revision === 1) reading.resolve();
      if (event.kind === "page" && event.revision === 2) ready.resolve();
    },
  });
  await stream.open({ socket, target: { workspaceId: "w" }, resume: { binding: "binding", historyId, cursor: "start" } });
  await reading.promise;
  invalidated?.();
  await ready.promise;
  stream.close(socket);
  expect(events.at(-1)).toMatchObject({ kind: "page", replaceFrom: "start", reuse: 1, page: { turns: [{ parts: [{ text: "2" }] }] } });
});

test("a resubscribe on the same socket continues the page revision", async () => {
  const socket = {};
  const revisions: number[] = [];
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  let version = 0;
  const stream = createChatStream({
    resolve: async () => bound(),
    read: async () => ({ kind: "page", version: String(++version), page: { source: "codex-transcript", history_id: "history", cursor: "start", turns: [] } }),
    watch: () => () => {},
    emit: (_socket: object, event) => {
      if (event.kind !== "page") return;
      revisions.push(event.revision);
      (revisions.length === 1 ? first : second).resolve();
    },
  });
  try {
    await stream.open({ socket, target: { workspaceId: "w" } });
    await first.promise;
    await stream.open({ socket, target: { workspaceId: "w" }, resume: { binding: "binding", historyId: "history", cursor: "start" } });
    await second.promise;
    expect(revisions).toEqual([1, 2]);
  } finally { stream.close(socket); }
});
