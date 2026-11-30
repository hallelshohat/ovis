import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { z } from "zod";
import { chromePath } from "./chrome-path.ts";

const out = await mkdtemp(join(tmpdir(), "ovis-chat-benchmark-"));
const SAMPLES = 120;
const CACHE_BUDGET = 300;
const COLD_BUDGET = 1_000;

try {
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "chat-benchmark-fixture.tsx")], outdir: out, target: "browser",
    define: { "process.env.NODE_ENV": '"production"', __APP_VERSION__: '"benchmark"', __APP_REVISION__: 'null', __HERDR_TEST_HOOKS__: 'false' },
  });
  assert.ok(build.success, build.logs.map(String).join("\n"));
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/") return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/chat-benchmark-fixture.css"><div id="root"></div><script type="module" src="/chat-benchmark-fixture.js"></script>', { headers: { "content-type": "text/html" } });
    if (path.startsWith("/api/")) return Response.json({});
    if (path === "/favicon.ico") return new Response(null, { status: 204 });
    if (path.includes("..")) return new Response(null, { status: 404 });
    return new Response(Bun.file(join(out, path.slice(1))));
  } });
  try {
    const browser = await chromium.launch({ executablePath: chromePath(), args: ["--disable-background-timer-throttling"] });
    try {
      const viewports = [{ width: 1440, height: 900 }, { width: 393, height: 852 }];
      const updateUrl = new URL("?updates=1", server.url);
      const evidence = process.env["CHAT_EVIDENCE_DIR"];
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        for (const viewport of viewports) {
          const phone = viewport.width < 500;
          for (const theme of ["light", "dark"]) {
            const page = await browser.newPage({ viewport, isMobile: phone, hasTouch: phone, reducedMotion: "reduce" });
            try {
              await page.addInitScript((theme) => {
                localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme }));
              }, theme);
              await openActivityExample({ page, url: updateUrl });
              await page.screenshot({ path: join(evidence, `update-headings-${viewport.width}-${theme}.png`) });
            } finally { await page.close(); }
          }
        }
      }
      for (const viewport of viewports) {
        const page = await browser.newPage({ viewport, reducedMotion: "no-preference" });
        try {
          await openActivityExample({ page, url: updateUrl });
          await checkActivityHeadings(page);
          await measure({ page, viewport, url: server.url.toString() });
        }
        finally { await page.close(); }
        const phone = viewport.width < 500;
        const composer = await browser.newPage({ viewport, isMobile: phone, hasTouch: phone });
        try { await checkComposer({ page: composer, url: server.url, phone }); }
        finally { await composer.close(); }
      }
    } finally { await browser.close(); }
  } finally { server.stop(true); }
} finally { await rm(out, { recursive: true, force: true }); }

async function openActivityExample({ page, url }: { page: Page; url: URL }): Promise<void> {
  await page.goto(url.toString(), { waitUntil: "domcontentloaded" });
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForFunction(() => {
    const log = document.querySelector('[role="log"]');
    const first = log?.querySelector(".next-chat-activity-summary");
    const last = Array.from(log?.querySelectorAll(".next-chat-message") ?? []).at(-1);
    if (!log || !first || !last?.textContent?.includes("The deployment is healthy.")) return false;
    const viewport = log.getBoundingClientRect();
    return first.getBoundingClientRect().top >= viewport.top && last.getBoundingClientRect().bottom <= viewport.bottom;
  });
}

async function checkActivityHeadings(page: Page): Promise<void> {
  const headings = page.locator(".next-chat-activity-summary");
  const examples = [
    ["The deployment checkout has local chat edits.", "before updating it."],
    ["The managed server is back on 7317", "without errors."],
    ["The final check passed.", "passed."],
  ] as const;
  for (const [start, end] of examples) {
    const group = headings.filter({ hasText: start });
    assert.equal(await group.getAttribute("aria-expanded"), "false");
    const layout = await group.locator(".next-chat-activity-heading").evaluate((heading, end) => {
      const text = heading.firstChild;
      if (!(text instanceof Text) || !text.data.endsWith(end)) throw new Error("Missing heading end");
      const range = document.createRange();
      range.selectNodeContents(heading);
      const lines = [...range.getClientRects()];
      const first = lines[0];
      const last = lines.at(-1);
      const bounds = heading.getBoundingClientRect();
      if (!first || !last) throw new Error("Missing heading bounds");
      return {
        readable: lines.every((line) => line.right <= bounds.right + 1) && last.bottom <= bounds.bottom + 1,
        wraps: first.top < last.top,
      };
    }, end);
    assert.ok(layout.readable, `Folded heading hides its end: ${start}`);
    if (start !== "The final check passed." && page.viewportSize()?.width === 393) assert.ok(layout.wraps);
    assert.equal(await group.getByText("More", { exact: true }).count(), 0);
    if (start === "The final check passed.") {
      const metadata = group.locator(".next-chat-activity-meta[data-inline=true]");
      await metadata.waitFor();
      const headingBounds = await group.locator(".next-chat-activity-heading").boundingBox();
      const metaBounds = await metadata.boundingBox();
      const chevron = await group.locator(".next-chat-tool-chevron").boundingBox();
      assert.ok(headingBounds && metaBounds && chevron);
      assert.ok(Math.abs(headingBounds.y - metaBounds.y) <= 1);
      assert.ok(Math.abs(headingBounds.y + headingBounds.height / 2 - chevron.y - chevron.height / 2) <= 1);
    }
  }
  assert.match(await headings.first().innerText(), /1 step/);
  const long = headings.filter({ hasText: "For the handoff" });
  const more = long.getByText("More", { exact: true });
  await more.waitFor();
  const meta = long.locator(".next-chat-activity-meta[data-inline=false]");
  const preview = long.locator(".next-chat-activity-preview");
  const previewBounds = await preview.boundingBox();
  const metaBounds = await meta.boundingBox();
  assert.ok(previewBounds && metaBounds);
  assert.ok(Math.abs(previewBounds.x + previewBounds.width - metaBounds.x - metaBounds.width) <= 1);
  assert.ok(Math.abs(previewBounds.y + previewBounds.height - metaBounds.y) <= 1);
  assert.equal(await preview.evaluate((element) => element.clientHeight),
    await preview.evaluate((element) => Math.round(parseFloat(getComputedStyle(element).lineHeight) * 4)));
  await more.click();
  const full = page.locator(".next-chat-activity-update").getByText(/The handoff notes are ready/);
  await full.waitFor();
  await long.press("Enter");
  await more.waitFor();
  assert.equal(await long.getAttribute("aria-expanded"), "false");

  const managed = headings.filter({ hasText: "The managed server is back on 7317" });
  const widths = await managed.locator(".next-chat-activity-heading").evaluate((heading) => {
    const button = heading.closest("button");
    if (!button) throw new Error("Missing update disclosure");
    const range = document.createRange();
    range.selectNodeContents(heading);
    const widths = new Map<number, string>();
    for (let width = 280; width >= 140 && !widths.has(5); width -= 4) {
      button.style.inlineSize = `${width}px`;
      widths.set(range.getClientRects().length, button.style.inlineSize);
    }
    button.style.removeProperty("inline-size");
    return { four: widths.get(4), five: widths.get(5) };
  });
  assert.ok(widths.four && widths.five, "resize covers the four-line preview boundary");
  const managedMore = managed.getByText("More", { exact: true });
  await managed.evaluate((button, width) => { button.style.inlineSize = width; }, widths.five);
  await managedMore.waitFor();
  await managed.evaluate((button, width) => { button.style.inlineSize = width; }, widths.four);
  await managedMore.waitFor({ state: "hidden" });
  console.log(`PASS folded update headings at ${page.viewportSize()?.width}px, metadata placement, and More on overflow`);
}

async function measure({ page, viewport, url }: { page: Page; viewport: { width: number }; url: string }): Promise<void> {
  const requestedDelay = process.env["CHAT_BENCH_COLD_DELAY"];
  if (requestedDelay) url += `?coldDelay=${encodeURIComponent(requestedDelay)}`;
  await page.addInitScript(() => { performance.mark("chat-navigation"); });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const cold = await visibleChat(page);
  const evidence = process.env["CHAT_EVIDENCE_DIR"];
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await page.locator(".next-chat-activity-summary").filter({ hasText: "The board had already switched panes" }).click();
    const diff = page.locator(".next-chat-tool-summary").filter({ hasText: "server/chat-space.ts" });
    await diff.click();
    await page.locator(".next-chat-diff").waitFor();
    await page.screenshot({ path: join(evidence, `chat-${viewport.width}.png`), animations: "disabled" });
  }
  assert.ok(cold < COLD_BUDGET, `cold paint: ${cold.toFixed(0)} ms`);
  await page.getByRole("button", { name: "Space two" }).click();
  await page.getByRole("heading", { name: "Refine phone navigation" }).waitFor();
  await page.locator('[data-chat-status="ready"][data-chat-source="claude-transcript"] [data-chat-row]').first().waitFor();
  await checkLiveSteps(page);
  await page.evaluate(() => { performance.mark("chat-navigation"); });
  await page.getByRole("button", { name: "Space one" }).evaluate((button) => {
    if (!(button instanceof HTMLButtonElement)) throw new Error("Space one is not a button");
    button.click();
  });
  const warm = await visibleChat(page);
  assert.ok(warm < CACHE_BUDGET, `warm paint: ${warm.toFixed(0)} ms`);
  await checkFinishedSteps(page);
  await checkLiveMotion(page);
  await checkHeldActions(page);
  await page.getByRole("button", { name: "Use 5,000 messages" }).click();
  await page.waitForFunction(() => (document.querySelector(".next-chat-scroll")?.scrollHeight ?? 0) > 200_000);
  await checkVirtualDisclosures(page);
  const motion = await page.evaluate(async (samples) => {
    const scroll = document.querySelector(".next-chat-scroll");
    if (!(scroll instanceof HTMLElement)) throw new Error("No scroll container");
    const frames: number[] = [];
    let maxMounted = 0;
    await new Promise<void>((done) => {
      let last: number | undefined;
      let index = 0;
      const frame = (now: number) => {
        if (last !== undefined) frames.push(now - last);
        last = now;
        scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight - 70 * index;
        maxMounted = Math.max(maxMounted, scroll.querySelectorAll("[data-chat-row]").length);
        if (++index > samples) done();
        else requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
    });
    const sorted = [...frames].sort((a, b) => a - b);
    const elapsed = frames.reduce((sum, value) => sum + value, 0);
    return { fps: frames.length / elapsed * 1_000, p95: sorted[Math.floor(sorted.length * .95)] ?? 0, maxMounted };
  }, SAMPLES);
  assert.ok(motion.fps >= 58 && motion.p95 <= 20, `scroll missed the 60 Hz budget: ${JSON.stringify(motion)}`);
  assert.ok(motion.maxMounted < 100, `too many mounted messages: ${motion.maxMounted}`);
  console.log(JSON.stringify({ width: viewport.width, coldMs: Math.round(cold), warmMs: Math.round(warm), ...motion }));
  await page.getByRole("button", { name: "Show user notices" }).click();
  const user = page.locator(".next-chat-mine .next-chat-bubble");
  for (const notice of ["Stopped", "Background task completed", "Peer message received", "Local command output"]) {
    await user.getByText(notice, { exact: true }).waitFor({ timeout: 4_000 });
  }
  await user.getByRole("button", { name: "Context summary" }).click();
  await user.getByText("Earlier work was summarized.", { exact: true }).waitFor();
  const withSkill = user.filter({ hasText: "Apply the chat skill" });
  await withSkill.getByRole("button", { name: /chat-review/ }).click();
  await withSkill.getByText(".agents/skills/chat-review/SKILL.md", { exact: true }).waitFor();
  console.log("PASS user-role notices, context summary, and text mixed with a skill");
}

async function checkFinishedSteps(page: Page): Promise<void> {
  const groups = page.locator(".next-chat-activity-summary");
  const group = groups.filter({ hasText: "The board had already switched panes" });
  await group.waitFor({ timeout: 3_000 });
  assert.match(await group.innerText(), /The board had already.*4 steps.*2s.*Failed/s);
  const next = groups.filter({ hasText: "Checking the active link again." });
  await next.waitFor();
  assert.match(await next.innerText(), /Checking the active link again.*1 step/s);
  assert.equal(await next.getAttribute("aria-expanded"), "false");
  assert.equal(await group.getAttribute("aria-expanded"), "false");
  const summaries = page.locator(".next-chat-tool-summary");
  assert.equal(await summaries.filter({ hasText: "bun test server/chat-space.test.ts" }).count(), 0);
  await group.press("Enter");
  const failed = summaries.filter({ hasText: "bun test server/chat-space.test.ts" });
  await failed.waitFor();
  assert.match(await failed.innerText(), /Failed.*2s/s);
  assert.equal(await failed.getAttribute("aria-expanded"), "false");
  assert.equal(await page.getByText("Assertion failed", { exact: true }).count(), 0);
  assert.equal(await summaries.filter({ hasText: "Thinking" }).getAttribute("aria-expanded"), "false");
  await page.locator(".next-chat-activity-update").getByText(/The board had already switched panes/).waitFor();
  assert.equal(await summaries.filter({ hasText: "the old session" }).count(), 1, "the narrative preview belongs only to the group");
  assert.equal(await summaries.filter({ hasText: "Interrupted command" }).getAttribute("aria-expanded"), "false");
  await page.getByText("Also cover a Codex restart in the same pane.", { exact: true }).waitFor();
  await page.getByText("I’ll keep the pane open, restart Codex, and assert that the next read uses the new session.", { exact: true }).waitFor();
  await group.press("Enter");
}

async function checkLiveSteps(page: Page): Promise<void> {
  const groups = page.locator(".next-chat-activity-summary");
  await page.getByRole("button", { name: "Inspect bindings", exact: true }).click();
  const previous = groups.filter({ hasText: "First, I’ll check the bindings." });
  await previous.waitFor();
  assert.equal(await previous.getAttribute("aria-expanded"), "true");
  await page.getByRole("button", { name: "Start check" }).click();
  const current = groups.filter({ hasText: "The bindings are ready." });
  const body = current.locator("xpath=..").locator(":scope > .next-chat-tool-content");
  const live = body.getByRole("button", { name: /Bash.*bun test current.*Running/ });
  await live.waitFor();
  assert.equal(await previous.getAttribute("aria-expanded"), "false");
  assert.equal(await current.getAttribute("aria-expanded"), "true");
  assert.equal(await live.getAttribute("aria-expanded"), "true");
  assert.match(await current.innerText(), /1 step/);
  const row = await current.locator("xpath=ancestor::article").getAttribute("data-chat-row");
  const runningHeight = await current.evaluate((button) => button.getBoundingClientRect().height);
  await live.focus();
  await page.getByRole("button", { name: "Finish check" }).evaluate((button) => {
    if (button instanceof HTMLButtonElement) button.click();
  });
  await page.getByText("The project checks passed.", { exact: true }).waitFor();
  await page.getByText("Checking the selected space", { exact: true }).waitFor({ state: "detached" });
  assert.equal(await current.locator("xpath=ancestor::article").getAttribute("data-chat-row"), row);
  assert.equal(await current.evaluate((button) => document.activeElement === button), true);
  assert.equal(await current.getAttribute("aria-expanded"), "false");
  assert.match(await current.innerText(), /1m 23s/);
  assert.equal(await current.evaluate((button) => button.getBoundingClientRect().height), runningHeight);
  assert.equal(await page.getByText(/A longer final result/).count(), 0);

  await current.press("Enter");
  await body.getByText("The bindings are ready. I’m running the project checks.", { exact: true }).waitFor();
  assert.equal(await body.getByRole("button").count(), 1);
  assert.equal(await body.getByText("First, I’ll check the bindings.", { exact: true }).count(), 0);
  const check = body.getByRole("button", { name: /Bash.*bun test current.*Done/ });
  assert.equal(await check.getAttribute("aria-expanded"), "false");
  await check.press("Enter");
  await body.getByText(/A longer final result/).waitFor();
  await page.getByRole("button", { name: "Hide wrapper" }).click();
  assert.equal(await check.getAttribute("aria-expanded"), "true");

  await page.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await body.evaluate((element) => getComputedStyle(element).transitionDuration), "0s");
  await current.press("Enter");
  assert.equal(await current.getAttribute("aria-expanded"), "false");
  await check.waitFor({ state: "detached" });
  await page.emulateMedia({ reducedMotion: "no-preference" });
}

async function checkVirtualDisclosures(page: Page): Promise<void> {
  const scroll = page.locator(".next-chat-scroll");
  const read = page.locator(".next-chat-tool-summary").filter({ hasText: "server/chat-space.ts" });
  await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await page.locator(".next-chat-activity-summary").filter({ hasText: "The board had already switched panes" }).click();
  await read.click();
  await page.locator(".next-chat-diff").waitFor();
  await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight - element.clientHeight - 10_000; });
  await read.waitFor({ state: "detached" });
  await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await read.waitFor();
  assert.equal(await read.getAttribute("aria-expanded"), "true");

  await page.getByRole("button", { name: "Start check" }).click();
  await page.getByText("Checking the selected space").waitFor();
  const anchor = page.locator("[data-chat-row]").filter({ hasText: "Also cover a Codex restart in the same pane." });
  await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight - element.clientHeight - 340; });
  const top = await anchor.evaluate((element) => element.getBoundingClientRect().top);
  await page.getByRole("button", { name: "Finish check" }).click();
  const livePreview = page.getByText("Checking the selected space", { exact: true });
  await livePreview.waitFor({ state: "detached" });
  const after = await anchor.evaluate((element) => element.getBoundingClientRect().top);
  assert.ok(Math.abs(top - after) <= 2, `collapse shifted the visible transcript by ${after - top}px`);
  await scroll.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await page.getByRole("button", { name: "Start check" }).click();
  await page.getByText("Checking the selected space").waitFor();
  await page.getByRole("button", { name: "Finish check" }).click();
  await livePreview.waitFor({ state: "detached" });
  const gap = await scroll.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  assert.ok(gap <= 2, `collapse left the reader ${gap}px from the end`);
}

async function checkComposer({ page, url, phone }: { page: Page; url: URL; phone: boolean }): Promise<void> {
  const upload = z.object({ pane_id: z.string(), name: z.string(), content_type: z.string(), data_base64: z.string().min(1) });
  const requests: z.infer<typeof upload>[] = [];
  const imagePath = "/fixture/With Space/.ovis/paste-20261130-120000-12345678.png";
  const filePath = "/fixture/With Space/.ovis/notes-20261130-120001-12345678.txt";
  await page.route("**/api/pane/image", async (route) => {
    const request = upload.parse(route.request().postDataJSON());
    requests.push(request);
    await route.fulfill({ json: { ok: true, path: request.content_type === "image/png" ? imagePath : filePath } });
  });
  await page.addInitScript(() => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "en", theme: "dark", showQuickReplies: true, quickReplies: ["Check the build"] }));
  });
  await page.goto(url.href);
  const box = page.getByRole("textbox", { name: "Message Codex…" });
  await box.fill("Look at these attachments");
  const screenshot = await page.getByRole("heading", { name: "Fix stale session links" }).screenshot();
  if (phone) {
    const chosen = page.waitForEvent("filechooser");
    await page.getByRole("button", { name: "Attach files" }).tap();
    await (await chosen).setFiles([
      { name: "image.png", mimeType: "image/png", buffer: screenshot },
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("some notes") },
    ]);
  } else {
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: url.origin });
    await box.evaluate(async (element, base64) => {
      element.focus();
      const image = new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], { type: "image/png" });
      await navigator.clipboard.write([new ClipboardItem({ "image/png": image })]);
    }, screenshot.toString("base64"));
    await page.keyboard.press(process.platform === "darwin" ? "Meta+v" : "Control+v");
    await box.evaluate((element) => {
      const data = new DataTransfer();
      data.items.add(new File(["some notes"], "notes.txt", { type: "text/plain" }));
      data.items.add(new File(["discard"], "discard.txt", { type: "text/plain" }));
      element.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: data }));
    });
    await page.getByRole("button", { name: "Remove discard.txt", exact: true }).click();
  }
  const attachments = page.getByRole("group", { name: "Attached files" });
  const preview = attachments.getByRole("img");
  await preview.waitFor();
  await page.waitForFunction(() => document.querySelector<HTMLImageElement>(".next-chat-attachment img")?.naturalWidth);
  await attachments.getByRole("button", { name: "Remove notes.txt", exact: true }).waitFor();
  await page.getByRole("group", { name: "Quick replies" }).getByRole("button", { name: "Check the build", exact: true }).click();
  await page.locator("[data-chat-row]").getByText("Check the build", { exact: true }).waitFor();
  assert.equal(await box.inputValue(), "Look at these attachments");
  assert.equal(requests.length, 0, "staging files or sending a quick reply must not upload them");
  const evidence = process.env["CHAT_EVIDENCE_DIR"];
  if (evidence) await page.screenshot({ path: join(evidence, phone ? "chat-composer-phone.png" : "chat-composer-desktop.png") });
  await page.route("**/api/pane/conversation/image?*", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    assert.equal(query.get("pane_id"), "one");
    assert.equal(query.get("path"), imagePath);
    await route.fulfill({ body: screenshot, contentType: "image/png" });
  });
  await page.getByRole("button", { name: "Send", exact: true }).click();
  const pending = page.locator(".next-chat-pending");
  await pending.getByText(`@${filePath} Look at these attachments`, { exact: true }).waitFor();
  const pendingImage = pending.getByRole("img", { name: imagePath });
  await pendingImage.evaluate((image) => {
    if (!(image instanceof HTMLImageElement)) throw new Error("Expected an image preview");
    return image.decode();
  });
  await attachments.waitFor({ state: "detached" });
  assert.deepEqual(requests.map(({ pane_id, content_type }) => ({ pane_id, content_type })), [
    { pane_id: "one", content_type: "image/png" },
    { pane_id: "one", content_type: "text/plain" },
  ]);
  console.log(`PASS ${phone ? "phone picker" : "desktop screenshot paste and mixed drop"}, guarded send and quick replies`);
}

async function visibleChat(page: Page): Promise<number> {
  await page.locator('[data-chat-status="ready"] [data-chat-row]').first().waitFor({ timeout: 4_000 });
  return page.evaluate(() => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => {
    const start = performance.getEntriesByName("chat-navigation").at(-1)?.startTime ?? 0;
    done(performance.now() - start);
  }))));
}

async function checkLiveMotion(page: Page): Promise<void> {
  const sample = "Also test the restarted agent.";
  await page.getByRole("textbox", { name: "Message Codex…" }).fill(sample);
  await page.getByRole("button", { name: "Send" }).click();
  await page.locator(".next-chat-pending").filter({ hasText: sample }).waitFor();
  await page.getByText("The restart check passes. The conversation now opens from the current session.").waitFor();
  assert.equal(await page.getByText(sample, { exact: true }).count(), 1, "the optimistic row should reconcile to one transcript row");
  assert.equal(await page.locator(".next-chat-caret").count(), 1);
}

async function checkHeldActions(page: Page): Promise<void> {
  for (const [action, sample] of [["Send now", "Held test: send"], ["Discard", "Held test: discard"]] as const) {
    await page.getByRole("textbox", { name: "Message Codex…" }).fill(sample);
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const pending = page.locator(".next-chat-pending").filter({ hasText: sample });
    await pending.getByText("The turn ended.").waitFor();
    const control = pending.getByRole("button", { name: action, exact: true });
    await control.click();
    if (action === "Send now") {
      await pending.getByText("The agent is busy.").waitFor();
      await control.click();
      await page.locator("[data-chat-row]").getByText(sample, { exact: true }).waitFor();
    }
    await pending.waitFor({ state: "detached" });
    assert.equal(await page.getByText(sample, { exact: true }).count(), action === "Send now" ? 1 : 0);
  }
}
