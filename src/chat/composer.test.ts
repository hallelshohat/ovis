import { expect, test } from "bun:test";
import { echoedMessages } from "./Composer.tsx";
import type { ChatRow } from "./store.ts";

test("one transcript echo cannot settle two identical sends", () => {
  const rows: ChatRow[] = [{ id: 1, turn: { role: "user", ts: null, parts: [{ kind: "text", text: "same" }] } }];
  const pending = [{ id: "first", text: "same", from: 0, state: "sending" }, { id: "second", text: "same", from: 0, state: "sending" }] as const;
  expect([...echoedMessages({ rows, pending }).keys()]).toEqual(["first"]);
});

test("an old, failed or held send cannot consume a new echo", () => {
  const rows: ChatRow[] = [{ id: 2, turn: { role: "user", ts: null, parts: [{ kind: "text", text: "same" }] } }];
  const pending = [{ id: "old", text: "same", from: 2, state: "sent" }, { id: "failed", text: "same", from: 0, state: "failed" },
    { id: "held", text: "same", from: 0, state: "held" }, { id: "active", text: "same", from: 0, state: "sending" }] as const;
  expect([...echoedMessages({ rows, pending }).keys()]).toEqual(["active"]);
});

test("a prepended row cannot echo a newer send, and a consumed echo stays consumed", () => {
  const turn = { role: "user", ts: null, parts: [{ kind: "text", text: "same" }] } as const;
  const rows: ChatRow[] = [{ id: 99, turn: { ...turn, parts: [...turn.parts] } }, { id: 4, turn: { ...turn, parts: [...turn.parts] } }];
  const message = { id: "send", text: "same", from: 4, state: "sending" } as const;
  expect(echoedMessages({ rows, pending: [message] }).size).toBe(0);
  expect(echoedMessages({ rows, pending: [{ ...message, from: 0 }], consumed: [99, 4] }).size).toBe(0);
});
