import assert from "node:assert/strict";
import type { Browser, BrowserContext, Page, WebSocketRoute } from "playwright-core";
import { z } from "zod";
import { chatFrame } from "../apps/web/src/chat/wire.ts";

const FIRST_EVENT_MS = 2_000;
const CHAT_SOCKET = /\/ws\?.*chat_stream=1/;
const REPLY_ROWS = ".next-chat-reply[data-chat-row]";
type Message = { prompt: string; reply?: string };
const submitResult = z.object({ type: z.literal("submit-result"), ok: z.boolean(), code: z.string().optional() });

export async function checkLiveSend({ browser, url, paneId, messages, recover }: {
  browser: Browser; url: URL; paneId: string; messages: readonly Message[]; recover?: { evidenceDir?: string | undefined; width: number };
}): Promise<void> {
  const width = recover?.width ?? 1440;
  const mobile = width < 480;
  const context = await browser.newContext({ viewport: { width, height: 900 }, isMobile: mobile, hasTouch: mobile, serviceWorkers: "block", locale: "en-US" });
  try {
    await context.addInitScript(() => localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" })));
    const stream = recover ? await interruptibleChatStream(context) : undefined;
    const page = await context.newPage();
    page.on("websocket", (socket) => {
      const transcriptStream = CHAT_SOCKET.test(socket.url());
      if (transcriptStream) {
        console.log(JSON.stringify({ chatSocket: "open", at: Date.now() }));
        socket.on("close", () => console.log(JSON.stringify({ chatSocket: "closed", at: Date.now() })));
      }
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") return;
        const body: unknown = JSON.parse(payload);
        if (transcriptStream) {
          const frame = chatFrame.safeParse(body);
          if (frame.success && frame.data.type === "chat-event" && frame.data.event.kind === "page") {
            console.log(JSON.stringify({ chatPage: frame.data.event.revision, at: Date.now() }));
          }
          return;
        }
        const result = submitResult.safeParse(body);
        if (result.success) console.log(JSON.stringify(result.data));
      });
    });
    const address = new URL("/", url);
    address.searchParams.set("pane", paneId);
    address.searchParams.set("view", "chat");
    await page.goto(address.toString(), { waitUntil: "domcontentloaded" });
    const chat = page.locator('[data-chat-status="ready"]');
    await chat.locator(REPLY_ROWS).first().waitFor({ timeout: 10_000 });
    if (recover && stream) await checkRecovery({ page, stream, evidenceDir: recover.evidenceDir, width });
    for (const message of messages) await sendAndMeasure({ page, message });
  } finally { await context.close(); }
}

async function sendAndMeasure({ page, message }: { page: Page; message: Message }): Promise<void> {
  const chat = page.locator('[data-chat-status="ready"]');
  const send = chat.getByRole("button", { name: "Send", exact: true });
  await chat.getByRole("textbox").fill(message.prompt);
  await page.waitForFunction(() => document.querySelector(".next-chat-send:enabled"), undefined, { timeout: 5_000 });
  const prior = await chat.locator(REPLY_ROWS).evaluateAll((rows) =>
    Object.fromEntries(rows.map((row) => [row.getAttribute("data-chat-row"), row.textContent])));
  const started = performance.now();
  await send.click();
  await waitForReply({ page, prior });
  const elapsed = Math.round(performance.now() - started);
  assert.ok(elapsed <= FIRST_EVENT_MS, `First agent event took ${elapsed} ms`);
  console.log(JSON.stringify({ firstAgentEventMs: elapsed, at: Date.now() }));
  if (message.reply) await waitForReply({ page, prior, reply: message.reply });
}

async function waitForReply({ page, prior, reply }: { page: Page; prior: Record<string, string | null>; reply?: string }): Promise<void> {
  await page.waitForFunction(({ prior, selector, reply }) => [...document.querySelectorAll(selector)].some((row) => {
    const id = row.getAttribute("data-chat-row");
    return id !== null && prior[id] !== row.textContent && (!reply || row.querySelector(".next-chat-prose")?.textContent === reply);
  }), { prior, selector: REPLY_ROWS, reply }, { timeout: FIRST_EVENT_MS });
}

async function interruptibleChatStream(context: BrowserContext) {
  let current: WebSocketRoute | undefined;
  let release: (() => void) | undefined;
  let paused = false;
  await context.routeWebSocket(CHAT_SOCKET, (socket) => {
    const server = socket.connectToServer();
    current = socket;
    server.onMessage((raw) => {
      const frame = typeof raw === "string" ? chatFrame.safeParse(JSON.parse(raw)) : null;
      if (paused && frame?.success && frame.data.type === "chat-event" && frame.data.event.kind === "page") {
        release = () => socket.send(raw);
        return;
      }
      socket.send(raw);
    });
  });
  return {
    disconnect() { paused = true; void current?.close({ code: 1011, reason: "Smoke test disconnect" }); },
    resume() { paused = false; release?.(); release = undefined; },
  };
}

async function checkRecovery({ page, stream, evidenceDir, width }: {
  page: Page; stream: Awaited<ReturnType<typeof interruptibleChatStream>>; evidenceDir?: string | undefined; width: number;
}): Promise<void> {
  if (evidenceDir) await page.screenshot({ path: `${evidenceDir}/chat-live-${width}.png` });
  stream.disconnect();
  const reconnecting = page.getByText("Reconnecting…", { exact: true });
  await reconnecting.waitFor({ timeout: FIRST_EVENT_MS });
  assert.ok(await page.locator(REPLY_ROWS).first().isVisible(), "Cached transcript vanished during recovery");
  if (evidenceDir) await page.screenshot({ path: `${evidenceDir}/chat-reconnecting-${width}.png` });
  stream.resume();
  await reconnecting.waitFor({ state: "hidden", timeout: FIRST_EVENT_MS });
  await page.locator(".next-chat-live").waitFor({ timeout: FIRST_EVENT_MS });
}
