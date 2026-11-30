import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { buildDemoApp } from "./demo-build.ts";
import { serveDemo } from "./demo-server.ts";
import { chromePath } from "./chrome-path.ts";

const app = mkdtempSync(join(tmpdir(), "mission-control-browser-"));
const evidence = process.env["UI_EVIDENCE_DIR"];
const patch = `(() => {
  const demoFetch = window.fetch;
  const NativeEventSource = window.EventSource;
  const DemoSocket = window.WebSocket;
  const now = Date.now();
  const minute = 60000;
  const make = (n, fields) => ({
    id: "ovis/" + n, repo: "ovis", key: "OVS-" + n, title: "Task " + n, stage: "working", kind: "", lane: "building",
    need: null, reason: "", worktree: null, terminal: null, workspace: null, agent: "codex", model: "gpt-6.2-sol",
    pr: null, reviewedHead: null, check: null, archived: false, created: now - 130 * minute, entered: now - 30 * minute,
    activity: now - minute, merged: null, began: null, planAt: null, reviewAt: null, progress: null, eta: null, rounds: 0, retries: 0, reviewFailed: false,
    ...fields
  });
  let spaces;
  const tasks = async () => {
    if (spaces) return spaces;
    const { snapshot } = await (await demoFetch("/api/session")).json();
    const linked = snapshot.workspaces.filter(workspace => workspace.worktree?.is_linked_worktree);
    const target = (index) => {
      const ws = linked[index];
      const pane = snapshot.panes.find(candidate => candidate.workspace_id === ws.workspace_id && candidate.agent);
      return { worktree: ws.worktree.checkout_path, terminal: pane.terminal_id, workspace: ws.workspace_id };
    };
    spaces = [
      make(11, { ...target(0), title: "Chat scrollback", need: "plan", stage: "plan", lane: "plan", reason: "The plan is ready", entered: now - 48 * minute }),
      make(12, { ...target(1), title: "Inline images", progress: 62, eta: 12 }),
      make(13, { title: "Workspace search", stage: "todo", lane: "todo", agent: null, model: null }),
      make(14, { ...target(2), title: "Webhook retries", stage: "reviewing", lane: "review", need: "question", reason: "Decide how to handle failed checks", entered: now - 16 * minute, rounds: 2, pr: "https://github.com/example/app/pull/312", check: "passing" }),
      make(15, { title: "Migrate indices", stage: "merging", lane: "merging" }),
      make(16, { title: "Session recovery", stage: "done", lane: "done", merged: now - 4 * minute, entered: now - 4 * minute }),
      make(17, { id: "sdk/17", key: "SDK-17", repo: "sdk", title: "Refresh fixtures", stage: "todo", lane: "todo" }),
    ];
    return spaces;
  };
  const json = body => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
  const streams = new Set();
  const chatStreams = new Set();
  const submitted = [];
  let revision = 0;
  async function coordinatorPage(socket, target) {
    if (!chatStreams.has(socket)) return;
    const conversation = await (await demoFetch("/api/pane/conversation?pane_id=" + encodeURIComponent(target.pane_id))).json();
    socket.receive({ type: "chat-event", event: { kind: "page", binding: "coordinator-fixture", revision: ++revision,
      page: { ...conversation, history_id: "coordinator-fixture" } } });
  }
  window.WebSocket = new Proxy(DemoSocket, { construct(Socket, [url]) {
    if (new URL(url, location.href).searchParams.get("chat_stream") !== "1") {
      const socket = new Socket(url);
      const push = socket.push.bind(socket);
      socket.push = frame => push(frame.type === "snapshot" ? { ...frame, features: [...frame.features, "chat-stream"] } : frame);
      const send = socket.send.bind(socket);
      socket.send = raw => {
        const frame = JSON.parse(raw); // no-smell: Fixture captures frames emitted by this client.
        send(raw);
        if (frame.type !== "submit" || frame.pane_id !== "w1D:p1") return;
        submitted.push(frame);
        void coordinatorPane().then(pane => Promise.all(Array.from(chatStreams, chat => coordinatorPage(chat, pane))));
      };
      return socket;
    }
    const socket = {
      OPEN: 1, readyState: 1,
      receive(frame) { this.onmessage?.({ data: JSON.stringify(frame) }); },
      async send(raw) {
        const request = JSON.parse(raw); // no-smell: Fixture handles frames emitted by this client.
        if (request.type === "ping") this.receive({ type: "pong", id: request.id });
        if (request.type !== "chat-subscribe") return;
        const target = await coordinatorPane();
        if (request.pane_id !== target.pane_id) return;
        chatStreams.add(this);
        this.receive({ type: "chat-event", event: { kind: "binding", space: {
          status: "bound", workspaceId: target.workspace_id, paneId: target.pane_id, binding: "coordinator-fixture",
          title: "Coordinator", board: null, progress: null, recentAt: null, agent: target.agent, working: false,
        } } });
        await coordinatorPage(this, target);
      },
      close() { this.readyState = 3; chatStreams.delete(this); },
    };
    queueMicrotask(() => socket.receive({ type: "features", features: ["chat-stream"] }));
    return socket;
  } });
  const seen = [];
  const watching = new URLSearchParams(location.search).get("demo_security") === "watch";
  let coordinatorStarted = false;
  let coordinatorChecks = 0;
  const coordinatorPane = async () => {
    const { snapshot } = await (await demoFetch("/api/session")).json();
    return snapshot.panes.find(pane => pane.pane_id === "w1D:p1");
  };
  const publish = async source => {
    if (!streams.has(source)) return;
    const records = await tasks();
    const snapshot = {
      tasks: records, events: records.flatMap(task => [
        { id: task.id, at: now - 90 * minute, lane: "plan", wait: false },
        { id: task.id, at: task.entered, lane: task.lane, wait: Boolean(task.need) },
      ]), slotsUsed: 5, slotsTotal: 8, usage: [{ repo: "ovis", at: now - minute, tokens: 182000 }], coverageFrom: now - 86400000, usagePartialRepos: [],
    };
    source.onmessage?.(new MessageEvent("message", { data: JSON.stringify(snapshot) }));
  };
  window.__mission = {
    seen,
    submitted,
    coordinatorStarted: () => coordinatorStarted,
    async coordinatorTarget() { return (await coordinatorPane()).pane_id; },
    streamCount: () => streams.size,
    async chatTarget() {
      const task = (await tasks()).find(task => task.id === "ovis/12");
      const { snapshot } = await (await demoFetch("/api/session")).json();
      return snapshot.panes.find(pane => pane.terminal_id === task.terminal).pane_id;
    },
    async scale() {
      const records = await tasks();
      for (let n = 100; n < 220; n++) records.push(make(n, { title: "Backlog " + n, stage: "todo", lane: "todo" }));
      await Promise.all(Array.from(streams, publish));
    },
    async move(id, fields) { Object.assign((await tasks()).find(task => task.id === id), fields); await Promise.all(Array.from(streams, publish)); },
    oversize() {
      for (const source of streams) source.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ unavailable: "snapshot-too-large" }) }));
    },
    lost() { for (const source of streams) { source.readyState = 0; source.onerror?.(new Event("error")); } },
    async recover() { for (const source of streams) { source.readyState = 1; source.onopen?.(new Event("open")); await publish(source); } },
  };
  window.fetch = async (input, init) => {
    const address = input instanceof Request ? input.url : input;
    const url = new URL(address, location.href);
    if (url.pathname === "/api/board/coordinator") {
      if ((init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST") { coordinatorStarted = true; return json({ state: "starting" }); }
      if (watching && coordinatorChecks++ === 0) return json({ state: "stopped" });
      if (!watching && !coordinatorStarted) return json({ state: "stopped" });
      const pane = await coordinatorPane();
      return json({ state: "running", paneId: pane.pane_id, workspaceId: pane.workspace_id, terminalId: pane.terminal_id, herdrLifetime: "demo-local" });
    }
    if (url.pathname === "/api/board/tasks") return json({ tasks: await tasks() });
    if (url.pathname === "/api/board/action") {
      seen.push(JSON.parse(init.body)); // no-smell: Fixture records the exact outgoing payload.
      return json({ message: "Plan approved" });
    }
    return demoFetch(input, init);
  };
  window.EventSource = function (url, options) {
    if (new URL(url, location.href).pathname !== "/api/board/mission-control") return new NativeEventSource(url, options);
    const source = Object.assign(new EventTarget(), { readyState: 0, close() { streams.delete(this); this.readyState = 2; } });
    streams.add(source);
    queueMicrotask(() => { if (streams.has(source)) { source.readyState = 1; source.onopen?.(new Event("open")); void publish(source); } });
    return source;
  };
})();`;

declare global {
  interface Window {
    __mission: {
      submitted: Array<{ pane_id: string; text: string; chat_guard?: { binding: string } }>;
      coordinatorStarted(): boolean;
      coordinatorTarget(): Promise<string>;
      seen: Array<{ id: string; expect: { stage: string } }>;
      streamCount(): number;
      chatTarget(): Promise<string>;
      scale(): Promise<void>;
      move(id: string, fields: object): Promise<void>;
      oversize(): void;
      lost(): void;
      recover(): Promise<void>;
    };
  }
}

async function check({ page, phone }: { page: Page; phone: boolean }) {
  const dialog = page.getByRole("dialog", { name: "Mission Control" });
  const launcher = page.getByRole("button", { name: "Mission Control", exact: true });
  if (phone && !await launcher.isVisible()) {
    await page.getByRole("button", { name: "Open workspace list" }).click();
  }
  await launcher.waitFor();
  assert.equal(await page.evaluate(() => window.__mission.streamCount()), 0, "closed has no stream");
  if (evidence) await page.screenshot({ path: join(evidence, phone ? "before-phone.png" : "before-desktop.png") });
  await launcher.click();
  await dialog.waitFor();
  await dialog.getByText("Live", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__mission.streamCount()), 1);
  assert.equal(await dialog.locator(".mission-lane").count(), 6);
  const waits = dialog.locator(".mission-wait");
  assert.deepEqual(await waits.locator(".mission-wait-title strong").allTextContents(), ["Chat scrollback", "Webhook retries"]);
  const flow = dialog.locator(".mission-flow");
  if (!phone) {
    const scrubber = dialog.getByRole("slider", { name: "Scrub today’s timeline" });
    const bounds = await scrubber.boundingBox();
    assert(bounds && bounds.y + bounds.height <= 900, "the desktop timeline control is in the initial viewport");
  }
  const matchesWidth = await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1);
  assert(matchesWidth, "the entire screen remains inside the viewport");

  if (phone) {
    const stages = dialog.getByRole("combobox", { name: "Jump to stage" });
    assert.equal(await stages.inputValue(), "building", "phone opens on active work");
    await stages.selectOption("todo");
    await page.waitForFunction(() => (document.querySelector(".mission-flow")?.scrollLeft ?? Infinity) <= 4);
    await dialog.getByRole("button", { name: "Next stage" }).click();
    assert.equal(await stages.inputValue(), "plan");
    await stages.selectOption("building");
    assert(await flow.evaluate(node => node.scrollWidth > node.clientWidth));
    await page.setViewportSize({ width: 320, height: 760 });
    assert(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "narrow phone stays inside the viewport");
    await page.setViewportSize({ width: 390, height: 844 });
  }
  if (evidence) await page.screenshot({ path: join(evidence, phone ? "mission-phone.png" : "mission-desktop.png"), animations: "disabled", fullPage: false });

  const filter = dialog.getByRole("combobox", { name: "Filter by repo" });
  await filter.selectOption("sdk");
  assert.deepEqual(await dialog.locator("[data-task-card]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-task-card"))), ["sdk/17"]);
  await filter.selectOption("ovis");
  const coordinator = dialog.getByRole("button", { name: "Coordinator", exact: true });
  await coordinator.click();
  const panel = dialog.locator(".mission-coordinator");
  await panel.getByText("The Coordinator is stopped.").waitFor();
  assert.equal(await page.evaluate(() => window.__mission.coordinatorStarted()), false, "opening only reads status");
  await panel.getByRole("button", { name: "Start Coordinator" }).click();
  const paneForCoordinator = await page.evaluate(() => window.__mission.coordinatorTarget());
  const chat = panel.locator(`[data-chat-pane="${paneForCoordinator}"][data-chat-status="ready"]`);
  await chat.waitFor({ timeout: 7_000 });
  assert.equal(await page.evaluate(() => window.__mission.streamCount()), 1, "the board stays live while chatting");
  if (phone) assert(await dialog.locator(".mission-control").isHidden(), "the dashboard does not paint through the phone chat");
  else assert(await flow.evaluate(node => node.scrollWidth <= node.clientWidth + 1), "all six lanes fit beside Chat at desktop width");
  const prompt = "Summarize what needs my attention today.";
  await chat.getByRole("textbox", { name: /Message/ }).fill(prompt);
  await chat.getByRole("button", { name: "Send", exact: true }).click();
  await chat.getByText(prompt, { exact: true }).waitFor();
  const sent = await page.evaluate(() => window.__mission.submitted[0]);
  assert.equal(sent?.pane_id, paneForCoordinator);
  assert.equal(sent?.text, prompt);
  assert.equal(sent?.chat_guard?.binding, "coordinator-fixture");
  if (evidence) await page.screenshot({ path: join(evidence, phone ? "coordinator-phone.png" : "coordinator-desktop.png"), animations: "disabled" });
  await panel.getByRole("button", { name: "Close Coordinator chat" }).click();
  await panel.waitFor({ state: "hidden" });
  assert.equal(await filter.inputValue(), "ovis", "closing the chat preserves the repo filter");
  await page.waitForFunction(() => document.activeElement?.matches(".mission-coordinator-button"));
  if (phone) {
    await coordinator.click();
    await chat.waitFor();
    await page.goBack();
    await panel.waitFor({ state: "hidden" });
    await dialog.waitFor();
    assert.equal(await filter.inputValue(), "ovis");
  } else {
    await page.locator(`.terminal-stack[data-pane-owner="${paneForCoordinator}"][data-pane-content]`).waitFor({ timeout: 7_000 });
  }
  await filter.selectOption("");
  const slider = dialog.getByRole("slider", { name: "Scrub today’s timeline" });
  await slider.focus();
  await slider.press("ArrowLeft");
  await dialog.locator(".mission-at-cursor").first().waitFor();
  if (evidence) await page.screenshot({ path: join(evidence, phone ? "mission-scrub-phone.png" : "mission-scrub-desktop.png"), animations: "disabled" });
  await dialog.getByRole("button", { name: "Return to now" }).click();
  const building = dialog.getByRole("button", { name: "Open chat for Inline images" });
  await building.focus();
  await building.press("ArrowRight");
  assert.equal(await page.evaluate(() => (document.activeElement as HTMLElement).dataset.missionCardButton), "ovis/14");
  const moving = dialog.locator('[data-task-card="ovis/12"]');
  await page.evaluate(() => window.__mission.move("ovis/12", { stage: "reviewing", lane: "review" }));
  await moving.locator("xpath=self::*[@data-lane='review']").waitFor();
  const motions = await moving.evaluate(node => node.getAnimations().map(animation => animation.effect?.getTiming().duration));
  if (phone) assert.equal(motions.length, 0, "reduced motion avoids card animation");
  else assert(motions.some(duration => duration === 330), "a cross-lane move animates for 330ms");
  await page.evaluate(() => window.__mission.oversize());
  await dialog.getByText("Board is too large to update", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Approve plan", exact: true }).count(), 0);
  await dialog.getByText("Showing the last board update", { exact: true }).waitFor();
  await page.evaluate(() => window.__mission.recover());
  await dialog.getByText("Live", { exact: true }).waitFor();
  await page.evaluate(() => window.__mission.lost());
  await dialog.getByText("Board disconnected", { exact: true }).waitFor();
  assert.equal(await dialog.getByRole("button", { name: "Approve plan", exact: true }).count(), 0);
  await page.evaluate(() => window.__mission.recover());
  await dialog.getByRole("button", { name: "Approve plan", exact: true }).click();
  await dialog.getByText("Plan approved", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.__mission.seen[0]?.expect.stage), "plan");
  if (!phone) {
    await page.evaluate(() => window.__mission.scale());
    await flow.getByRole("button", { name: "Show all 122" }).waitFor();
    assert.equal(await flow.locator("[data-task-card]").count(), 7, "large feeds keep the first paint compact");
    assert.equal(await dialog.locator(".mission-timeline-row").count(), 3, "large feeds bound the visible timeline");
  }
  const pane = await page.evaluate(() => window.__mission.chatTarget());
  await building.click();
  await dialog.waitFor({ state: "hidden" });
  await page.locator(`.terminal-stack.is-chat[data-pane-owner="${pane}"], [data-chat-pane="${pane}"]`).first().waitFor();
  assert.equal(await page.evaluate(() => window.__mission.streamCount()), 0);
}

try {
  await buildDemoApp(app);
  writeFileSync(join(app, "mission-fixture.js"), patch);
  const entry = join(app, "index.html");
  writeFileSync(entry, readFileSync(entry, "utf8").replace('<script type="module"', '<script src="./demo-transport.js"></script><script src="./mission-fixture.js"></script><script type="module"'));
  const server = serveDemo(app);
  if (evidence) mkdirSync(evidence, { recursive: true });
  const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
  try {
    for (const phone of [false, true]) {
      const context = await browser.newContext({
        viewport: phone ? { width: 390, height: 844 } : { width: 1440, height: 900 },
        isMobile: phone, hasTouch: phone, reducedMotion: phone ? "reduce" : "no-preference", locale: "en",
      });
      await context.addInitScript(theme => localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme, defaultView: "chat" })), phone ? "light" : "dark");
      try {
        const page = await context.newPage();
        const selected = phone ? "" : "?pane=w1D%3Ap1&view=terminal";
        await page.goto(`http://127.0.0.1:${server.port}/herdr-web-ui/demo/app/${selected}`);
        await check({ page, phone });
        console.log(`PASS Mission Control ${phone ? "phone · light · reduced motion" : "desktop · dark"}`);
      } finally { await context.close(); }
    }
    const watch = await browser.newContext({ locale: "en" });
    try {
      const page = await watch.newPage();
      await page.goto(`http://127.0.0.1:${server.port}/herdr-web-ui/demo/app/?demo_security=watch`);
      await page.getByRole("button", { name: "Mission Control", exact: true }).click();
      const coordinator = page.getByRole("button", { name: "Coordinator", exact: true });
      await coordinator.click();
      const panel = page.locator(".mission-coordinator");
      await panel.getByText("The Coordinator is stopped.").waitFor();
      assert.equal(await panel.getByRole("button", { name: "Start Coordinator" }).count(), 0);
      await panel.getByRole("button", { name: "Close Coordinator chat" }).click();
      await coordinator.click();
      await panel.locator('[data-chat-status="ready"]').waitFor();
      assert(await panel.getByRole("button", { name: "Send", exact: true }).isDisabled());
      console.log("PASS Mission Control Coordinator watch-only");
    } finally { await watch.close(); }
  } finally { await browser.close(); server.stop(true); }
} finally { rmSync(app, { recursive: true, force: true }); }
