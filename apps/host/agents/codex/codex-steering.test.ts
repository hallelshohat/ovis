import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { agySteeringPending, codexComposer, codexSteeringPending, interruptCodexSteering, type CodexSteeringContext } from "./codex-steering.ts";

const hint = "Messages to be submitted after next tool call (press esc to interrupt and send immediately)";
const frame = (header = hint, composer = "› Ask Codex to do anything") => `› earlier input\n• Working (2s • esc to interrupt)\n• ${header}\n  ↳ send this now\n${composer}\n  gpt-6.1 default · /workspace\n`;
const recorded169 = readFileSync(new URL("../../fixtures/codex-chat-parity/0.169.0-steering-wrapped-footer.txt", import.meta.url), "utf8");
const recordedMessage = "CONFIRM_BACKGROUND: acknowledge this marker and keep waiting.";

describe("Codex's live steering buffer", () => {
  it("recognizes the recorded empty composer when the model footer wraps its thread title", () => {
    expect(codexComposer(recorded169)?.empty).toBe(true);
    expect(codexSteeringPending(recorded169, recordedMessage)).toBe(true);
  });

  it("ignores background command and tip rows before the native steering header", () => {
    const screen = frame().replace(`• ${hint}`, `  └ sleep 180\n  └ Tip: Use /rename to rename your threads.\n\n• ${hint}`);
    expect(codexSteeringPending(screen, "send this now")).toBe(true);
    expect(codexSteeringPending(screen.replace(`\n• ${hint}`, `\n    • ${hint}`), "send this now")).toBe(false);
  });

  it("recognizes a recorded narrow pane's wrapped hint, truncated multiline input and four-row footer", () => {
    const screen = readFileSync(new URL("../../fixtures/codex-chat-parity/0.169.0-steering-narrow.txt", import.meta.url), "utf8");
    const text = "CONFIRM_NARROW: acknowledge both lines and continue waiting for the original command.\nThis second line includes enough words to wrap across a narrow terminal, with exact punctuation: [a] (b) and c.";
    expect(codexComposer(screen)?.empty).toBe(true);
    expect(codexSteeringPending(screen, text)).toBe(true);
    expect(codexSteeringPending(screen, "a different message")).toBe(false);
  });

  it("never treats a draft or a new screen as a wrapped footer", () => {
    for (const draft of ["› unsent draft", "›\n  unsent second line", "›\n  gpt-6.1 high · a draft\n  still a draft"]) {
      expect(codexSteeringPending(recorded169.replace("› Ask Codex to do anything", draft), recordedMessage)).toBe(false);
    }
    expect(codexSteeringPending(`${recorded169}\n  Select Model and Effort\n  enter select · esc back\n`, recordedMessage)).toBe(false);
    expect(codexSteeringPending(recorded169.replace("\n  input test", "\n\n  Select Model and Effort"), recordedMessage)).toBe(false);
    expect(codexSteeringPending(recorded169.replace("› Ask Codex to do anything\n\n", "›\n  an unsent draft\n\n"), recordedMessage)).toBe(false);
    expect(codexSteeringPending(recorded169.replace("  input test", "  too many\n  footer\n  continuation\n  rows"), recordedMessage)).toBe(false);
  });
  it("recognizes the native pending-steering panel beside an empty composer", () => {
    expect(codexSteeringPending(frame(), "send this now")).toBe(true);
    expect(codexSteeringPending(frame(hint, "›"), "send this now")).toBe(true);
  });

  it("recognizes a narrow pane's wrapped native hint", () => {
    expect(codexSteeringPending(frame("Messages to be submitted after next tool\ncall (press esc to interrupt and send\nimmediately)"), "send this now")).toBe(true);
  });

  for (const elapsed of ["1m 12s", "1h 2m 3s", "2m"]) it(`recognizes a working turn lasting ${elapsed}`, () => {
    expect(codexSteeringPending(frame().replace("2s • esc", `${elapsed} • esc`), "send this now")).toBe(true);
  });

  for (const [name, screen] of [
    ["quoted hint", `› explain this\n${hint}\n• Working (2s • esc to interrupt)\n› Ask Codex to do anything\n`],
    ["old panel above a newer turn", `${frame()}\n• Working (3s • esc to interrupt)\n› Ask Codex to do anything\n`],
    ["native next-turn queue", frame("Queued follow-up inputs")],
    ["nonempty composer", frame(hint, "› unsent user draft")],
    ["missing pending message", frame().replace("  ↳ send this now\n", "")],
    ["no native working status", frame().replace("• Working (2s • esc to interrupt)\n", "")],
    ["another open UI after the composer", `${frame()}Select Model and Effort\nenter select · esc back\n`],
  ]) it(`does not authorize Escape from ${name}`, () => {
    expect(codexSteeringPending(screen!, "send this now")).toBe(false);
  });
  // Codex 0.162.1, read from a live pane: the shortcuts hint under the composer, a wrapped entry,
  // a multi-line one, and a long one cut with a "…" row
  const live = (entries: string) => `› first task\n• Working (13s • esc to interrupt)\n• ${hint}\n${entries}› Ask Codex to do anything\n  gpt-5.1 default · /tmp/work · ⠇\n  ← for agents · ? for shortcuts                                    ⚠ 1 warning · f2 to view\n`;
  const long = `LLLL ${Array.from({ length: 120 }, (_, i) => `w${i}`).join(" ")}`;

  it("recognizes Codex 0.162's panel above its shortcuts hint", () => {
    expect(codexSteeringPending(live("  ↳ send this now\n"), "send this now")).toBe(true);
  });

  it("recognizes the panel above Codex 0.164's Fast-mode footer", () => {
    const fast = live("  ↳ send this now\n").replace("  gpt-5.1 default · /tmp/work · ⠇", "  gpt-6.1 high fast · ~/work · Fix the flaky test · Main [default]");
    expect(codexSteeringPending(fast, "send this now")).toBe(true);
    expect(codexSteeringPending(fast.replace("high fast ·", "high faster ·"), "send this now")).toBe(false);
  });

  it("matches the submitted message however Codex wrapped or cut it", () => {
    expect(codexSteeringPending(live("  ↳ older entry\n  ↳ second message that wraps around\n    the narrow pane\n"), "second message that wraps around the narrow pane")).toBe(true);
    expect(codexSteeringPending(live("  ↳ line one\n    line two\n"), "line one\nline two")).toBe(true);
    expect(codexSteeringPending(live(`  ↳ LLLL w0 w1 w2\n    w3 w4 w5\n    …\n`), long)).toBe(true);
  });

  it("reads a message whose own second line starts with the arrow", () => {
    // Codex indents continuation rows two deeper than the entry's arrow; an arrow there is text
    expect(codexSteeringPending(live("  ↳ explain\n    ↳ send this now\n"), "explain\n↳ send this now")).toBe(true);
    expect(codexSteeringPending(live("  ↳ explain\n    ↳ send this now\n"), "send this now")).toBe(false);
  });

  it("compares only the steering section's last entry, not a later section's", () => {
    const sections = "  ↳ older steer\n• Messages to be submitted at end of turn\n  ↳ send this now\n";
    expect(codexSteeringPending(live(sections), "send this now")).toBe(false);
    expect(codexSteeringPending(live("  ↳ send this now\n• Messages to be submitted at end of turn\n  ↳ queued for later\n"), "send this now")).toBe(true);
  });

  it("takes a trailing ellipsis for a cut only on its own row", () => {
    expect(codexSteeringPending(live("  ↳ wait…\n"), "wait for tests")).toBe(false);
    expect(codexSteeringPending(live("  ↳ wait…\n"), "wait…")).toBe(true);
    expect(codexSteeringPending(live("  ↳ …\n"), "anything")).toBe(false);
  });

  for (const [name, entries, text] of [
    ["an entry that was already waiting", "  ↳ older entry\n", "send this now"],
    ["an older entry above the newest one", "  ↳ send this now\n  ↳ typed in the terminal\n", "send this now"],
    ["a cut entry of another message", "  ↳ LLLL w0 w1 w9\n    …\n", long],
    ["an empty message", "  ↳ older entry\n", " "],
  ]) it(`does not take ${name} for the submitted message`, () => {
    expect(codexSteeringPending(live(entries!), text!)).toBe(false);
    // and without the shortcuts hint, as Codex 0.161 drew it
    expect(codexSteeringPending(live(entries!).replace(/\n.*for shortcuts.*\n$/, "\n"), text!)).toBe(false);
  });
});

// agy 1.x as drawn on a 52-column pane: a queued message is cut to one row, the hint on the last one only
const BAR = "─".repeat(52);
const agy = (queued: string[]) => `● Running (sleep 15; echo two) (ctrl+o to expand)\n⣷  Running command...\n${queued.join("\n")}\n${BAR}\n>\n${BAR}\n  Press up to edit queued messages\n`;
const working: CodexSteeringContext = { agent: "codex", working: true, screen: "• Working (2s • esc to interrupt)\n› send this now\n" };
const pending = { ...working, screen: frame() };
function fixture(contexts: CodexSteeringContext[] = [pending]) {
  let now = 0; let reads = 0;
  const effects: string[] = [];
  const io = {
    read: async () => contexts[Math.min(reads++, contexts.length - 1)]!,
    press: async (key: string, fresh: () => boolean) => { effects.push(fresh() ? key : `${key} withheld`); },
    restarting: () => { effects.push("restart gate"); },
    now: () => now,
    wait: async (ms: number) => { now += ms; },
  };
  return { io, effects, elapsed: () => now, reads: () => reads, advance: (ms: number) => { now += ms; } };
}

const agyWorking = { agent: "agy", working: true, screen: agy(["▸ send this now (alt+m to send immediately)"]) };

describe("agy's queued messages", () => {
  it("recognizes the message just queued, whole or cut, as the last row above the input box", () => {
    expect(agySteeringPending(agyWorking.screen, "send this now")).toBe(true);
    expect(agySteeringPending(agy(["▸ Now run `sleep 40; echo five` as one tool call,...", "▸ LONGSTEER this is a... (alt+m to send immediately)"]),
      "LONGSTEER this is a deliberately long queued message")).toBe(true);
    // a message that is an ellipsis itself, shown whole
    expect(agySteeringPending(agy(["▸ ... (alt+m to send immediately)"]), "...")).toBe(true);
  });

  for (const [name, screen] of [
    ["another message", agy(["▸ something else (alt+m to send immediately)"])],
    ["an earlier message under this one", agy(["▸ send this now", "▸ something else (alt+m to send immediately)"])],
    ["a hint quoted in the transcript", `▸ send this now (alt+m to send immediately)\nmore output\n${BAR}\n>\n${BAR}\n`],
    ["no queue", agy(["▸ Thought for 8s, 146 tokens"])],
    // cut to nothing on a narrow pane: it could be any message, an earlier one too
    ["a row cut to its dots alone", agy(["▸ ... (alt+m to send immediately)"])],
    ["a row cut to its ellipsis alone", agy(["▸ … (alt+m to send immediately)"])],
    // alt+m is agy's "send with the opposite Queued Messages setting": it would send a draft in the box at once too
    ["a draft in the input box", agy(["▸ send this now (alt+m to send immediately)"]).replace("\n>\n", "\n> half a thought\n")],
    ["a draft over two rows", agy(["▸ send this now (alt+m to send immediately)"]).replace("\n>\n", "\n> half\n  a thought\n")],
    ["a picker's row in place of the input box", agy(["▸ send this now (alt+m to send immediately)"]).replace("\n>\n", "\n> Yes, I trust this folder\n")],
  ] as const) it(`ignores ${name}`, () => expect(agySteeringPending(screen, "send this now")).toBe(false));

  it("sends it now with alt+m, joining the turn at work rather than restarting it", async () => {
    const f = fixture([agyWorking]); await interruptCodexSteering(true, "send this now", agyWorking, f.io);
    expect(f.effects).toEqual(["alt+m"]);
  });

  // taken straight away, or queued in a row drawn where it is not read (agy's subagent rows above its prompt box): no key,
  // and the send is not told as sent now while agy still works
  it("presses no key and says not sent now when agy still works with no queued row of the message shown", async () => {
    const f = fixture([{ ...agyWorking, screen: agy(["● Thought for 2s"]) }]);
    expect(await interruptCodexSteering(true, "send this now", agyWorking, f.io)).toBe("queued");
    expect(f.effects).toEqual([]); expect(f.elapsed()).toBeGreaterThanOrEqual(1500);
  });

  it("never presses alt+m for an ordinary Send or one Codex's panel would take", async () => {
    const f = fixture([agyWorking]); await interruptCodexSteering(false, "send this now", agyWorking, f.io);
    const codex = fixture([agyWorking]);
    await expect(interruptCodexSteering(true, "send this now", working, codex.io)).rejects.toThrow("not confirmed");
    expect(f.effects).toEqual([]);
    expect(codex.effects).toEqual([]);
  });

  // an agent's name is whatever its pane reports (agent-identity.ts reportedAgent): one that names an Object property is no agent here
  for (const agent of ["constructor", "toString", "__proto__"]) it(`presses nothing, and fails nothing, for an agent named ${agent}`, async () => {
    const f = fixture([{ ...agyWorking, agent }]);
    await interruptCodexSteering(true, "send this now", { ...agyWorking, agent }, f.io);
    expect(f.effects).toEqual([]);
  });
});
