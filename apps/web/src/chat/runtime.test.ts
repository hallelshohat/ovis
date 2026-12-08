import { expect, test } from "bun:test";
import type { ConversationPart } from "../../../../packages/protocol/protocol.ts";
import { usesNewChat } from "./runtime.ts";
import { chatRead } from "./wire.ts";

test("Claude Code and Codex use the new Chat by default", () => {
  expect(usesNewChat({ agent: "claude", search: "" })).toBe(true);
  expect(usesNewChat({ agent: "codex", search: "?view=chat" })).toBe(true);
});

test("classic mode and other agents keep their previous Chat", () => {
  expect(usesNewChat({ agent: "codex", search: "?chat=classic" })).toBe(false);
  expect(usesNewChat({ agent: "omp", search: "" })).toBe(false);
  expect(usesNewChat({ agent: null, search: "" })).toBe(false);
});

test("the explicit preview remains available", () => {
  expect(usesNewChat({ agent: "omp", search: "?chat=next" })).toBe(true);
});

test("Chat keeps step timing and completion on loaded pages", () => {
  const parts = [
    { kind: "thinking", text: "Check the answer.", completed: true, duration_ms: 500 },
    { kind: "tool", name: "Read", summary: "file.ts", input: "file.ts", output: "", duration_ms: 1250 },
    { kind: "thinking", text: "Old reasoning without timing." },
  ] satisfies ConversationPart[];
  const response = chatRead.parse({
    space: { status: "bound", workspaceId: "w1", title: "Task", board: null, progress: null, recentAt: null,
      paneId: "w1:p1", binding: "current", agent: "codex", working: false },
    page: { source: "codex-transcript", history_id: "history", turns: [{ role: "assistant", ts: null, parts }] },
  });
  expect(response.page?.turns[0]?.parts).toEqual(parts);
});
