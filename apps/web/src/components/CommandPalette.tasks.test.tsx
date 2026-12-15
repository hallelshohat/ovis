import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";

import type { BoardTask } from "../../../../packages/protocol/board-tasks.ts";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { PaneInfo, SessionSnapshot, WorkspaceInfo } from "../../../../packages/protocol/protocol.ts";
import type { AppActions } from "../lib/actions.ts";
import { AppLayoutContext, appLayoutOf } from "../lib/machineContext.tsx";
import { SettingsProvider } from "../lib/settings.ts";
import { CommandPalette } from "./CommandPalette.tsx";

const task = (id: string, name: string, title: string, worktree: string | null): BoardTask => ({
  id, name, title, worktree, parent: null, waitsFor: [], merged: false, archived: false, messages: [], state: "working", stage: "", kind: "", pr: null, reviewedHead: null,
});
const tasks = [task("main/344", "MAIN-344", "Improve CI caching", "/wt/main-344"), task("ovis/344", "OVS-344", "Fix sidebar", null)];
const workspace: WorkspaceInfo = { workspace_id: "w1", label: "main-344", active_tab_id: "t1", number: 1, tab_count: 1, pane_count: 2, focused: false, agent_status: "idle", worktree: { repo_key: "r", repo_name: "r", repo_root: "/r", checkout_path: "/wt/main-344", is_linked_worktree: true } };
const pane = (id: string, agent: string | null): PaneInfo => ({ pane_id: id, workspace_id: "w1", tab_id: "t1", terminal_id: `${id}:term`, revision: 1, focused: false, agent_status: "idle", agent });
const snapshot: SessionSnapshot = {
  protocol: 22, version: "test", agents: [], workspaces: [workspace], layouts: [],
  tabs: [{ tab_id: "t1", workspace_id: "w1", label: "", number: 1, pane_count: 2, focused: true, agent_status: "idle" }],
  panes: [pane("p-shell", null), pane("p-agent", "claude")],
};
const machines: Machine[] = [{ id: "local", name: "Host", kind: "local", enabled: true, state: "connected", error: null, snapshot }];
const actions = new Proxy({ splitPane: null, zoomPane: null, enableNotifications: null, openFiles: null, reopenPanel: null, lock: null, openLocalPage: null, closeTab: null }, { get: (own, key) => key in own ? own[key as keyof typeof own] : () => {} }) as unknown as AppActions;

describe("the command palette's board tasks", () => {
  let page: Page;
  let htmlElement: PropertyDescriptor | undefined;
  let fetched: ReturnType<typeof spyOn>;

  beforeEach(() => {
    page = openPage("http://localhost:7317/");
    Object.defineProperty(page.window, "matchMedia", { configurable: true, value: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
    htmlElement = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
    Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: page.window.HTMLElement });
    fetched = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: string | URL | Request) =>
      (typeof input === "string" ? input : input instanceof URL ? input.href : input.url).includes("board/tasks") ? Response.json({ tasks }) : Response.json({ plugins: [] }), globalThis.fetch));
  });

  afterEach(async () => {
    fetched.mockRestore();
    await page.close();
    if (htmlElement) Object.defineProperty(globalThis, "HTMLElement", htmlElement);
    else Reflect.deleteProperty(globalThis, "HTMLElement");
  });

  async function open(initialQuery: string, onSelect: (machineId: string, paneId: string) => void = () => {}, onClose: () => void = () => {}): Promise<void> {
    await page.render(null);
    await page.render(createElement(SettingsProvider, null, createElement(AppLayoutContext.Provider, { value: appLayoutOf({ version: "0.9.5", protocol: 22 }) },
      createElement(CommandPalette, { open: true, initialQuery, onClose, machines, onSelect, snapshot, online: true, selectedPaneId: null, view: "chat", actions }))));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  }
  const taskRows = () => [...document.querySelectorAll('[data-section="tasks"] [role="option"]')].map((row) => row.textContent);

  it("lists a task by its number first, with ID, title and state, and Enter jumps to its agent", async () => {
    const selected: [string, string][] = [];
    let closed = 0;
    await open("344", (machineId, paneId) => selected.push([machineId, paneId]), () => { closed += 1; });
    expect(taskRows()).toEqual(["MAIN-344Improve CI cachingWorking"]);
    expect(document.querySelector("#palette-item-0")?.getAttribute("data-task")).toBe("main/344");
    const input = document.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => { input.dispatchEvent(new page.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }) as unknown as Event); });
    expect(selected).toEqual([["local", "p-agent"]]);
    expect(closed).toBe(1);
  });

  it("finds a task by a misspelt title, and shows no tasks before typing", async () => {
    await open("Imporve CI");
    expect(taskRows()).toEqual(["MAIN-344Improve CI cachingWorking"]);
    await open("");
    expect(document.querySelector('[data-section="tasks"]')).toBeNull();
  });
});
