import { z } from "zod";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { claudeInputBoxView, claudeRewindOpen, claudeScrolledSuffixMatches } from "../agents/claude/claude-input.ts";
import { paneGet, paneRead } from "../herdr/client.ts";
import { inputController, inputLedger, ovisWriter } from "../terminal/input-ledger.ts";
import type { SourceTask } from "./source.ts";

/**
 * The board types a task's start prompt into Claude Code and presses Enter. A Claude still starting can keep the
 * text and drop the Enter, and the board then takes the prompt on screen as delivered, so the task sits "working"
 * with its prompt unsent. This watch presses that Enter once: only for the board's own newest typed text, left
 * unchanged in the box while the agent is idle and nothing else of Ovis wrote to the pane.
 */
export const UNSENT_TICK_MS = 10_000;
export const UNSENT_SKIP_LOG_MS = 60_000;
export const UNSENT_STILL_MS = 20_000;
export const UNSENT_MIN_AGE_MS = 15_000;
export const UNSENT_MAX_AGE_MS = 6 * 60 * 60_000;
const HEAD_CHARS = 40;
const PLANNER_END = "This task starts with a plan (your rules say how): write the plan and stop. Change nothing yet.";
const SAID_TAIL_BYTES = 64 * 1024;

export interface UnsentInput {
  task: { id: string; stage: string; agent: string | null; pane: string | null; terminal: string | null; description: string | null };
  said: { at: number; head: string } | null;
  pane: { terminal_id: string; agent_status: string } | null;
  screen: string | null;
  now: number;
}

/** Text compared as the board does: no whitespace, quotes or backslashes, which wraps and escapes change. */
const flat = (text: string) => text.replace(/[\s"'\\]/g, "");

function canSubmit(status: string, age: number): boolean {
  return (status === "idle" || status === "done") && age >= UNSENT_MIN_AGE_MS && age <= UNSENT_MAX_AGE_MS;
}

/** A long start prompt can scroll its head away, leaving the end of the task description visible. */
export function unsentBoardPrompt(input: UnsentInput): string | null {
  if (!input.said || !input.pane || !canSubmit(input.pane.agent_status, input.now - input.said.at)) return null;
  return matchBox(input, input.screen === null ? null : claudeInputBoxView(input.screen));
}

function matchBox({ task, said, pane, screen, now }: UnsentInput, view: ReturnType<typeof claudeInputBoxView>): string | null {
  if (task.stage !== "working" || task.agent !== "claude" || !task.pane || !said || !pane || screen === null) return null;
  if (pane.terminal_id !== task.terminal) return null;
  const age = now - said.at;
  if (age < 0 || age > UNSENT_MAX_AGE_MS) return null;
  if (!view?.content || view.hiddenBelow || claudeRewindOpen(screen)) return null;
  const box = view.content;
  if (view.startsAtPrompt) {
    const head = flat(said.head).slice(0, HEAD_CHARS);
    return head && flat(box.slice(1)).startsWith(head) ? box : null;
  }
  if (!said.head.startsWith(`Work board task ${task.id}, role: planner.`) || !task.description) return null;
  if (flat(box).length < HEAD_CHARS + flat(PLANNER_END).length) return null;
  const expected = `${task.description.trimEnd()}\n\n${PLANNER_END}`;
  // The task line and title each occupy at least one row followed by a blank line.
  return claudeScrolledSuffixMatches(screen, expected, 4) ? box : null;
}

const saidLine = z.object({ by: z.string(), at: z.number(), head: z.string(), typed: z.boolean().optional() });

/** The newest said-by entry when it is the board's typed text: anything newer by someone else means it was not left alone. */
export async function boardTypedSaid(dataDir: string, id: string): Promise<{ at: number; head: string } | null> {
  const lines = (await tail(join(dataDir, "tasks", id, "said-by.jsonl"))).split("\n").filter(Boolean);
  for (let index = lines.length - 1; index >= 0; index--) {
    let raw: unknown;
    try { raw = JSON.parse(lines[index]!); } catch { continue; } // no-smell: A torn or foreign line is skipped.
    const entry = saidLine.safeParse(raw);
    if (!entry.success) continue;
    return entry.data.by === "board" && entry.data.typed === true ? { at: entry.data.at, head: entry.data.head } : null;
  }
  return null;
}

async function tail(path: string): Promise<string> {
  const file = await open(path, "r").catch(() => null);
  if (!file) return "";
  try {
    const { size } = await file.stat();
    const length = Math.min(size, SAID_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    return buffer.toString("utf8");
  } finally {
    await file.close();
  }
}

type Candidate = Pick<SourceTask, "id" | "stage" | "agent" | "pane" | "terminal" | "description">;

export function createUnsentStartWatch({ dataDir, read, now = Date.now, tickMs = UNSENT_TICK_MS }: {
  dataDir: string;
  read: () => Promise<{ tasks: Candidate[] }>;
  now?: () => number;
  tickMs?: number;
}) {
  const seen = new Map<string, { key: number; pane: string; mark: number; hasRead: boolean; match?: { box: string; hiddenAbove: string | null; since: number | null } }>();
  const retired = new Map<string, number>();
  const logged = new Set<string>();
  let running = false;

  // Losing continuity ends this attempt. A pause cannot make an edited draft safe again.
  function retire(id: string) {
    const last = seen.get(id);
    if (!last) return;
    retired.set(id, last.key);
    seen.delete(id);
  }

  async function look(task: Candidate, said: { at: number; head: string }) {
    const pane = await paneGet(task.pane!);
    const screen = (await paneRead({ paneId: task.pane!, source: "detection", format: "text" })).text;
    const view = claudeInputBoxView(screen);
    const box = matchBox({ task, said, pane, screen, now: now() }, view);
    const rows = view && !view.empty ? view.content.split("\n").length : 0;
    return { box, status: pane.agent_status, rows, hiddenAbove: view?.hiddenAbove ?? null };
  }

  async function check(task: Candidate): Promise<void> {
    if (task.stage !== "working" || task.agent !== "claude" || !task.pane) { retire(task.id); return; }
    const said = await boardTypedSaid(dataDir, task.id);
    if (seen.get(task.id)?.key !== said?.at) retire(task.id);
    if (!said || said.at <= (retired.get(task.id) ?? 0)) return;
    // Track writes from the first read, even while the box is empty or the prompt is too young.
    const pane = task.pane;
    let observation = seen.get(task.id);
    if (!observation) {
      observation = { key: said.at, pane, mark: inputLedger.mark(pane), hasRead: false };
      seen.set(task.id, observation);
    }
    const { mark, match } = observation;
    const unchanged = () => inputLedger.mark(pane) === mark;
    if (observation.pane !== pane || !unchanged()) {
      retire(task.id);
      return;
    }
    const { box, status, rows, hiddenAbove } = await look(task, said);
    observation.hasRead = true;
    const time = now();
    const eligible = canSubmit(status, time - said.at);
    if (box === null || !eligible) {
      const key = `${task.id}@${said.at}`;
      if (rows > 0 && (box === null || time - said.at >= UNSENT_SKIP_LOG_MS) && !logged.has(key)) {
        logged.add(key);
        console.info(`board: ${task.id}'s box holds text the unsent start watch does not press (agent ${status}, ${rows} row${rows === 1 ? "" : "s"})`);
      }
    }
    if (box === null) {
      // A mismatching row can scroll out of sight before the first match.
      if (match || rows > 0) retire(task.id);
      return;
    }
    // An edit above the visible suffix can change only Claude's hidden row count.
    const sameBox = (other: { box: string | null; hiddenAbove: string | null }) =>
      other.box === box && other.hiddenAbove === hiddenAbove;
    if (match && (!sameBox(match) || (match.since !== null && !eligible))) {
      retire(task.id);
      return;
    }
    // Even a busy pane can reveal an edit before the stillness timer starts.
    if (match?.since == null) {
      observation.match = { box, hiddenAbove, since: eligible ? time : null };
      return;
    }
    if (time - match.since < UNSENT_STILL_MS) return;
    retire(task.id);
    await inputController.sendKeys(ovisWriter("board"), pane, ["Enter"], {
      guard: unchanged,
      confirm: async () => {
        const current = await look(task, said);
        return canSubmit(current.status, now() - said.at) && sameBox(current);
      },
    });
    console.info(`board: pressed Enter for ${task.id}'s unsent start prompt`);
  }

  async function tick(): Promise<void> {
    if (running) return;
    running = true;
    try {
      const { tasks } = await read();
      const ids = new Set(tasks.map(task => task.id));
      for (const id of seen.keys()) if (!ids.has(id)) retire(id);
      for (const task of tasks) {
        await check(task).catch((error: unknown) => {
          // Before the first screen, retry with the original pane and typing mark.
          if (seen.get(task.id)?.hasRead) retire(task.id);
          console.warn(`board: unsent start check for ${task.id} failed: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    } finally {
      running = false;
    }
  }

  const timer = setInterval(() => { void tick().catch(() => {}); }, tickMs);
  timer.unref?.();
  console.info(`board: unsent start watch on (${dataDir}, every ${tickMs / 1000}s)`);
  return { tick, stop: () => clearInterval(timer) };
}
