import { afterEach, beforeEach, expect, it } from "bun:test";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";

import type { BoardActionRequest, BoardTask } from "../../shared/board-tasks.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { BoardTasksDialog } from "./BoardTasks.tsx";

const globals = new Map(["window", "document", "navigator", "HTMLElement", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"].map(
  (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)],
));
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
  const events = new EventTarget();
  const listen = { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) };
  const style = { setProperty() {}, removeProperty() {}, getPropertyValue: () => "" };
  const page = {
    IS_REACT_ACT_ENVIRONMENT: true,
    HTMLElement: class {},
    navigator: { languages: ["en"] },
    window: { ...listen, matchMedia: () => ({ ...listen, matches: false }) },
    document: { ...listen, activeElement: null, body: { nodeType: 1, children: [], createNodeMock: () => null }, documentElement: { dataset: {}, style }, querySelector: () => null },
    getComputedStyle: () => style,
  };
  for (const [key, value] of Object.entries(page)) Object.defineProperty(globalThis, key, { configurable: true, value });
});

afterEach(async () => {
  await act(async () => { renderer?.unmount(); });
  renderer = undefined;
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

const task = (n: number, fields: Partial<BoardTask> = {}): BoardTask => ({
  id: `main/${n}`, name: `MAIN-${n}`, title: `Task ${n}`, parent: null, worktree: null, pr: null, reviewedHead: null,
  state: "idle", stage: "", kind: "", waitsFor: [], archived: false, merged: false, messages: [], ...fields,
});

async function open(tasks: BoardTask[], run: (request: BoardActionRequest) => Promise<void> = async () => {}) {
  const board = { tasks, refresh: async () => {}, note: null, setNote() {}, act: run, run() {}, pending: () => undefined, pendingAll: new Map() };
  await act(async () => { renderer = create(<SettingsProvider><BoardTasksDialog board={board} title="Board tasks" onClose={() => {}} /></SettingsProvider>); });
  return renderer!.root;
}

const shown = (node: ReactTestInstance | string): string => typeof node === "string" ? node : node.children.map(shown).join("");
const button = (root: ReactTestInstance, label: string) => root.findAllByType("button").find((node) => shown(node) === label);

it("counts an archived merge, shows the next child and messages, and collapses the stack", async () => {
  const parent = task(256, { messages: [{ at: 1, from: "MAIN-261", to: "MAIN-256", text: "Shipped" }] });
  const root = await open([
    parent,
    task(262, { parent: parent.id, waitsFor: ["MAIN-261"], pr: "https://github.com/o/r/pull/262" }),
    task(261, { parent: parent.id, state: "done", merged: true, archived: true }),
  ]);
  expect(shown(root)).toContain("1 of 2 merged, next: MAIN-262");
  expect(shown(root)).toContain("waits for MAIN-261");
  expect(shown(root.findByType("details"))).toContain("Messages (1)MAIN-261 → MAIN-256");
  expect(root.findByType("a").props).toMatchObject({ target: "_blank", href: "https://github.com/o/r/pull/262" });
  expect(button(root.findByProps({ "data-task": "main/261" }), "Archive task")).toBeUndefined();
  expect(button(root, "Split into stacked PRs…")).toBeUndefined();
  const toggle = root.findAllByType("button").find((node) => node.props["aria-expanded"] === true)!;
  await act(async () => { toggle.props.onClick(); });
  expect(toggle.props["aria-expanded"]).toBe(false);
  expect(root.findByProps({ id: toggle.props["aria-controls"] }).props.hidden).toBe(true);
});

it("validates two layers, keeps a refusal inline, and closes after success", async () => {
  const requests: BoardActionRequest[] = [];
  const root = await open([task(256), task(257, { state: "done" })], async (request) => {
    requests.push(request);
    if (requests.length === 1) throw new Error("The board refused this layer");
  });
  const split = root.findAllByType("button").filter((node) => shown(node) === "Split into stacked PRs…");
  expect(split).toHaveLength(1);
  await act(async () => { split[0]!.props.onClick(); });
  expect(button(root, "Create 2 tasks")?.props.disabled).toBe(true);
  const titles = root.findAllByType("input");
  const scopes = root.findAllByType("textarea");
  expect(titles).toHaveLength(2);
  await act(async () => {
    for (const [index, title] of titles.entries()) {
      title.props.onChange({ currentTarget: { value: ` Layer ${index + 1} ` } });
      scopes[index]!.props.onChange({ currentTarget: { value: " Scope " } });
    }
  });
  expect(button(root, "Create 2 tasks")?.props.disabled).toBe(false);
  const submit = () => root.findByType("form").props.onSubmit({ preventDefault() {} });
  await act(async () => { await submit(); });
  expect(shown(root.findByProps({ role: "alert" }))).toContain("The board refused this layer");
  await act(async () => { await submit(); });
  expect(root.findAllByType("form")).toHaveLength(0);
  expect(requests[0]).toEqual({ action: "split", id: "main/256", layers: [{ title: "Layer 1", scope: "Scope" }, { title: "Layer 2", scope: "Scope" }] });
});
