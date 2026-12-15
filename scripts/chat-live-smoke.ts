import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { z } from "zod";
import { checkBoardPane } from "./chat-board-pane-fixture.ts";
import { checkLiveSend } from "./chat-live-send.ts";
import { chromePath } from "./chrome-path.ts";

const COLD_MS = 1_000;
const WARM_MS = 300;
const SPACE_COUNT = 10;
const url = new URL(process.env["OVIS_CHAT_URL"] ?? "http://127.0.0.1:7317");
const mode = process.env["OVIS_CHAT_PREVIEW"] === "1" ? "next" : undefined;
const row = z.object({
  workspaceId: z.string(), openPaneId: z.string().nullable(),
  status: z.enum(["bound", "no_agent", "link_changed", "board_unavailable", "workspace_missing"]),
  paneId: z.string().optional(), agent: z.string().optional(), board: z.string().nullable(),
});
type Space = z.infer<typeof row>;

const sendPane = process.env["OVIS_CHAT_SEND_PANE"];
if (sendPane) {
  const browser = await chromium.launch({ executablePath: chromePath() });
  try {
    await checkLiveSend({ browser, url, paneId: sendPane, messages: [{ prompt: "Reply with exactly: Ovis chat delivery check" }] });
  } finally { await browser.close(); }
} else if (process.argv.includes("--send-fixture")) {
  const { checkSendFixture } = await import("./chat-live-send-fixture.ts");
  await checkSendFixture();
} else {
  await run();
}

async function run(): Promise<void> {
  const response = await fetch(new URL("/api/chat/spaces", url), { signal: AbortSignal.timeout(3_000) });
  const result = z.object({ spaces: z.array(row) }).safeParse(await response.json());
  assert.ok(response.ok && result.success, "The live bridge could not list Chat spaces");
  const spaces = result.data.spaces.slice(0, SPACE_COUNT);
  assert.equal(spaces.length, SPACE_COUNT, "The live bridge has fewer than ten spaces");
  const start = spaces.find((space) => space.status === "no_agent" && space.openPaneId !== null);
  const browser = await chromium.launch({ executablePath: chromePath() });
  const failures: string[] = [];
  const samples: { rank: number; agent: string; board: boolean; coldMs: number }[] = [];
  try {
    for (const [index, space] of spaces.entries()) {
      try {
        const cold = await measureCold({ browser, space, start });
        const sample = { rank: index + 1, agent: space.agent ?? "none", board: Boolean(space.board), coldMs: Math.round(cold) };
        samples.push(sample);
        console.log(JSON.stringify(sample));
        if (cold >= COLD_MS) failures.push(`Space ${index + 1}: cold paint ${Math.round(cold)} ms`);
      } catch (error) {
        failures.push(`Space ${index + 1}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      }
    }
    const eligible = spaces.filter((space) => space.status === "bound");
    if (eligible.length >= 2) {
      try {
        const warm = await measureWarm({ browser, spaces: eligible.slice(0, 2) });
        console.log(JSON.stringify({ warmMs: Math.round(warm) }));
        if (warm >= WARM_MS) failures.push(`Warm paint ${Math.round(warm)} ms`);
      } catch (error) {
        failures.push(`Warm switch: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
      }
    }
    try {
      await checkBoardPane({ browser, url });
      console.log("Board pane fixture passed: switching to the reviewer opens its transcript and composer.");
    } catch (error) {
      failures.push(`Selected board pane: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
    }
  } finally { await browser.close(); }
  console.log(JSON.stringify({ spaces: spaces.length, bound: spaces.filter((space) => space.status === "bound").length, board: spaces.filter((space) => space.board).length, measured: samples.length }));
  assert.equal(failures.length, 0, failures.join("\n"));
}

async function readOnly(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: "block" });
  await context.route("**/api/**", (route) => ["GET", "HEAD"].includes(route.request().method()) ? route.continue() : route.abort());
  const allowed = z.object({ type: z.enum(["ping", "chat-subscribe", "chat-unsubscribe", "machine-events"]) });
  await context.routeWebSocket(/\/ws(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((raw) => {
      if (typeof raw !== "string") return;
      const message = allowed.safeParse(JSON.parse(raw));
      if (message.success) server.send(raw);
    });
  });
  return context;
}

async function measureCold({ browser, space, start }: { browser: Browser; space: Space; start?: Space | undefined }): Promise<number> {
  const context = await readOnly(browser);
  try {
    const page = await context.newPage();
    if (start && start.workspaceId !== space.workspaceId) {
      await page.goto(address(start).toString());
      await visible({ page, space: start });
      await switchTo({ page, space });
    } else {
      await page.addInitScript(() => { performance.mark("chat-open"); });
      await page.goto(address(space).toString(), { waitUntil: "domcontentloaded" });
    }
    return await visible({ page, space });
  } finally { await context.close(); }
}

async function measureWarm({ browser, spaces }: { browser: Browser; spaces: Space[] }): Promise<number> {
  const [first, second] = spaces;
  assert.ok(first && second);
  const context = await readOnly(browser);
  try {
    const page = await context.newPage();
    await page.goto(address(first).toString());
    await visible({ page, space: first });
    await switchTo({ page, space: second });
    await visible({ page, space: second });
    await switchTo({ page, space: first });
    return await visible({ page, space: first });
  } finally { await context.close(); }
}

async function switchTo({ page, space }: { page: Page; space: Space }): Promise<void> {
  await page.evaluate((path) => {
    performance.mark("chat-open");
    history.pushState({}, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, address(space).toString());
}

async function visible({ page, space }: { page: Page; space: Space }): Promise<number> {
  assert.ok(space.status === "bound" || space.status === "no_agent", `Server could not bind ${space.workspaceId}: ${space.status}`);
  if (space.status === "no_agent") {
    await page.waitForFunction((paneId) => [...document.querySelectorAll("[data-pane-owner]")].some((pane) => pane.getAttribute("data-pane-owner") === paneId), space.openPaneId, { timeout: 3_500 });
  } else {
    await page.waitForFunction(({ workspaceId, paneId }) => {
      const chat = document.querySelector(`[data-chat-workspace="${CSS.escape(workspaceId)}"][data-chat-pane="${CSS.escape(paneId ?? "")}"]`);
      if (chat?.getAttribute("data-chat-status") !== "ready") return false;
      const viewport = chat.querySelector(".next-chat-scroll")?.getBoundingClientRect();
      const row = [...chat.querySelectorAll("[data-chat-row]")].at(-1)?.getBoundingClientRect();
      return viewport && row && row.bottom > viewport.top && row.top < viewport.bottom;
    }, { workspaceId: space.workspaceId, paneId: space.paneId }, { timeout: 3_500 });
    const chat = page.locator(`[data-chat-workspace="${space.workspaceId}"][data-chat-pane="${space.paneId}"]`);
    assert.equal(await chat.getAttribute("data-chat-status"), "ready");
    assert.equal(await chat.getAttribute("data-chat-pane"), space.paneId);
    assert.equal(await chat.getAttribute("data-chat-source"), `${space.agent}-transcript`);
  }
  return page.evaluate(() => new Promise<number>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() =>
    resolve(performance.now() - (performance.getEntriesByName("chat-open").at(-1)?.startTime ?? 0))))));
}

function address(space: Space): URL {
  const link = new URL("/", url);
  if (space.openPaneId) link.searchParams.set("pane", space.openPaneId);
  if (space.status === "bound") link.searchParams.set("view", "chat");
  if (mode) link.searchParams.set("chat", mode);
  return link;
}
