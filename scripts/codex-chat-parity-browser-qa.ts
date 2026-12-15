/** Recorded Codex 0.167.0 -> real server -> Chat, in an owned fixture pane. */
import "./test-herdr.ts";
import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { z } from "zod";
import type { ConversationResponse } from "../packages/protocol/protocol.ts";
import { parseCodexTranscript } from "../apps/host/agents/codex/codex-transcript-parser.ts";
import { forgetTranscriptState } from "../apps/host/panes/transcript-state.ts";
import { createServer } from "../apps/host/index.ts";
import { herdrRpc, sessionSnapshot, workspaceClose, workspaceCreate } from "../apps/host/herdr/client.ts";
import { shellQuote } from "../apps/host/services/access/machine-security.ts";
import { chromePath } from "./chrome-path.ts";

const root = mkdtempSync(join(tmpdir(), "codex-parity-"));
const fixture = (name: string) => readFileSync(join(import.meta.dir, "../server/fixtures/codex-chat-parity", name), "utf8");
const steeringScreen = fixture("0.167.0-steering.txt").replace("• Messages to be submitted", "  └ Tip: NEW: Prevent sleep while running is now available in /experimental.\n\n• Messages to be submitted");
const lines = fixture("0.167.0.jsonl").trimEnd().split("\n");
const retry = lines.findIndex((line) => line.includes("The missing codex-code-mode-host is now installed"));
const start = lines.slice(0, retry).map((line, index) => line.includes('"type":"task_started"') ? index : -1).filter((index) => index >= 0).at(-1)!;
const steering = lines.findIndex((line) => line.includes("OVS24_CURRENT_STEER:"));
assert(start >= 0 && steering > start, "recording includes the real retry and steering");
const codexHome = join(root, "codex");
const rollout = join(codexHome, "sessions", "rollout.jsonl");
const screen = join(root, "screen.txt");
const evidence = process.env["UI_EVIDENCE_DIR"];
let workspaceId: string | undefined;
let server: ReturnType<typeof createServer> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;

try {
  mkdirSync(join(codexHome, "sessions"), { recursive: true });
  const header = JSON.stringify({ type: "session_meta", payload: { id: "01a1ba42-c8a1-73f0-a727-5b7ad14ddc2f", cwd: root } });
  const persist = (end: number) => writeFileSync(rollout, [header, ...lines.slice(start, end)].join("\n") + "\n");
  persist(steering);
  writeFileSync(screen, steeringScreen);
  const db = new Database(join(codexHome, "state_5.sqlite"));
  db.exec("CREATE TABLE threads (rollout_path TEXT, cwd TEXT, archived INTEGER, agent_role TEXT, updated_at INTEGER)");
  db.query("INSERT INTO threads VALUES (?, ?, 0, NULL, 1)").run(rollout, root);
  db.close();
  mkdirSync(join(root, "bin"));
  const executable = join(root, "bin/codex");
  writeFileSync(executable, '#!/bin/sh\nexec 3<"$1"\nprintf "\\033[2J\\033[H"\ncat "$2"\nwhile IFS= read -r line; do printf "\\033[2J\\033[H"; cat "$2"; done\n');
  chmodSync(executable, 0o755);
  const created = await workspaceCreate({ cwd: root, label: "Codex parity recording" });
  workspaceId = created.workspace.workspace_id;
  const paneId = created.root_pane.pane_id;
  const showScreen = async (text: string) => {
    writeFileSync(screen, text);
    await herdrRpc("pane.send_keys", { pane_id: paneId, keys: ["enter"] });
  };
  await herdrRpc("pane.send_text", { pane_id: paneId, text: `${shellQuote(executable)} ${shellQuote(rollout)} ${shellQuote(screen)}\n` });
  const deadline = Date.now() + 10_000;
  while ((await sessionSnapshot()).panes.find((pane) => pane.pane_id === paneId)?.agent !== "codex") {
    if (Date.now() > deadline) throw new Error("fixture Codex was not detected");
    await Bun.sleep(50);
  }
  await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "codex", state: "working" });
  server = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"), codexHome, tailscaleOwner: null });
  browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ["--no-sandbox"] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, locale: "en-US", serviceWorkers: "block" });
  page.setDefaultTimeout(15_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript((id) => {
    localStorage.setItem("ovis:settings", JSON.stringify({ language: "en" }));
    localStorage.setItem(`ovis:view:${id}`, "chat");
  }, paneId);
  await page.goto(`http://127.0.0.1:${server.port}/?pane=${encodeURIComponent(paneId)}`);
  const log = page.locator(`.pane-frame[data-layout-pane="${paneId}"]`).getByRole("log");
  await log.getByText("Steering · current turn", { exact: true }).waitFor();
  const steerText = "OVS24_CURRENT_STEER: include indigo in the final reply. Keep waiting for release167.";
  assert.equal(await log.getByText(steerText, { exact: true }).count(), 1);
  const capture = async (name: string) => {
    if (!evidence) return;
    mkdirSync(evidence, { recursive: true });
    await page.screenshot({ path: join(evidence, `${name}.png`), animations: "disabled" });
  };
  assert(await log.locator('.work-block-head[aria-expanded="false"]').count() > 0, "completed native work starts compact");
  assert(await log.locator(".work-block-failed").count() > 0, "folded summaries retain failures");
  assert.equal(await log.locator(".chat-turn-duration").count(), 0, "steering does not end its native task");
  await capture("steering-compact");
  assert.equal(await log.locator(".chat-codex-status").count(), 0, "terminal chrome does not add a duplicate status block");
  assert(await log.locator(".work-block.is-live").count() > 0, "Ovis retains its own live work indicator");
  await log.locator('.work-block-head[aria-expanded="false"]').evaluateAll((buttons) => {
    for (const button of buttons) if (button instanceof HTMLButtonElement) button.click();
  });
  await log.locator('.work-row-line > .work-row-head[aria-expanded="false"]').evaluateAll((buttons) => {
    for (const button of buttons) if (button instanceof HTMLButtonElement) button.click();
  });
  await log.locator(".chat-diff-add").filter({ hasText: "+gamma=4" }).waitFor({ state: "attached" });
  assert.match(await log.innerText(), /OVS24_CURRENT_STDERR/);
  assert.match(await log.innerText(), /exit 9/);
  await capture("steering-pending");
  const editHead = log.locator(".work-row").filter({ has: page.locator(".chat-diff-add").filter({ hasText: "+gamma=4" }) }).locator(".work-row-head");
  const editTitle = await editHead.getAttribute("title");
  assert(editTitle);
  const edit = log.locator(".work-row").filter({ has: page.getByTitle(editTitle, { exact: true }) });
  for (const expanded of [false, true]) {
    await edit.locator(".work-row-head").click();
    assert.equal(await edit.locator(".work-row-head").getAttribute("aria-expanded"), String(expanded));
    assert.equal(await edit.locator(".chat-diff-add").filter({ hasText: "+gamma=4" }).count(), expanded ? 1 : 0, "the diff is available once, only when opened");
  }
  await page.locator(".composer-text").focus();
  await log.evaluate((node) => { node.scrollTop = node.scrollHeight; });
  console.log("PASS recorded reads, edits, outputs, exit status and pending steering");

  // Variations of the recording cover message contents and a second unsent terminal draft.
  const bullets = steeringScreen.replace(/  ↳ OVS24_CURRENT_STEER:[^\n]+/, "  ↳ OVS24_BULLETS:\n    • alpha\n    • beta");
  for (const [name, frame] of [["pending-bullets", bullets], ["pending-draft", bullets.replace("OVS24_BULLETS:", "OVS24_DRAFT:").replace("› Ask Codex to do anything", "› Another unsent draft\n  with a second line")]]) {
    await showScreen(frame!);
    const pending = log.locator(".chat-turn-waiting").filter({ hasText: name === "pending-draft" ? "OVS24_DRAFT:" : "OVS24_BULLETS:" });
    await pending.waitFor();
    assert.equal(await log.locator(".chat-codex-status").count(), 0);
    assert.match(await pending.innerText(), /• alpha/);
    assert.match(await pending.innerText(), /• beta/);
    assert.equal(await log.locator(".chat-turn-waiting").count(), 1);
    await capture(name!);
  }
  console.log("PASS pending bullet lists and an additional native draft");

  // The native queue is live terminal state; changing it does not invent a transcript message.
  await showScreen(fixture("0.167.0-queued.txt"));
  try { await log.getByText("Queued · next turn", { exact: true }).waitFor(); }
  catch (error) {
    console.error(await (await fetch(`http://127.0.0.1:${server.port}/api/pane/prompt?pane_id=${encodeURIComponent(paneId)}`)).text());
    console.error(await herdrRpc("pane.read", { pane_id: paneId, source: "detection", format: "text" }));
    await capture("queue-failed");
    throw error;
  }
  await capture("native-queued");
  const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), delivered = Promise.withResolvers<void>();
  let delayed = false;
  await page.route("**/api/pane/prompt?**", async (route) => {
    if (delayed) { await route.continue(); return; }
    delayed = true;
    const response = await route.fetch();
    held.resolve();
    await release.promise;
    await route.fulfill({ response });
    delivered.resolve();
  });
  await held.promise;
  try {
    persist(lines.length);
    await showScreen(fixture("0.167.0-plan.txt"));
    await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "codex", state: "idle" });
    await log.getByText("turquoise", { exact: true }).waitFor();
  } finally { release.resolve(); }
  await delivered.promise;
  assert.equal(await log.getByText(steerText, { exact: true }).count(), 1);
  assert.equal(await log.locator(".chat-turn-waiting").count(), 0);
  assert.equal(await log.getByRole("heading", { name: "Two-step plan: Validate notes.txt", exact: true }).count(), 1);
  await page.getByText("Implement this plan?", { exact: true }).first().waitFor();
  assert.equal(await log.locator(".chat-turn-waiting").count(), 0, "a late pending response cannot resurrect the accepted message");
  await capture("consumed-and-plan");
  console.log("PASS steering consumption, queued reply and native plan prompt");

  writeFileSync(rollout, [header, ...lines.slice(start), fixture("0.167.0-mixed-image.jsonl")].join("\n") + "\n");
  await showScreen("› Ask Codex to do anything\nGPT-6-Luna medium · /workspace/codex-parity\n");
  await page.getByText("Implement this plan?", { exact: true }).first().waitFor({ state: "hidden" });
  await log.getByText("DONE_IMAGE", { exact: true }).waitFor();
  const mixed = log.locator(".chat-turn-agent").filter({ hasText: "DONE_IMAGE" });
  const mixedHead = mixed.locator(".work-block-head");
  assert.equal(await mixedHead.getAttribute("aria-expanded"), "false");
  const thumbnail = mixed.locator(".work-block-line .work-images img");
  await thumbnail.waitFor();
  await thumbnail.evaluate((image) => image instanceof HTMLImageElement ? image.decode() : Promise.reject(new Error("expected image")));
  assert.equal(await thumbnail.evaluate((image) => image instanceof HTMLImageElement && image.naturalWidth), 192);
  assert.equal(await thumbnail.count(), 1, "the mixed exec image stays visible on the folded summary");
  await capture("mixed-image-compact");
  await mixed.locator(".work-block-line .work-image").click();
  const viewer = page.getByRole("dialog", { name: "Image viewer", exact: true });
  await viewer.waitFor();
  await viewer.locator(".image-lightbox-canvas img").evaluate((image) => image instanceof HTMLImageElement ? image.decode() : Promise.reject(new Error("expected image")));
  assert.equal(await viewer.locator(".image-lightbox-canvas img").evaluate((image) => image instanceof HTMLImageElement && image.naturalWidth), 192);
  await viewer.getByRole("button", { name: "Close", exact: true }).click();
  await viewer.waitFor({ state: "detached" });
  await mixedHead.click();
  const viewed = mixed.locator(".work-row-head").filter({ hasText: "Viewed image" });
  await viewed.waitFor();
  assert.equal(await viewed.count(), 1);
  assert.match(await viewed.innerText(), /probe\.png/);
  const wrapper = mixed.locator(".work-row").filter({ has: page.locator(".work-images img, .chat-tool-images img") });
  const imageHead = wrapper.locator(".work-row-head");
  const rawInput = wrapper.locator(".work-row-detail > pre.chat-tool-io");
  assert.equal(await imageHead.getAttribute("aria-expanded"), "false");
  assert.equal(await rawInput.count(), 0);
  await imageHead.click();
  await wrapper.locator(".chat-tool-images img").waitFor();
  assert.match(await wrapper.locator(".work-row-detail > pre.chat-tool-io").innerText(), /tools\.view_image/);
  await mixed.locator('.work-row-line > .work-row-head[aria-expanded="false"]').evaluateAll((buttons) => {
    for (const button of buttons) if (button instanceof HTMLButtonElement) button.click();
  });
  assert.equal(await mixed.locator(".chat-tool-output pre").filter({ hasText: /^IMAGE_COMMAND$/ }).count(), 1);
  assert.equal(await mixed.locator(".chat-tool-images img").count(), 1);
  await capture("mixed-image");
  await wrapper.locator(".work-row-head").click();
  assert.equal(await wrapper.locator(".work-row-detail").count(), 0);
  assert.equal(await wrapper.locator(".work-images img").count(), 1, "closing the image tool restores its thumbnail");
  await mixedHead.click();
  await thumbnail.waitFor();
  await mixed.locator(".work-block-rows").waitFor({ state: "detached" });
  assert.equal(await mixed.locator(".chat-tool-output").count(), 0, "folding the group removes its result panels");
  console.log("PASS mixed command/image thumbnails, native action and expandable results");

  await page.setViewportSize({ width: 390, height: 844 });
  await thumbnail.scrollIntoViewIfNeeded();
  assert.equal(await thumbnail.isVisible(), true, "the folded image remains visible on mobile");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  await capture("mobile");
  assert.deepEqual(errors, []);
  console.log("PASS mobile layout and no browser errors");
  await page.setViewportSize({ width: 1440, height: 1000 });
  writeFileSync(rollout, [header, ...lines.slice(start), fixture("0.169.0-interrupted.jsonl")].join("\n") + "\n");
  await page.reload();
  const interrupted = log.locator(".chat-turn-user").last();
  await interrupted.getByText("Sent after interruption", { exact: true }).waitFor();
  assert.match(await interrupted.innerText(), /STEER_ovis:/);
  assert.equal(await interrupted.getByText("Steering · current turn", { exact: true }).count(), 0);
  await capture("interrupted");
  await page.setViewportSize({ width: 390, height: 844 });
  await interrupted.scrollIntoViewIfNeeded();
  assert.equal(await interrupted.getByText("Sent after interruption", { exact: true }).isVisible(), true);
  await capture("interrupted-mobile");
  await page.setViewportSize({ width: 1440, height: 1000 });
  console.log("PASS interrupted-and-resubmitted Codex input is not labeled steering");
  const replacement = parseCodexTranscript(fixture("0.169.0-interrupted.jsonl")).at(-1);
  assert(replacement?.native_turn_id);
  const later = Array.from({ length: 19 }, (_, index) => [
    { type: "task_started", turn_id: `later-${index}` },
    { type: "user_message", message: `Later task ${index}` },
    { type: "agent_message", message: `Later answer ${index}` },
    { type: "task_complete", turn_id: `later-${index}` },
  ].map((payload) => JSON.stringify({ type: "event_msg", payload }) + "\n").join(""));
  appendFileSync(rollout, JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: replacement.native_turn_id } }) + "\n" + later.slice(0, 9).join(""));
  forgetTranscriptState();
  await page.reload();
  await log.getByText("Later task 8", { exact: true }).waitFor();
  const interruptedHistory = log.locator(".chat-turn-user").filter({ hasText: "STEER_ovis:" }).last();
  await interruptedHistory.getByText("Sent after interruption", { exact: true }).waitFor();
  await interruptedHistory.scrollIntoViewIfNeeded();
  assert.equal(await log.getByText("Sent after interruption", { exact: true }).count(), 1);
  await capture("interrupted-cold-boundary");
  await log.getByText("Steering · current turn", { exact: true }).first().waitFor();
  assert.equal(await interruptedHistory.getByText("Sent after interruption", { exact: true }).count(), 1);

  await log.evaluate((node) => { node.scrollTop = node.scrollHeight; node.dispatchEvent(new Event("scroll")); });
  appendFileSync(rollout, later.slice(9).join(""));
  forgetTranscriptState();
  await page.reload();
  await log.getByText("Later task 18", { exact: true }).waitFor();
  const olderLoaded = page.waitForResponse((response) => new URL(response.url()).searchParams.has("before") && response.ok());
  await page.locator(".chat-older").dispatchEvent("click");
  await olderLoaded;
  await page.locator(".chat-older").filter({ hasText: /^Earlier messages$/ }).waitFor();
  // Mount the loaded page so virtualization cannot hide the label under test.
  await page.setViewportSize({ width: 1440, height: 5000 });
  await interruptedHistory.getByText("Sent after interruption", { exact: true }).waitFor();
  await interruptedHistory.scrollIntoViewIfNeeded();
  assert.equal(await log.getByText("Sent after interruption", { exact: true }).count(), 1);
  await capture("interrupted-older-boundary");
  await page.setViewportSize({ width: 1440, height: 1000 });
  console.log("PASS interruption labels survive cold newest/older page boundaries and history loading without duplicates");
  for (const source of ["error", "stream_error"]) {
    const aborted = fixture("runtime-abort.jsonl").replace('"type":"error"', `"type":"${source}"`);
    writeFileSync(rollout, [header, ...lines.slice(start), fixture("0.167.0-mixed-image.jsonl"), aborted].join("\n") + "\n");
    await page.reload();
    await log.getByText("Show runtime failures.", { exact: true }).waitFor();
    const runtime = log.locator(".chat-turn-agent").last();
    const head = runtime.locator(".work-block-head");
    await head.waitFor();
    await runtime.scrollIntoViewIfNeeded();
    await capture(`runtime-${source}-initial`);
    assert.equal(await head.getAttribute("aria-expanded"), "false");
    assert.match(await runtime.locator(".work-block-failed").innerText(), /1 failed/);
    const notices = runtime.locator(".chat-native-notice");
    assert.deepEqual(await notices.allInnerTexts(), ["Connection interrupted; retrying", "Retry limit reached"]);
    assert.equal(await notices.first().isVisible(), true);
    assert.equal(await notices.last().isVisible(), true);
    for (const expanded of [true, false]) {
      await head.click();
      assert.equal(await head.getAttribute("aria-expanded"), String(expanded));
      assert.deepEqual(await notices.allInnerTexts(), ["Connection interrupted; retrying", "Retry limit reached"], "fold transitions never duplicate native notices");
    }
    await capture(`runtime-${source}-folded`);
  }
  console.log("PASS settled runtime warnings/errors stay visible and counted while work is folded");
  await checkTyping({ page, paneId });
  await capture("typing");
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  server?.stop();
  if (workspaceId) await workspaceClose(workspaceId);
  rmSync(root, { recursive: true, force: true });
}

/** Style work, rather than wall-clock speed: unrelated Settings CSS must not restyle a long turn on each key. */
async function checkTyping({ page, paneId }: { page: Page; paneId: string }): Promise<void> {
  const command = parseCodexTranscript(fixture("0.167.0.jsonl")).flatMap((turn) => turn.parts)
    .find((part) => part.kind === "tool" && part.native && part.name === "exec_command" && part.output.length > 10);
  assert(command?.kind === "tool", "the recording provides a native command for the typing load");
  const count = 1_000;
  const response: ConversationResponse = {
    source: "codex-transcript", history_id: "typing", turns: [
      { role: "user", ts: null, parts: [{ kind: "text", text: "Check the long tool history." }] },
      { role: "assistant", ts: null, native_turn_id: "typing", parts: [
        ...Array.from({ length: count }, (_, index) => ({ ...command, call_id: `typing-${index}`, output: `${command.output}\n`.repeat(30) })),
        { kind: "text", text: "TYPING_PROBE_END", phase: "final_answer" },
      ] },
    ],
  };
  await page.route("**/api/pane/conversation?**", (route) => route.fulfill({ json: response }));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await page.getByText("TYPING_PROBE_END", { exact: true }).waitFor();
  assert.equal(await page.locator('.work-block-head[aria-expanded="false"]').count(), 1, "long finished work starts as one compact summary");
  assert.equal(await page.locator(".chat-tool-output").count(), 0);
  await page.locator(".work-block-head").click();
  await page.locator('.work-row-line > .work-row-head[aria-expanded="false"]').evaluateAll((buttons) => {
    for (const button of buttons) if (button instanceof HTMLButtonElement) button.click();
  });
  assert.equal(await page.locator(".work-row").count(), count, "the results stay rendered during typing");
  assert.equal(await page.locator(".chat-tool-output").count(), count, "the stress check still mounts every output");
  const input = page.locator(`.pane-frame[data-layout-pane="${paneId}"] .composer-text`);
  await input.fill("");
  await input.focus();
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const cdp = await page.context().newCDPSession(page);
  const trace: unknown[] = [];
  cdp.on("Tracing.dataCollected", ({ value }: { value: unknown[] }) => trace.push(...value));
  const text = "This is a short typing check with a few words to see whether the input stays responsive. ";
  try {
    await cdp.send("Tracing.start", { categories: "devtools.timeline", transferMode: "ReportEvents" });
    try { await input.pressSequentially(text); }
    finally {
      const done = new Promise<void>((resolve) => cdp.once("Tracing.tracingComplete", () => resolve()));
      await cdp.send("Tracing.end");
      await done;
    }
  } finally { await cdp.detach(); }
  assert.equal(await input.inputValue(), text, "typing retains every character");
  const parsed = z.array(z.object({ name: z.string(), args: z.object({ elementCount: z.number().optional() }).optional(), dur: z.number().optional() })).safeParse(trace);
  assert(parsed.success, "Chrome returned valid trace events");
  const updates = parsed.data.filter((event) => event.name === "UpdateLayoutTree");
  assert(updates.some((event) => (event.args?.elementCount ?? 0) > 0), "the trace captured style recalculation");
  const styled = updates.reduce((sum, event) => sum + (event.args?.elementCount ?? 0), 0);
  const perKey = styled / text.length;
  const styleMs = updates.reduce((sum, event) => sum + (event.dur ?? 0), 0) / 1_000;
  console.log(`Typing ${count} tool rows: ${perKey.toFixed(1)} styled elements/key, ${styleMs.toFixed(1)} ms style work for ${text.length} keys`);
  if (evidence) writeFileSync(join(evidence, "typing.json"), JSON.stringify({ tools: count, keys: text.length, styled, perKey, styleMs }, null, 2));
  // The old selectors restyle ~15,000 elements/key; allow unrelated rendering without a timing-dependent limit.
  assert(perKey < count * 2, `typing restyled the pane subtree: ${perKey.toFixed(1)} elements/key`);
  console.log("PASS long Chat typing avoids full-pane style recalculation and retains the draft");
}
