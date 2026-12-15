import { expect, test } from "bun:test";
import { usesNewChat } from "./runtime.ts";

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
