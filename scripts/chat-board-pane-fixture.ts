import assert from "node:assert/strict";
import type { Browser, BrowserContextOptions } from "playwright-core";
import { z } from "zod";
import { chatSubscribe } from "../packages/protocol/chat.ts";
import type { OmoTask } from "../packages/protocol/tasks.ts";
import demo from "../apps/web/site/demo/fixtures/machines.json";

const machineEvents = z.object({ type: z.literal("machine-events"), enabled: z.literal(true) });

export async function checkBoardPane({ browser, url }: { browser: Browser; url: URL }): Promise<void> {
  await checkBoardJobs({ browser, url, options: { viewport: { width: 1440, height: 900 }, colorScheme: "light" } });
  await checkBoardJobs({ browser, url, options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, colorScheme: "dark", reducedMotion: "reduce" } });
}

async function checkBoardJobs({ browser, url, options }: { browser: Browser; url: URL; options: BrowserContextOptions }): Promise<void> {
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

  const context = await browser.newContext({ serviceWorkers: "block", locale: "en-US", ...options });
  try {
    await context.addInitScript(() => localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme: "system" })));
    const started = new Date(Date.now() - 8_000).toISOString();
    const job: OmoTask = {
      id: "exec-123", title: "Run verification", command: "bun run check", category: "shell", model: null,
      kind: "exec", detail_kind: "output", status: "running", started_at: started, ended_at: null,
      turns: null, tool_calls: null, tokens: null, output_tail: "Checking changed files…",
    };
    let tasks: OmoTask[] = [];
    let requests = 0;
    const fixtures: Record<string, object> = {
      "/api/machines": { machines },
      "/api/session": { snapshot },
      "/api/pane/pull-requests": { pull_requests: [], gh: "ok", linked: 0 },
      "/api/board/tasks": { tasks: [] },
      "/api/pane/commands": { commands: [] },
      "/api/relay/joins": { joins: [] },
    };
    await context.route("**/api/**", (route) => {
      const request = new URL(route.request().url());
      const path = request.pathname;
      if (route.request().method() === "GET" && (path === "/api/health" || path === "/api/herdr-ui")) return route.continue();
      if (path === "/api/pane/omo-tasks") {
        requests++;
        assert.equal(request.searchParams.get("pane_id"), worker.pane_id);
        assert.equal(request.searchParams.get("preview"), "1");
        return route.fulfill({ json: { tasks, runs: [], server_time: new Date().toISOString() } });
      }
      return route.fulfill({ json: fixtures[path] ?? {} });
    });
    const subscribed: (string | undefined)[] = [];
    const rosterReady = Promise.withResolvers<(count: number) => void>();
    await context.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
      const send = (frame: unknown) => socket.send(JSON.stringify(frame));
      if (new URL(socket.url()).searchParams.get("chat_stream") !== "1") {
        socket.onMessage((raw) => {
          if (!machineEvents.safeParse(JSON.parse(String(raw))).success) return;
          rosterReady.resolve((background_tasks) => send({ type: "machine-event", event: {
            type: "machine-message", machine_id: "local", message: { type: "pane-status", pane_id: worker.pane_id, agent_status: "idle", background_tasks },
          } }));
        });
        send({ type: "features", features: ["machine-events"], connection: "board-fixture" });
        return;
      }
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
    const deadline = setTimeout(() => rosterReady.reject(new Error("The app did not subscribe to the machine roster")), 5_000);
    const tellCount = await rosterReady.promise.finally(() => clearTimeout(deadline));
    const indicator = page.getByRole("button", { name: "1 background job" });
    const badge = page.locator(`.workspace-group[data-workspace="${workspaceId}"] > .workspace-header [data-testid="background-tasks"]`);
    assert.equal(await indicator.count(), 0);
    assert.equal(requests, 0);
    tasks = [job];
    tellCount(1);
    await indicator.waitFor({ timeout: 5_000 });
    await badge.waitFor({ state: "attached", timeout: 5_000 });
    assert.equal(requests, 0);
    const chipBox = await indicator.boundingBox();
    assert.ok(chipBox && chipBox.x >= 0 && chipBox.x + chipBox.width <= options.viewport!.width);
    const animation = await indicator.locator(".bg-jobs-dot").evaluate((dot) => getComputedStyle(dot).animationName);
    assert.equal(animation, options.reducedMotion === "reduce" ? "none" : "bg-jobs-pulse");
    await indicator.click();
    const list = page.getByRole("dialog", { name: "Background jobs" });
    await list.getByText("Checking changed files…").waitFor({ timeout: 5_000 });
    await list.getByText(/running.*started/).waitFor({ timeout: 5_000 });
    await list.getByText("bun run check", { exact: true }).waitFor({ timeout: 5_000 });
    const box = await list.boundingBox();
    assert.ok(box && box.x >= 0 && box.x + box.width <= options.viewport!.width);
    const ended = new Date().toISOString();
    tasks = [
      { ...job, status: "failed", ended_at: ended, exit_code: 7, output_tail: "Verification failed" },
      { ...job, id: "exec-321", title: "Build app", status: "completed", ended_at: ended, exit_code: 0 },
    ];
    tellCount(0);
    await indicator.waitFor({ state: "detached", timeout: 5_000 });
    await badge.waitFor({ state: "detached", timeout: 5_000 });
    await list.getByText("Verification failed", { exact: true }).waitFor({ timeout: 5_000 });
    await list.getByText(/done.*started.*exit 0/).waitFor({ timeout: 5_000 });
    await list.getByRole("button", { name: "Close", exact: true }).click();
    tasks = [job];
    tellCount(1);
    await indicator.click({ timeout: 5_000 });
    await list.getByText("Checking changed files…").waitFor({ timeout: 5_000 });
    await page.locator(`[role="tab"][data-tab-id="${reviewerTab.tab_id}"]`).click({ timeout: 5_000 });
    await page.getByText("Reviewer transcript", { exact: true }).waitFor({ timeout: 5_000 });
    await page.getByRole("textbox", { name: "Message Claude Code…" }).waitFor({ timeout: 5_000 });
    assert.equal(await indicator.count(), 0);
    assert.equal(await list.count(), 0);
    assert.deepEqual([...new Set(subscribed)], [worker.pane_id, reviewer.pane_id]);
  } finally { await context.close(); }
}
