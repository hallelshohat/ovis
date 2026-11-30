import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { z } from "zod";
import { chromePath } from "./chrome-path.ts";

const url = new URL(process.env["OVIS_CHAT_URL"] ?? "");
const workspaceId = process.env["OVIS_CHAT_WORKSPACE"];
const evidence = process.env["UI_EVIDENCE_DIR"];
const before = process.env["OVIS_CHAT_BASELINE_URL"];
const paste = process.env["OVIS_CHAT_PASTE"] === "1";
const title = "Preview comparison";
const prompt = "Review the navigation screenshot";
assert(workspaceId && evidence, "Set OVIS_CHAT_WORKSPACE and UI_EVIDENCE_DIR for the isolated QA board space");

const space = z.object({ space: z.object({ status: z.literal("bound"), paneId: z.string(), recentAt: z.number() }) });
const binding = space.parse(await (await fetch(new URL(`/api/chat/space?workspace_id=${encodeURIComponent(workspaceId)}`, url))).json());
const pane = binding.space.paneId;
await mkdir(evidence, { recursive: true });
const browser = await chromium.launch({ executablePath: chromePath(), headless: true });
try {
  const desktop = await openChat({ browser, url, pane, phone: false });
  const release = Promise.withResolvers<void>();
  await desktop.route("**/api/pane/conversation/image?*", async (route) => {
    const source = new URL(route.request().url()).searchParams.get("path");
    if (source === "agent-preview.svg") await release.promise;
    await route.continue();
  });
  try {
    if (paste) await pasteScreenshot({ browser, page: desktop, evidence });
    const user = desktop.locator(".next-chat-mine").filter({ hasText: prompt });
    const thumb = desktop.locator(".next-chat-image-box").filter({ has: desktop.getByRole("button", { name: title, exact: true }) });
    await thumb.waitFor();
    const loading = await thumb.boundingBox();
    assert(loading, "The reply reserves an image box");
    release.resolve();
    await desktop.waitForFunction(() => Array.from(document.querySelectorAll(".next-chat-image")).some((node) =>
      node instanceof HTMLImageElement && node.alt === "Preview comparison" && node.naturalWidth > 0));
    assert.deepEqual(await thumb.boundingBox(), loading, "Image decode keeps the box and its transcript position");
    await user.locator(".next-chat-image").waitFor();
    assert.equal(await user.locator(".next-chat-image").evaluate((image) => image instanceof HTMLImageElement && image.loading), "lazy");
    assert.doesNotMatch(await user.innerText(), /@\/.*\.ovis/);
    const toolImage = desktop.locator('.next-chat-activity:has(> [aria-expanded="false"]) + .next-chat-image-gallery .next-chat-image');
    await toolImage.waitFor();
    assert.equal(await toolImage.evaluate((node) => getComputedStyle(node).objectFit), "contain");
    await desktop.screenshot({ path: join(evidence, "desktop-after.png"), animations: "disabled" });

    const opener = desktop.getByRole("button", { name: title, exact: true });
    await opener.click();
    const viewer = desktop.getByRole("dialog", { name: "Image viewer" });
    await viewer.getByRole("img").waitFor();
    const zoom = viewer.locator(".image-lightbox-zoom");
    const initial = await zoom.textContent();
    await viewer.getByRole("button", { name: "Zoom in" }).click();
    assert.notEqual(await zoom.textContent(), initial);
    await desktop.screenshot({ path: join(evidence, "desktop-lightbox.png"), animations: "disabled" });
    await desktop.keyboard.press("Escape");
    await viewer.waitFor({ state: "hidden" });
    assert(await opener.evaluate((button) => document.activeElement === button), "Close restores focus to the thumbnail");

    const phone = await openChat({ browser, url, pane, phone: true });
    await phone.getByRole("button", { name: title, exact: true }).waitFor();
    await phone.locator(".next-chat-mine .next-chat-image").waitFor();
    await phone.waitForFunction(() => Array.from(document.querySelectorAll(".next-chat-image")).filter((node) =>
      node instanceof HTMLImageElement && node.naturalWidth > 0).length >= 2);
    await phone.screenshot({ path: join(evidence, "phone-after.png"), animations: "disabled" });

    if (before) {
      const baseline = await openChat({ browser, url: new URL(before), pane, phone: false });
      await baseline.getByRole("log").getByText("Here is the comparison image I wrote.", { exact: true }).waitFor();
      await baseline.screenshot({ path: join(evidence, "desktop-before.png"), animations: "disabled" });
    }
  } finally { release.resolve(); }
  console.log(`Images passed on live and loaded board Chat (${workspaceId}), including lazy decode, fixed layout, zoom, Escape and focus return.`);
} finally { await browser.close(); }

async function openChat({ browser, url, pane, phone }: { browser: Browser; url: URL; pane: string; phone: boolean }): Promise<Page> {
  const page = await browser.newPage({ viewport: phone ? { width: 393, height: 932 } : { width: 1440, height: 920 },
    isMobile: phone, hasTouch: phone, reducedMotion: "reduce", colorScheme: phone ? "light" : "dark", serviceWorkers: "block" });
  await page.addInitScript((theme) => localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme })), phone ? "light" : "dark");
  const link = new URL("/", url);
  link.searchParams.set("pane", pane);
  link.searchParams.set("view", "chat");
  await page.goto(link.href, { waitUntil: "domcontentloaded" });
  await page.locator(".next-chat-composer").waitFor();
  return page;
}

async function pasteScreenshot({ browser, page, evidence }: { browser: Browser; page: Page; evidence: string }): Promise<void> {
  const source = await browser.newPage({ viewport: { width: 800, height: 450 } });
  await source.setContent(`<style>body{margin:0;background:#ddedfa;color:#142b48;font:24px system-ui} main{margin:36px;padding:38px;background:#fff;border-radius:24px} nav{color:#276e67;font-weight:700} h1{font-size:50px;margin:66px 0 12px} p{color:#465d73}</style>
    <main><nav>FIELD NOTES　 /　 PLAYGROUND</nav><h1>Navigation preview</h1><p>A screenshot pasted from the browser into Chat.</p></main>`);
  const screenshot = await source.screenshot({ path: join(evidence, "pasted-source.png") });
  await source.close();
  const input = page.getByRole("textbox", { name: /Message Claude Code/ });
  await input.fill(prompt);
  await input.evaluate((node, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0))], "navigation.png", { type: "image/png" }));
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
  }, screenshot.toString("base64"));
  await page.getByRole("button", { name: "Send", exact: true }).click();
}
