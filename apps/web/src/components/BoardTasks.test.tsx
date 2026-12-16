import { afterEach, beforeEach, expect, it, mock, spyOn } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";

import type { BoardActionRequest, BoardRemoval, BoardTask } from "../../../../packages/protocol/board-tasks.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { BoardTasksDialog, useBoard } from "./BoardTasks.tsx";

let page: Page;
beforeEach(() => { page = openPage(); });
afterEach(async () => { await page.close(); mock.restore(); });

const task = (n: number, fields: Partial<BoardTask> = {}): BoardTask => ({
  id: `main/${n}`, name: `MAIN-${n}`, title: `Task ${n}`, parent: null, worktree: null, pr: null, reviewedHead: null,
  state: "idle", stage: "", kind: "", waitsFor: [], archived: false, merged: false, messages: [], ...fields,
});

async function open(tasks: BoardTask[], run: (request: BoardActionRequest) => Promise<void> = async () => {}, background: (request: BoardActionRequest, undo?: BoardActionRequest) => void = () => {}) {
  const board = { tasks, refresh: async () => {}, note: null, setNote() {}, act: run, run: background, pending: () => undefined, pendingAll: new Map() };
  await page.render(<SettingsProvider><BoardTasksDialog board={board} title="Board tasks" onClose={() => {}} /></SettingsProvider>);
  return document.body;
}

const button = (root: Element, label: string) => [...root.querySelectorAll("button")].find((node) => node.textContent === label);
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]')!;
const click = async (node: HTMLElement | undefined) => { await act(async () => node!.click()); };

it("counts an archived merge, shows the next child and messages, and collapses the stack", async () => {
  const parent = task(256, { messages: [{ at: 1, from: "MAIN-261", to: "MAIN-256", text: "Shipped" }] });
  const root = await open([
    parent,
    task(262, { parent: parent.id, waitsFor: ["MAIN-261"], pr: "https://github.com/o/r/pull/262" }),
    task(261, { parent: parent.id, state: "done", merged: true, archived: true }),
  ]);
  expect(root.textContent).toContain("1 of 2 merged, next: MAIN-262");
  expect(root.textContent).toContain("waits for MAIN-261");
  expect(root.querySelector("details")?.textContent).toContain("Messages (1)MAIN-261 → MAIN-256");
  expect(root.querySelector("a")).toMatchObject({ target: "_blank", href: "https://github.com/o/r/pull/262" });
  expect(button(root.querySelector('[data-task="main/261"]')!, "Archive task")).toBeUndefined();
  expect(button(root, "Split into stacked PRs…")).toBeUndefined();
  const toggle = root.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')!;
  await click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(document.getElementById(toggle.getAttribute("aria-controls")!)?.hidden).toBe(true);
});

it("validates two layers, keeps a refusal inline, and closes after success", async () => {
  const requests: BoardActionRequest[] = [];
  const root = await open([task(256), task(257, { state: "done" })], async (request) => {
    requests.push(request);
    if (requests.length === 1) throw new Error("The board refused this layer");
  });
  const split = [...root.querySelectorAll("button")].filter((node) => node.textContent === "Split into stacked PRs…");
  expect(split).toHaveLength(2);
  await click(split[0]);
  expect(button(root, "Create 2 tasks")?.disabled).toBe(true);
  const titles = root.querySelectorAll("input");
  const scopes = root.querySelectorAll("textarea");
  expect(titles).toHaveLength(2);
  for (const [index, title] of titles.entries()) {
    await page.type(title, ` Layer ${index + 1} `);
    await page.type(scopes[index]!, " Scope ");
  }
  const submit = () => click(button(root, "Create 2 tasks"));
  expect(button(root, "Create 2 tasks")?.disabled).toBe(false);
  await submit();
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("The board refused this layer");
  await submit();
  expect(root.querySelector("form")).toBeNull();
  expect(requests[0]).toEqual({ action: "split", id: "main/256", layers: [{ title: "Layer 1", scope: "Scope" }, { title: "Layer 2", scope: "Scope" }] });
});

const family = [
  task(256),
  task(261, { parent: "main/256", state: "working", stage: "build" }),
  task(262, { parent: "main/256", pr: "https://github.com/o/r/pull/262", stage: "review" }),
  task(263, { parent: "main/256", archived: true, merged: true, stage: "done" }),
  task(300),
];
it("lists the children and warnings and removes the full stack by default", async () => {
  const requests: BoardActionRequest[] = [];
  const root = await open(family, undefined, (request) => requests.push(request));
  await click(button(root.querySelector('[data-task="main/256"]')!, "Remove task…"));
  const words = dialog().textContent;
  for (const text of ["MAIN-261", "Task 261", "build", "MAIN-262", "MAIN-263", "archived",
    "MAIN-261 is working; its agent will stop", "MAIN-262 has an open PR", "Remove parent and its 3 children"]) {
    expect(words).toContain(text);
  }
  expect(words).not.toContain("MAIN-300");
  expect([...dialog().querySelectorAll("input")].map((radio) => radio.checked)).toEqual([true, false]);
  await click(button(dialog(), "Remove 4 tasks"));
  expect(requests).toEqual([{ action: "clear", id: "main/256", children: ["main/261", "main/262", "main/263"] }]);
  expect(dialog()).toBeNull();
});

it("can remove the parent only", async () => {
  const requests: BoardActionRequest[] = [];
  const root = await open(family, undefined, (request) => requests.push(request));
  await click(button(root.querySelector('[data-task="main/256"]')!, "Remove task…"));
  await click(dialog().querySelectorAll("input")[1]);
  await click(button(dialog(), "Remove"));
  expect(requests).toEqual([{ action: "clear", id: "main/256" }]);
});

it("archives only live children and offers Undo for the same tasks", async () => {
  const requests: (BoardActionRequest | undefined)[] = [];
  const root = await open(family, undefined, (request, undo) => requests.push(request, undo));
  await click(button(root.querySelector('[data-task="main/256"]')!, "Archive task…"));
  const words = dialog().textContent;
  expect(words).toContain("MAIN-261");
  expect(words).toContain("MAIN-262");
  expect(words).not.toContain("MAIN-263");
  expect(words).toContain("MAIN-261 is working; its agent will stop");
  expect(words).toContain("Archive parent and its 2 children");
  await click(button(dialog(), "Archive 3 tasks"));
  const scope = { id: "main/256", children: ["main/261", "main/262"] };
  expect(requests).toEqual([{ action: "archive", ...scope }, { action: "restore", ...scope }]);
  expect(dialog()).toBeNull();
});

it("shows stop warnings only for the group archive choice", async () => {
  const requests: (BoardActionRequest | undefined)[] = [];
  const merging = task(261, { parent: "main/256", state: "working", stage: "merging" });
  const parent = task(256, { state: "working", stage: "working" });
  const working = task(262, { parent: parent.id, state: "working", stage: "working" });
  const root = await open([parent, merging, working], undefined, (request, undo) => requests.push(request, undo));
  await click(button(root.querySelector('[data-task="main/256"]')!, "Archive task…"));
  const group = dialog().textContent;
  expect(group).toContain("MAIN-256 is working; its agent will stop");
  expect(group).toContain("MAIN-262 is working; its agent will stop");
  expect(group).not.toContain("MAIN-261 is working; its agent will stop");
  await click(dialog().querySelectorAll("input")[1]);
  expect(dialog().textContent).not.toContain("its agent will stop");
  await click(button(dialog(), "Archive"));
  expect(requests).toEqual([{ action: "archive", id: "main/256" }, { action: "restore", id: "main/256" }]);
});

it("keeps one-click archive and plain remove for a task without children", async () => {
  const requests: BoardActionRequest[] = [];
  const root = await open(family, undefined, (request) => requests.push(request));
  const loneTask = root.querySelector('[data-task="main/300"]')!;
  await click(button(loneTask, "Archive task"));
  expect(requests).toEqual([{ action: "archive", id: "main/300" }]);
  await click(button(loneTask, "Remove task…"));
  expect(dialog().querySelectorAll("input")).toHaveLength(0);
});

let board: ReturnType<typeof useBoard>;
function Probe() {
  board = useBoard();
  return null;
}

/** the host's list: `removals` for each read in turn, the last one repeated */
async function listing(reads: BoardRemoval[][]) {
  let count = 0;
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => {
    const removals = reads[Math.min(count++, reads.length - 1)]!;
    return Response.json({ tasks: [task(5, { id: "ovis/5" })], removals });
  }, { preconnect: globalThis.fetch.preconnect }));
  await page.render(<SettingsProvider><Probe /></SettingsProvider>);
  return { reads: () => count };
}
const removal = (fields: Partial<BoardRemoval>): BoardRemoval => ({ id: "ovis/5", name: "OVS-5", state: "removing", message: "", at: 1, ...fields });
const refresh = () => act(async () => { await board.refresh(); });

it("greys a task the host is removing, even after a reload", async () => {
  await listing([[removal({})], []]);
  await refresh();
  expect(board.pending("ovis/5")?.word).toBe("Removing…");
  await refresh();
  expect(board.pending("ovis/5")).toBeUndefined();
});

it("shows each finished removal once", async () => {
  const failed = removal({ id: "ovis/6", state: "failed", message: "OVS-6 could not be removed: worktree locked", at: 2 });
  await listing([[failed]]);
  await refresh();
  expect(board.note).toEqual({ message: "OVS-6 could not be removed: worktree locked", failed: true });
  await act(async () => board.setNote(null));
  await refresh();
  expect(board.note).toBeNull();
});

it("polls every 2 s while a removal runs", async () => {
  const running = await listing([[removal({ id: "ovis/7" })], [removal({ id: "ovis/7" })], []]);
  await refresh();
  expect(running.reads()).toBe(1);
  await act(async () => { await Bun.sleep(2_100); });
  expect(running.reads()).toBe(2);
  await act(async () => { await Bun.sleep(2_100); });
  expect(running.reads()).toBe(3);
  // nothing under way: no more reads
  await act(async () => { await Bun.sleep(2_100); });
  expect(running.reads()).toBe(3);
}, 10_000);
