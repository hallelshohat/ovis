import { expect, test } from "bun:test";
import type { ChatPage, ChatSpaceResolution, ChatStreamEvent } from "../shared/chat.ts";
import { createChatStream } from "./core/chat-stream.ts";

test("relink rejects an in-flight page and releases the superseded monitor", async () => {
  const socket = {};
  const changes: ChatStreamEvent[] = [];
  const watched = new Set<string>();
  const firstRead = Promise.withResolvers<{ kind: "page"; page: ChatPage; version: string }>();
  const began = Promise.withResolvers<void>();
  const bound = (paneId: string): ChatSpaceResolution => ({
    status: "bound", paneId, workspaceId: "w", title: "Work", agent: "codex", binding: paneId, working: true,
    board: null, progress: null, recentAt: null,
  });
  const page = { source: "codex-transcript", turns: [], history_id: "native" } satisfies ChatPage;
  const stream = createChatStream({
    resolve: async ({ paneId }) => bound(paneId ?? "p1"),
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
    resolve: async () => ({ status: "bound", paneId: "pane", workspaceId: "w", title: "Work", agent: "codex", binding: "binding",
      working: true, board: null, progress: null, recentAt: null }),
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
