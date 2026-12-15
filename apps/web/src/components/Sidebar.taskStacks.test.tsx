import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";

import type { BoardTask } from "../../../../packages/protocol/board-tasks.ts";
import type { SessionSnapshot, WorkspaceInfo } from "../../../../packages/protocol/protocol.ts";
import type { AppActions } from "../lib/actions.ts";
import { drawnWorkspaceRows } from "../lib/adjacentTarget.ts";
import { AppLayoutContext, appLayoutOf } from "../lib/machineContext.tsx";
import { SettingsProvider } from "../lib/settings.ts";
import { sidebarFilter } from "../lib/sidebarFilter.ts";
import { SidebarFilterProvider } from "../lib/sidebarFilterContext.ts";
import { currentSidebarPins, setSidebarPins, workspacePinKey } from "../lib/sidebarPins.ts";
import { SHEET_QUERY } from "../lib/sheets.ts";
import { Sidebar } from "./Sidebar.tsx";

const TUI = appLayoutOf({ version: "0.9.5", protocol: 22 });

const workspace = (id: string, checkout_path: string, is_linked_worktree = true): WorkspaceInfo => ({
  workspace_id: id, label: id, active_tab_id: `${id}:t`, number: 1, tab_count: 1, pane_count: 1, focused: false, agent_status: "idle",
  worktree: { repo_key: "r", repo_root: "/w/main", repo_name: "r", checkout_path, is_linked_worktree },
});

const workspaces = [workspace("repo", "/w/main", false), workspace("ws300", "/w/300"), workspace("ws261", "/w/261"), workspace("ws256", "/w/256")];
const parent: BoardTask = {
  id: "main/256", name: "MAIN-256", title: "Assess harm of skipped IPv6 and prefix-list SG rules",
  parent: null, worktree: "/w/256", waitsFor: [], merged: false, archived: false,
  messages: [], state: "working", stage: "build", kind: "", pr: null, reviewedHead: null,
};
const first = { ...parent, id: "main/261", name: "MAIN-261", parent: parent.id, title: "RD-16759 1/3", worktree: "/w/261" };
const second = { ...first, id: "main/262", name: "MAIN-262", title: "RD-16759 2/3", worktree: null, waitsFor: [first.name] };
const third = { ...second, id: "main/263", name: "MAIN-263", title: "RD-16759 3/3", waitsFor: [second.name] };
const tasks = [parent, first, second, third, { ...parent, id: "main/300", name: "MAIN-300", worktree: "/w/300" }];

const roster = (workspaces: WorkspaceInfo[], blocked: string[] = []): SessionSnapshot => ({
  protocol: 22, version: "test", workspaces, layouts: [], agents: [],
  tabs: workspaces.map((w) => ({ tab_id: w.active_tab_id, workspace_id: w.workspace_id, label: w.label, number: 1, pane_count: 1, focused: false, agent_status: "idle" })),
  panes: workspaces.map((w) => ({ pane_id: `${w.workspace_id}:p`, workspace_id: w.workspace_id, tab_id: w.active_tab_id, terminal_id: `${w.workspace_id}:term`, revision: 1, focused: false,
    agent: "claude", agent_status: blocked.includes(w.workspace_id) ? "blocked" : "idle" })),
});
const actions = new Proxy({}, { get: () => () => {} }) as AppActions;

describe("task stacks in the sidebar", () => {
  const descriptors = new Map<string, PropertyDescriptor | undefined>();
  const stored = new Map<string, string>();
  let renderer: ReactTestRenderer | undefined;
  let pinsBefore: string[];
  let listed: BoardTask[] | null;
  let fetch: ReturnType<typeof spyOn> | undefined;
  let heldResponse: Promise<Response> | undefined;
  let heldAction: Promise<Response> | undefined;

  beforeEach(() => {
    for (const key of ["window", "document", "navigator", "getComputedStyle", "HTMLElement", "Element", "localStorage", "IS_REACT_ACT_ENVIRONMENT"]) descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    stored.clear();
    listed = tasks;
    heldResponse = undefined;
    heldAction = undefined;
    const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
    const events = new EventTarget();
    const matchMedia = (query: string) => ({ matches: query === SHEET_QUERY, addEventListener() {}, removeEventListener() {} });
    const define = (key: string, value: unknown) => Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    define("IS_REACT_ACT_ENVIRONMENT", true);
    define("HTMLElement", class {});
    define("Element", class {});

    define("localStorage", storage);
    define("navigator", { languages: ["en-US"], platform: "Linux" });
    define("window", { localStorage: storage, Element: class {}, matchMedia, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), requestAnimationFrame: () => 1, cancelAnimationFrame() {}, setTimeout, clearTimeout });
    define("document", { body: { nodeType: 1, children: [], createNodeMock: () => null }, visibilityState: "visible", activeElement: null, documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }, querySelector: () => null, querySelectorAll: () => [], addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) });
    define("getComputedStyle", () => ({ getPropertyValue: () => "" }));
    fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof globalThis.fetch>[0]) => {
      if (String(input) === "/api/board/tasks") {
        const held = heldResponse;
        heldResponse = undefined;
        if (held) return held;
        if (listed) return Response.json({ tasks: listed });
      }
      if (String(input) === "/api/board/action" && heldAction) return heldAction;
      return Response.json({ error: "not_found" }, { status: 404 });
    }, { preconnect: globalThis.fetch.preconnect }));
    pinsBefore = currentSidebarPins();
    setSidebarPins([]);
  });

  afterEach(async () => {
    await act(async () => renderer?.unmount());
    renderer = undefined;
    fetch?.mockRestore();
    setSidebarPins(pinsBefore);
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  async function draw({ blocked = [], query = "" }: { blocked?: string[]; query?: string } = {}) {
    const snapshot = roster(workspaces, blocked);
    const filter = sidebarFilter(query, [{ id: "local", name: "Host", snapshot }], { machineId: "local", paneId: "repo:p" }, (word) => word);
    await act(async () => {
      const view = <SettingsProvider><AppLayoutContext.Provider value={TUI}>
        <SidebarFilterProvider value={{ filter, reportBranches: () => {} }}>
          <Sidebar snapshot={snapshot} online selectedPaneId="repo:p" actions={actions} />
        </SidebarFilterProvider>
      </AppLayoutContext.Provider></SettingsProvider>;
      if (renderer) renderer.update(view);
      else renderer = create(view);
    });
  }

  const row = (id: string) => renderer!.root.findByProps({ "data-workspace": id });
  const stack = () => renderer!.root.findByProps({ className: "task-stack-children" });
  const toggle = () => renderer!.root.findByProps({ "aria-label": "Child tasks for MAIN-256" });
  const note = (node: ReturnType<typeof row>) => node.findByProps({ className: "workspace-stack-note" }).children.join("");
  const layer = (node: ReturnType<typeof row>) => node.findByProps({ className: "workspace-stack-layer" }).children.join("");

  it("nests the stack under the parent", async () => {
    await draw();
    expect(stack().parent?.children.at(-2)).toBe(row("ws256"));
    expect(stack().findByProps({ "data-workspace": "ws261" })).toBe(row("ws261"));
    expect(note(row("ws256"))).toBe("0 of 3 merged, next: MAIN-261");
    expect(layer(row("ws261"))).toBe("1/3");
    const queued = stack().findAllByProps({ className: "workspace task-stack-queued" });
    expect(queued.map((child) => [
      layer(child), child.props["data-task"], note(child), child.findByProps({ "data-status": "waiting" }).props["aria-label"],
    ])).toEqual([
      ["2/3", "main/262", "waits for MAIN-261", "waits for MAIN-261"],
      ["3/3", "main/263", "waits for MAIN-262", "waits for MAIN-262"],
    ]);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws256", "ws261"]);
  });

  it("opens the parent confirmation and marks the children pending", async () => {
    const action = Promise.withResolvers<Response>();
    heldAction = action.promise;
    await draw();
    const anchor = { isConnected: true, focus() {}, getBoundingClientRect: () => ({ left: 0, right: 0, top: 0, bottom: 0 }) };
    await act(async () => row("ws256").findByProps({ className: "sidebar-row-action row-menu-toggle" }).props.onClick({ currentTarget: anchor }));
    await act(async () => renderer!.root.findByProps({ "data-item": "board-clear" }).props.onClick());
    const question = renderer!.root.findByProps({ role: "alertdialog" });
    expect(question.findAllByType("input").map((radio) => radio.props.checked)).toEqual([true, false]);
    await act(async () => question.findByProps({ className: "btn btn-danger" }).props.onClick());
    expect(row("ws256").props["aria-busy"]).toBe(true);
    expect(row("ws261").props["aria-busy"]).toBe(true);
    expect(stack().findByProps({ "data-task": "main/262" }).props["aria-busy"]).toBe(true);

    expect(row("ws300").props["aria-busy"]).toBeUndefined();
    await act(async () => action.resolve(Response.json({ message: "Removed" })));
    expect(row("ws261").props["aria-busy"]).toBeUndefined();
  });

  it("folds the stack", async () => {
    await draw();
    await act(async () => toggle().props.onClick());
    expect(toggle().props["aria-expanded"]).toBe(false);
    expect(stack().props.hidden).toBe(true);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws256"]);
  });

  it("reveals a matching child in a folded stack and restores the fold after search", async () => {
    await draw();
    await act(async () => toggle().props.onClick());
    expect(drawnWorkspaceRows("local")).not.toContain("ws261");

    await draw({ query: "ws2" });
    expect(toggle().props["aria-expanded"]).toBe(true);
    expect(stack().props.hidden).toBe(false);
    expect(stack().findByProps({ "data-workspace": "ws261" })).toBe(row("ws261"));
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws256", "ws261"]);

    await act(async () => toggle().props.onClick());
    expect(stack().props.hidden).toBe(true);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws256"]);
    await act(async () => toggle().props.onClick());
    expect(stack().props.hidden).toBe(false);

    await draw();
    expect(toggle().props["aria-expanded"]).toBe(false);
    expect(stack().props.hidden).toBe(true);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws256"]);
  });

  it("rolls a blocked child up to the folded parent", async () => {
    await draw({ blocked: ["ws261"] });
    await act(async () => toggle().props.onClick());
    expect(row("ws256").findByProps({ className: "badge badge-blocked sidebar-status", role: "img" }).props["data-status"]).toBe("blocked");
  });

  it("preserves the original rows without the board", async () => {
    listed = null;
    await draw();
    expect(renderer!.root.findAllByProps({ className: "task-stack-children" })).toHaveLength(0);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws261", "ws256"]);
    expect(row("ws261").parent).toBe(row("ws256").parent);
  });

  it("keeps queued layers and omits a live workspace hidden by the filter", async () => {
    await draw({ query: "ws256" });
    expect(renderer!.root.findAllByProps({ "data-workspace": "ws261" })).toHaveLength(0);
    expect(stack().findAllByProps({ "data-task": first.id })).toHaveLength(0);
    expect(layer(stack().findByProps({ "data-task": second.id }))).toBe("2/3");
    expect(note(row("ws256"))).toBe("0 of 3 merged, next: MAIN-261");
  });

  it("keeps the pinned child only in Pinned", async () => {
    await draw();
    await act(async () => setSidebarPins([workspacePinKey("local", "ws261")]));
    expect(renderer!.root.findByProps({ "aria-label": "Pinned" }).findByProps({ "data-workspace": "ws261" })).toBe(row("ws261"));
    expect(stack().findAllByProps({ "data-task": first.id })).toHaveLength(0);
    expect(layer(stack().findByProps({ "data-task": third.id }))).toBe("3/3");
  });

  it("keeps the progress note when every child workspace is outside the visible group", async () => {
    listed = [parent, first];
    await draw({ query: "ws256" });
    expect(note(row("ws256"))).toBe("0 of 1 merged, next: MAIN-261");
    expect(renderer!.root.findAllByProps({ "aria-label": "Child tasks for MAIN-256" })).toHaveLength(0);
  });

  it.each(["success", "failure"])("keeps the newer progress after a stale board %s", async (stale) => {
    const held = Promise.withResolvers<Response>();
    heldResponse = held.promise;
    await draw();
    listed = [parent, { ...first, archived: true, merged: true }, second, third];
    const menu = row("ws256").findByProps({ "aria-label": "More for ws256" });
    await act(async () => menu.props.onClick({ currentTarget: { isConnected: true, focus() {} } }));
    expect(note(row("ws256"))).toBe("1 of 3 merged, next: MAIN-262");
    await act(async () => held.resolve(stale === "success" ? Response.json({ tasks }) : new Response(null, { status: 404 })));
    expect(note(row("ws256"))).toBe("1 of 3 merged, next: MAIN-262");
  });

  it("offers board actions for the live task on a checkout shared by an archived task", async () => {
    listed = [...tasks, { ...first, id: "main/250", name: "MAIN-250", archived: true, merged: true, state: "done" }];
    await draw();
    const menu = row("ws261").findByProps({ "aria-label": "More for ws261" });
    await act(async () => menu.props.onClick({ currentTarget: { isConnected: true, focus() {} } }));
    expect(renderer!.root.findAllByProps({ "data-item": "board-stop" })).toHaveLength(1);
  });
});
