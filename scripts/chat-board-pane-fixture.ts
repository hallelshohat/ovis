import assert from "node:assert/strict";
import type { Browser } from "playwright-core";
import { chatSubscribe } from "../shared/chat.ts";
import demo from "../site/demo/fixtures/machines.json";

export async function checkBoardPane({ browser, url }: { browser: Browser; url: URL }): Promise<void> {
  const { machines } = structuredClone(demo);
  const snapshot = machines[0]?.snapshot;
  assert.ok(snapshot);
  const worker = snapshot.panes.find((pane) => pane.agent === "codex");
  const reviewer = snapshot.panes.find((pane) => pane.agent === "claude");
  assert.ok(worker && reviewer);
  const workspaceId = worker.workspace_id;
  const workspace = snapshot.workspaces.find((space) => space.workspace_id === workspaceId);
  const reviewerTab = snapshot.tabs.find((tab) => tab.tab_id === reviewer.tab_id);
  const reviewerAgent = snapshot.agents.find((agent) => agent.pane_id === reviewer.pane_id);
  assert.ok(workspace && reviewerTab && reviewerAgent);
  Object.assign(workspace, { tokens: { board: "In review", progress: "Checking fixes" }, tab_count: 2, pane_count: 2 });
  Object.assign(reviewer, { workspace_id: workspaceId });
  Object.assign(reviewerTab, { workspace_id: workspaceId, label: "Reviewer" });
  Object.assign(reviewerAgent, { workspace_id: workspaceId });

  const context = await browser.newContext({ serviceWorkers: "block" });
  try {
    const fixtures: Record<string, object> = {
      "/api/machines": { machines },
      "/api/session": { snapshot },
      "/api/pane/pull-requests": { pull_requests: [], gh: "ok", linked: 0 },
      "/api/board/tasks": { tasks: [] },
      "/api/pane/commands": { commands: [] },
    };
    await context.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      if (route.request().method() === "GET" && (path === "/api/health" || path === "/api/herdr-ui")) return route.continue();
      return route.fulfill({ json: fixtures[path] ?? {} });
    });
    const subscribed: (string | undefined)[] = [];
    await context.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
      if (new URL(socket.url()).searchParams.get("chat_stream") !== "1") return;
      const send = (frame: unknown) => socket.send(JSON.stringify(frame));
      socket.onMessage((raw) => {
        const request = chatSubscribe.safeParse(JSON.parse(String(raw)));
        if (!request.success) return;
        assert.equal(request.data.workspace_id, workspaceId);
        subscribed.push(request.data.pane_id);
        const paneId = request.data.pane_id ?? worker.pane_id;
        const agent = paneId === reviewer.pane_id ? "claude" : "codex";
        send({ type: "chat-event", event: { kind: "binding", space: {
          status: "bound", workspaceId, title: "Board task", board: "In review", progress: "Checking fixes",
          recentAt: null, paneId, binding: paneId, agent, working: false,
        } } });
        send({ type: "chat-event", event: { kind: "page", binding: paneId, revision: 1, page: {
          history_id: paneId, source: `${agent}-transcript`, cursor: null,
          turns: [{ role: "assistant", ts: null, parts: [{ kind: "text", text: agent === "claude" ? "Reviewer transcript" : "Worker transcript" }] }],
        } } });
      });
      send({ type: "features", features: ["chat-stream"] });
    });
    const page = await context.newPage();
    const address = new URL("/", url);
    address.searchParams.set("pane", worker.pane_id);
    address.searchParams.set("view", "chat");
    await page.goto(address.toString());
    await page.getByText("Worker transcript", { exact: true }).waitFor({ timeout: 5_000 });
    await page.locator(`[role="tab"][data-tab-id="${reviewerTab.tab_id}"]`).click({ timeout: 5_000 });
    await page.getByText("Reviewer transcript", { exact: true }).waitFor({ timeout: 5_000 });
    await page.getByRole("textbox", { name: "Message Claude Code…" }).waitFor({ timeout: 5_000 });
    assert.deepEqual([...new Set(subscribed)], [worker.pane_id, reviewer.pane_id]);
  } finally { await context.close(); }
}
