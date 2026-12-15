import { afterEach, describe, expect, it } from "bun:test";
import { claudeGeneration, forgetAbsentClaudePanes, observeClaude } from "./claude-generation.ts";

describe("observeClaude", () => {
  afterEach(() => forgetAbsentClaudePanes([]));

  it("keeps the selection when one read of the same Claude finds no session", () => {
    const p = "gen-unreadable";
    const a = observeClaude(p)(1, "s");
    expect(observeClaude(p)(1, null)).toBeNull();
    expect(claudeGeneration(p)).toBeUndefined();
    expect(observeClaude(p)(1, "s")?.selection).toBe(a!.selection);
  });

  it("starts a new selection when the session changed across the failed read", () => {
    const p = "gen-switch";
    const a = observeClaude(p)(1, "s");
    observeClaude(p)(1, null);
    const b = observeClaude(p)(1, "t");
    expect(b?.selection).not.toBe(a!.selection);
    expect(observeClaude(p)(1, "s")?.selection).not.toBe(a!.selection);
  });

  it("starts a new selection for another process with the same session", () => {
    const p = "gen-pid";
    const a = observeClaude(p)(1, "s");
    observeClaude(p)(undefined, null);
    expect(observeClaude(p)(2, "s")?.selection).not.toBe(a!.selection);
  });

  it("forgets the selection when the pane leaves the snapshot", () => {
    const p = "gen-sweep";
    const a = observeClaude(p)(1, "s");
    forgetAbsentClaudePanes([]);
    expect(observeClaude(p)(1, "s")?.selection).not.toBe(a!.selection);
  });
});
