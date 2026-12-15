/** Long workspace titles wrap in full, in both row settings, both themes, desktop widths and the phone drawer. */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { demoPullRequests } from "../apps/web/site/demo/pullRequests.ts";
import panes from "../apps/web/site/demo/fixtures/panes.json";
import { buildDemoApp } from "./demo-build.ts";
import { serveDemo } from "./demo-server.ts";
import { chromePath } from "./chrome-path.ts";

const app = mkdtempSync(join(tmpdir(), "ovis-sidebar-readable-"));
const evidence = process.env["UI_EVIDENCE_DIR"];
const labels = {
  w1C: "main",
  w1D: "MAIN-348 RD-15244 W4: MCP ticket tools on the generic API",
  w1H: "MAIN-348 RD-15244 W4: MCP ticket tools on the generic API",
  w1J: "MAIN-12 MAIN-12 RD-130 Shorten slow analysis stages",
  w1K: "InvestigateAnUnbrokenWorkspaceTitleThatMustWrapInsideTheSidebar",
  w1L: "Cut integration test time in CI by five times",
};
const example = demoPullRequests("api").pull_requests[0]!;
const pullRequests = Array.from({ length: 16 }, (_, index) => ({
  ...example, number: 1754 + index, repo: "acme/infrastructure", own: false,
  url: `https://github.com/acme/infrastructure/pull/${1754 + index}`,
}));

// Rewrite only the demo transport, including its repeated roster events, never a live session.
const patch = `(() => {
  const labels = ${JSON.stringify(labels)}, prs = ${JSON.stringify(pullRequests)};
  const ownFetch = window.fetch.bind(window), OwnEvents = window.EventSource;
  const json = (value) => new Response(JSON.stringify(value), { headers: { "content-type": "application/json" } });
  const roster = (machines) => machines.map((machine) => {
    const copy = structuredClone(machine);
    for (const workspace of copy.snapshot?.workspaces ?? []) if (labels[workspace.workspace_id]) workspace.label = labels[workspace.workspace_id];
    for (const pane of copy.snapshot?.panes ?? []) if (labels[pane.workspace_id]) pane.label = labels[pane.workspace_id];
    return copy;
  });
  window.EventSource = class extends EventTarget {
    constructor(url, options) {
      super(); this.inner = new OwnEvents(url, options); this.readyState = 1;
      this.inner.onmessage = (event) => {
        const value = JSON.parse(event.data); // no-smell: trusted demo fixture events, not external input.
        if (value.type === "machines") value.machines = roster(value.machines);
        this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(value) }));
      };
      this.inner.onerror = (event) => this.onerror?.(event);
      this.inner.onopen = (event) => this.onopen?.(event);
    }
    close() { this.inner.close(); this.readyState = 2; }
  };
  window.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.pathname === "/api/machines") {
      const value = await (await ownFetch(input, init)).json();
      return json({ ...value, machines: roster(value.machines) });
    }
    if (url.pathname.endsWith("/pane/pull-requests")) {
      const byPane = { ${JSON.stringify(panes.web)}: prs, ${JSON.stringify(panes.omp)}: prs, ${JSON.stringify(panes.flaky)}: [{ ...prs[0], own: true }] };
      const shown = byPane[url.searchParams.get("pane_id")] ?? [];
      return json({ gh: "ok", pull_requests: shown, events: [], linked: shown.length });
    }
    return ownFetch(input, init);
  };
})();`;

const row = ({ page, id }: { page: Page; id: string }) => page.locator(`.workspace-group[data-workspace="${id}"] > .workspace-header`);

async function checkLayout({ page, phone }: { page: Page; phone: boolean }): Promise<void> {
  const width = async (id: string) => row({ page, id }).locator(".workspace-name").evaluate((el) => el.getBoundingClientRect().width);
  assert.equal(await width("w1D"), await width("w1H"), "equal titles get equal width");
  assert.ok(await width("w1D") >= 100, "even the narrowest sidebar leaves readable title space");
  for (const [id, label] of Object.entries(labels)) {
    const header = row({ page, id });
    assert.equal(await header.locator(".workspace-name").innerText(), label, `${id} shows its label`);
    const metrics = await header.evaluate((el) => {
      const name = el.querySelector<HTMLElement>(".workspace-name")!;
      const inside = (selector: string) => {
        const outer = el.getBoundingClientRect(), box = el.querySelector(selector)?.getBoundingClientRect();
        return !box || box.width === 0 || (box.left >= outer.left - 0.5 && box.right <= outer.right + 0.5 && box.top >= outer.top - 0.5 && box.bottom <= outer.bottom + 0.5);
      };
      return { overflow: el.scrollWidth > el.clientWidth + 1, nowrap: getComputedStyle(name).whiteSpace === "nowrap",
        clipped: name.scrollHeight > name.clientHeight + 1 || name.scrollWidth > name.clientWidth + 1,
        lines: name.getBoundingClientRect().height / parseFloat(getComputedStyle(name).lineHeight),
        height: el.getBoundingClientRect().height, minHeight: parseFloat(getComputedStyle(el).minHeight),
        status: inside(":scope > .workspace-select > .sidebar-pane-meta"), menu: inside(":scope > .workspace-actions") };
    });
    assert.equal(metrics.overflow, false, `${id} has no horizontal overflow`);
    assert.ok(!metrics.nowrap && !metrics.clipped, `${id} shows its whole title`);
    assert.ok(metrics.status && metrics.menu, `${id} keeps its status and menu inside the row`);
    if (id === "w1C") assert.ok(Math.abs(metrics.height - metrics.minHeight) < 0.5, `a short title keeps the row height (${metrics.height} vs ${metrics.minHeight})`);
    if (id === "w1D" && (phone || await page.locator(".sidebar").evaluate((el) => el.getBoundingClientRect().width) === 240)) {
      assert.ok(metrics.lines >= 1.95, `the long title wraps onto more lines (${metrics.lines})`);
    }
  }
  assert.equal(await page.locator('.worktree-children .workspace-group[data-workspace="w1D"]').count(), 1, "worktree nesting survives");
  assert.equal(await page.locator('.sidebar-pinned .workspace-group[data-workspace="w1J"]').count(), 1, "pinned rows use the same layout");
}

try {
  await buildDemoApp(app);
  writeFileSync(join(app, "sidebar-readable.js"), patch);
  const index = join(app, "index.html");
  writeFileSync(index, readFileSync(index, "utf8").replace(/<script type="module"/, '<script src="./demo-transport.js"></script><script src="./sidebar-readable.js"></script><script type="module"'));
  const server = serveDemo(app, { prefix: "/" });
  try {
    const browser = await chromium.launch({ executablePath: chromePath(), headless: true, args: ["--no-sandbox"] });
    try {
      for (const theme of ["dark", "light"] as const) for (const rows of ["one", "two"] as const) for (const size of [240, 320, 520, "phone"] as const) {
        const phone = size === "phone";
        const context = await browser.newContext({ viewport: { width: phone ? 390 : 1440, height: 1000 }, isMobile: phone, hasTouch: phone, locale: "en-US", colorScheme: theme });
        try {
          await context.addInitScript(({ theme, rows, size }) => {
            if (sessionStorage.getItem("readable-seeded")) return;
            sessionStorage.setItem("readable-seeded", "1");
            localStorage.setItem("ovis:settings", JSON.stringify({ theme, sidebarRows: rows, language: "en", sidebarAgentTree: false }));
            localStorage.setItem("ovis:agents-collapsed", "1");
            localStorage.setItem("ovis:sidebar-agent-pins", JSON.stringify(["local:workspace:w1J"]));
            if (typeof size === "number" && size !== 320) localStorage.setItem("ovis:sidebar-width", String(size));
          }, { theme, rows, size });
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(`http://127.0.0.1:${server.port}/?pane=${encodeURIComponent(panes.api)}`);
          if (phone) await page.getByRole("button", { name: "Open workspace list", exact: true }).click();
          await row({ page, id: "w1D" }).locator(".workspace-name").waitFor();
          await page.evaluate(() => document.fonts.ready);
          await page.mouse.move(-20, -20);
          if (!phone) assert.equal(await page.locator(".sidebar").evaluate((el) => el.getBoundingClientRect().width), size);
          if (evidence) {
            mkdirSync(evidence, { recursive: true });
            await page.locator(".sidebar").screenshot({ path: join(evidence, `sidebar-${theme}-${rows}-${size}.png`), animations: "disabled" });
          }
          await checkLayout({ page, phone });
          if (phone) {
            await row({ page, id: "w1D" }).getByRole("button", { name: /^More for/ }).click();
            const head = page.locator(".row-menu-target-name").first();
            assert.equal(await head.innerText(), labels.w1D, "the row menu header names the row");
            assert.ok(await head.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1 && getComputedStyle(el).whiteSpace !== "nowrap"), "the row menu header shows the whole title");
            if (evidence) await page.screenshot({ path: join(evidence, `menu-${theme}-${rows}-phone.png`), animations: "disabled" });
          }
          if (!phone) {
            const target = row({ page, id: "w1D" });
            await target.hover();
            assert.ok(await target.getByRole("button", { name: /^More for/ }).isVisible(), "hover keeps the menu reachable");
            if (evidence && size === 320) await page.locator(".sidebar").screenshot({ path: join(evidence, `sidebar-${theme}-${rows}-${size}-hover.png`), animations: "disabled" });
            await target.locator(".workspace-select").focus();
            await page.keyboard.press("Enter");
            assert.equal(await target.locator(".workspace-select").getAttribute("aria-current"), "true", "keyboard selection still works");
            const edge = page.getByRole("separator", { name: "Resize sidebar", exact: true });
            await edge.focus();
            await page.keyboard.press("Home");
            await page.keyboard.press("ArrowRight");
            assert.equal(await page.evaluate(() => localStorage.getItem("ovis:sidebar-width")), "256");
            await page.reload();
            await row({ page, id: "w1D" }).locator(".workspace-name").waitFor();
            assert.equal(await edge.getAttribute("aria-valuenow"), "256", "width survives reload");
          }
          assert.deepEqual(errors, []);
          console.log(`PASS readable sidebar: ${theme}, ${rows}, ${size}`);
        } finally { await context.close(); }
      }
    } finally { await browser.close(); }
  } finally { await server.stop(true); }
} finally { rmSync(app, { recursive: true, force: true }); }
