import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";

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

const workspace = (id: string, checkout_path: string, is_linked_worktree = true, label = id): WorkspaceInfo => ({
  workspace_id: id, label, active_tab_id: `${id}:t`, number: 1, tab_count: 1, pane_count: 1, focused: false, agent_status: "idle",
  worktree: { repo_key: "r", repo_root: "/w/main", repo_name: "r", checkout_path, is_linked_worktree },
});

const workspaces = [workspace("repo", "/w/main", false), workspace("ws300", "/w/300"), workspace("ws261", "/w/261", true, "MAIN-261 RD-16759 1/3"), workspace("ws256", "/w/256", true, "ws256 RD-16759")];
const parent: BoardTask = {
  id: "main/256", name: "MAIN-256", title: "Assess harm of skipped IPv6 and prefix-list SG rules",
  parent: null, worktree: "/w/256", waitsFor: [], merged: false, archived: false,
  messages: [], state: "working", stage: "build", kind: "", pr: null, reviewedHead: null,
};
const first = { ...parent, id: "main/261", name: "MAIN-261", parent: parent.id, title: "RD-16759 1/3", worktree: "/w/261" };
const second = { ...first, id: "main/262", name: "MAIN-262", title: "RD-16759 2/3", worktree: null, waitsFor: [first.name] };
const third = { ...second, id: "main/263", name: "MAIN-263", title: "RD-16759 3/3", waitsFor: [second.name] };
const tasks = [parent, first, second, third, { ...parent, id: "main/300", name: "MAIN-300", worktree: "/w/300" }];

const roster = (workspaces: WorkspaceInfo[], blocked: string[], restoreError?: string): SessionSnapshot => ({
  protocol: 22, version: "test", workspaces, layouts: [], agents: [],
  tabs: workspaces.map((w) => ({ tab_id: w.active_tab_id, workspace_id: w.workspace_id, label: w.label, number: 1, pane_count: 1, focused: false, agent_status: "idle" })),
  panes: workspaces.map((w) => ({ pane_id: `${w.workspace_id}:p`, workspace_id: w.workspace_id, tab_id: w.active_tab_id, terminal_id: `${w.workspace_id}:term`, revision: 1, focused: false,
    agent: "claude", agent_status: blocked.includes(w.workspace_id) ? "blocked" : "idle",
    ...(w.workspace_id === "ws261" && restoreError ? { restore_error: restoreError } : {}) })),
});
const actions = new Proxy({}, { get: () => () => {} }) as AppActions;

describe("task stacks in the sidebar", () => {
  let page: Page;
  let pinsBefore: string[];
  let listed: BoardTask[] | null;
  let fetch: { mockRestore(): void };
  let heldResponse: Promise<Response> | undefined;
  let heldAction: Promise<Response> | undefined;

  beforeEach(() => {
    page = openPage();
    listed = tasks;
    heldResponse = undefined;
    heldAction = undefined;
    const matchMedia = page.window.matchMedia.bind(page.window);
    Object.defineProperty(page.window, "matchMedia", { value: (query: string) => {
      const media = matchMedia(query);
      Object.defineProperty(media, "matches", { value: query === SHEET_QUERY });
      return media;
    } });
    fetch = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async (input: Parameters<typeof globalThis.fetch>[0]) => {
      if (input === "/api/board/tasks") {
        const held = heldResponse;
        heldResponse = undefined;
        if (held) return held;
        if (listed) return Response.json({ tasks: listed });
      }
      if (input === "/api/board/action" && heldAction) return heldAction;
      return Response.json({ error: "not_found" }, { status: 404 });
    }, { preconnect: globalThis.fetch.preconnect }));
    pinsBefore = currentSidebarPins();
    setSidebarPins([]);
  });

  afterEach(async () => {
    await page.close();
    fetch.mockRestore();
    setSidebarPins(pinsBefore);
  });

  async function draw({ blocked = [], query = "", tokens, restoreError }: { blocked?: string[]; query?: string; tokens?: WorkspaceInfo["tokens"]; restoreError?: string } = {}) {
    const snapshot = roster(workspaces.map((w) => w.workspace_id === "ws261" && tokens ? { ...w, tokens } : w), blocked, restoreError);
    const filter = sidebarFilter(query, [{ id: "local", name: "Host", snapshot }], { machineId: "local", paneId: "repo:p" }, (word) => word);
    await page.render(
      <SettingsProvider><AppLayoutContext.Provider value={TUI}>
        <SidebarFilterProvider value={{ filter, reportBranches: () => {} }}>
          <Sidebar snapshot={snapshot} online selectedPaneId="repo:p" actions={actions} />
        </SidebarFilterProvider>
      </AppLayoutContext.Provider></SettingsProvider>,
    );
  }

  const row = (id: string) => page.one(`[data-workspace="${id}"]`);
  const stack = () => page.one(".task-stack-children");
  const toggle = () => page.one('[aria-label="Child tasks for MAIN-256"]');
  const note = (node: Element) => node.querySelector(".workspace-stack-note")?.textContent;
  const meta = (node: Element) => node.querySelector(".workspace-task-meta")?.textContent;
  const layer = (node: Element) => meta(node)?.split(" · ")[1];
  const pips = (node: Element) => [...node.querySelectorAll(".workspace-stack-pips i")].map((pip) => pip.getAttribute("data-state"));
  const openMenu = async (id: string) => { await act(async () => row(id).querySelector<HTMLElement>(".row-menu-toggle")!.click()); };

  it("nests the stack under the parent", async () => {
    await draw();
    expect(stack().previousElementSibling).toBe(row("ws256"));
    expect(stack().querySelector('[data-workspace="ws261"]')!).toBe(row("ws261"));
    expect(note(row("ws256"))).toBe("0 of 3 merged, next: MAIN-261");
    expect(pips(row("ws256"))).toEqual(["open", "waiting", "waiting"]);
    expect(row("ws261").querySelector(".workspace-name")?.textContent).toBe("RD-16759 1/3");
    expect(meta(row("ws261"))).toBe("MAIN-261 · 1/3");
    expect(row("ws256").querySelector(".workspace-name")?.textContent).toBe("ws256 RD-16759");
    const queued = [...stack().querySelectorAll(".task-stack-queued")];
    expect(queued.map((child) => [
      meta(child), child.getAttribute("data-task"), child.querySelector('[data-status="waiting"]')?.getAttribute("aria-label"),
    ])).toEqual([
      ["MAIN-262 · 2/3 · waits for MAIN-261", "main/262", "waits for MAIN-261"],
      ["MAIN-263 · 3/3 · waits for MAIN-262", "main/263", "waits for MAIN-262"],
    ]);
    expect(queued[0]!.querySelector(".sidebar-mark svg")).not.toBeNull();
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws256", "ws261"]);
  });

  it("wraps workspace and task titles instead of cutting them", async () => {
    await draw();
    expect(stack().querySelector(".task-stack-queued .workspace-name")).not.toBeNull();
    const names = [...page.container.querySelectorAll<HTMLElement>(".workspace-name")];
    expect(names.length).toBeGreaterThan(1);
    for (const name of names) {
      expect(name.className).not.toMatch(/\b(truncate|whitespace-nowrap|text-ellipsis)\b/);
      expect(name.className).toContain("wrap-anywhere");
      const header = name.closest(".workspace-header.has-meta");
      if (header) expect(header.classList.contains("flex-wrap")).toBe(true);
    }
  });

  it("keeps the full row label accessible in the two-line workspace setting", async () => {
    page.window.localStorage.setItem("ovis:settings", JSON.stringify({ sidebarRows: "two" }));
    await draw();
    const child = row("ws261");
    expect(child.querySelector(".workspace-copy.is-two-line .workspace-name")?.textContent).toBe("RD-16759 1/3");
    expect(child.querySelector(".workspace-select")?.getAttribute("aria-label")).toBe("MAIN-261 RD-16759 1/3");
    expect(meta(child)).toBe("MAIN-261 · 1/3");
  });

  it.each([
    [undefined, "MAIN-261 · 1/3 · ✓ Merged"],
    ["#42 MERGED", "MAIN-261 · 1/3"],
    ["#42 OPEN", "MAIN-261 · 1/3 · ✓ Merged"],
  ])("shortens the status with PR token %p", async (pr, expected) => {
    const board = "✓ done · Merged: https://github.com/acme-corp-inc/";
    await draw({ tokens: { board, pr } });
    const child = row("ws261");
    expect(meta(child)).toBe(expected);
    expect(child.textContent).not.toContain("https://");
    expect(child.querySelector(".workspace-select")?.getAttribute("title")).toContain(board);
  });

  it("opens the parent confirmation and marks the children pending", async () => {
    const action = Promise.withResolvers<Response>();
    heldAction = action.promise;
    await draw();
    await openMenu("ws256");
    await act(async () => document.querySelector<HTMLElement>('[data-item="board-clear"]')!.click());
    const question = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect([...question.querySelectorAll("input")].map((radio) => radio.checked)).toEqual([true, false]);
    await act(async () => question.querySelector<HTMLElement>(".btn-danger")!.click());
    expect(row("ws256").getAttribute("aria-busy")).toBe("true");
    expect(row("ws261").getAttribute("aria-busy")).toBe("true");
    expect(stack().querySelector('[data-task="main/262"]')!.getAttribute("aria-busy")).toBe("true");

    expect(row("ws300").hasAttribute("aria-busy")).toBe(false);
    await act(async () => action.resolve(Response.json({ message: "Removed" })));
    expect(row("ws261").hasAttribute("aria-busy")).toBe(false);
  });

  it("folds the stack", async () => {
    await draw();
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(stack().hidden).toBe(true);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws256"]);
  });

  it("reveals a matching child in a folded stack and restores the fold after search", async () => {
    await draw();
    await act(async () => toggle().click());
    expect(drawnWorkspaceRows("local")).not.toContain("ws261");

    await draw({ query: "RD-16759" });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(stack().hidden).toBe(false);
    expect(stack().querySelector('[data-workspace="ws261"]')!).toBe(row("ws261"));
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws256", "ws261"]);

    await act(async () => toggle().click());
    expect(stack().hidden).toBe(true);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws256"]);
    await act(async () => toggle().click());
    expect(stack().hidden).toBe(false);

    await draw();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(stack().hidden).toBe(true);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws256"]);
  });

  it("rolls a blocked child up to the folded parent", async () => {
    await draw({ blocked: ["ws261"] });
    await act(async () => toggle().click());
    expect(row("ws256").querySelector(".sidebar-status")?.getAttribute("data-status")).toBe("blocked");
  });

  it("includes the live child's restore reason in its warning and row description", async () => {
    const restoreError = "The saved working directory no longer exists.";
    await draw({ restoreError });
    const select = row("ws261").querySelector(".workspace-select");
    expect(select?.querySelector(".badge-restore-error")?.getAttribute("title")).toContain(restoreError);
    expect(select?.getAttribute("title")).toContain(restoreError);
    expect(select?.getAttribute("aria-description")).toContain(restoreError);
  });

  it("preserves the original rows without the board", async () => {
    listed = null;
    await draw();
    expect(document.querySelectorAll(".task-stack-children")).toHaveLength(0);
    expect(drawnWorkspaceRows("local")).toEqual(["repo", "ws300", "ws261", "ws256"]);
    expect(row("ws261").parentElement).toBe(row("ws256").parentElement);
    expect(meta(row("ws261"))).toBeUndefined();
  });

  it("keeps all metadata visible on a linked worktree outside the board", async () => {
    listed = [parent, second, third];
    const tokens = { progress: "45% 11m", artifact: "Updated the import preview and recorded the comparison", summary: "The new import path handles larger batches without delaying startup" };
    await draw({ tokens });
    const worktree = row("ws261");
    expect([...worktree.querySelectorAll(".workspace-tokens .workspace-token")].map((token) => token.textContent))
      .toEqual([tokens.progress, tokens.artifact, tokens.summary]);
    expect(meta(worktree)).toBeUndefined();
    expect(meta(row("ws256"))).toBe("MAIN-256");
  });

  it("keeps queued layers and omits a live workspace hidden by the filter", async () => {
    await draw({ query: "ws256" });
    expect(document.querySelectorAll('[data-workspace="ws261"]')).toHaveLength(0);
    expect(stack().querySelectorAll(`[data-task="${first.id}"]`)).toHaveLength(0);
    expect(layer(stack().querySelector(`[data-task="${second.id}"]`)!)).toBe("2/3");
    expect(note(row("ws256"))).toBe("0 of 3 merged, next: MAIN-261");
    expect(pips(row("ws256"))).toEqual(["open", "waiting", "waiting"]);
  });

  it("counts hidden merged children in both the pips and progress text", async () => {
    listed = [parent, { ...first, merged: true }, second, third];
    await draw({ query: "ws256" });
    expect(document.querySelector('[data-workspace="ws261"]')).toBeNull();
    expect(pips(row("ws256"))).toEqual(["merged", "waiting", "waiting"]);
    expect(note(row("ws256"))).toBe("1 of 3 merged, next: MAIN-262");
  });

  it("keeps the pinned child only in Pinned", async () => {
    await draw();
    await act(async () => setSidebarPins([workspacePinKey("local", "ws261")]));
    expect(document.querySelector('[aria-label="Pinned"]')!.querySelector('[data-workspace="ws261"]')!).toBe(row("ws261"));
    expect(stack().querySelectorAll(`[data-task="${first.id}"]`)).toHaveLength(0);
    expect(layer(stack().querySelector(`[data-task="${third.id}"]`)!)).toBe("3/3");
  });

  it("keeps the progress note when every child workspace is outside the visible group", async () => {
    listed = [parent, first];
    await draw({ query: "ws256" });
    expect(note(row("ws256"))).toBe("0 of 1 merged, next: MAIN-261");
    expect(pips(row("ws256"))).toEqual([]);
    expect(document.querySelectorAll('[aria-label="Child tasks for MAIN-256"]')).toHaveLength(0);
  });

  it("shows a merged pip for a completed child and keeps the next task in the note", async () => {
    listed = [parent, { ...first, merged: true }, second, third];
    await draw();
    expect(pips(row("ws256"))).toEqual(["merged", "waiting", "waiting"]);
    expect(note(row("ws256"))).toBe("1 of 3 merged, next: MAIN-262");
  });

  it.each(["success", "failure"])("keeps the newer progress after a stale board %s", async (stale) => {
    const held = Promise.withResolvers<Response>();
    heldResponse = held.promise;
    await draw();
    listed = [parent, { ...first, archived: true, merged: true }, second, third];
    await openMenu("ws256");
    expect(note(row("ws256"))).toBe("1 of 3 merged, next: MAIN-262");
    await act(async () => held.resolve(stale === "success" ? Response.json({ tasks }) : new Response(null, { status: 404 })));
    expect(note(row("ws256"))).toBe("1 of 3 merged, next: MAIN-262");
  });

  it("offers board actions for the live task on a checkout shared by an archived task", async () => {
    listed = [...tasks, { ...first, id: "main/250", name: "MAIN-250", archived: true, merged: true, state: "done" }];
    await draw();
    await openMenu("ws261");
    expect(document.querySelectorAll('[data-item="board-stop"]')).toHaveLength(1);
  });
});
