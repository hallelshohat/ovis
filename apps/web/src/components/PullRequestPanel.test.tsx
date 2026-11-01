import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { act, createElement } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";

import { PullRequestPanel } from "./PullRequestPanel.tsx";
import { paneStorageId } from "../../../../packages/protocol/machines.ts";
import type { PullRequestCheckLog, PullRequestView } from "../../../../packages/protocol/pull-request.ts";
import { composerDraftKey, composerDrafts } from "../lib/composerDraft.ts";
import { MachineContext } from "../lib/machineContext.tsx";
import { paneLifetimes } from "../lib/paneLifetime.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { fixRequest, orderChecks, PrHeaderButton, PrSheet, PullRequestPanel } from "./PullRequestPanel.tsx";

Object.defineProperty(navigator, "languages", { configurable: true, value: ["en-US"] });

const pr = (number: number, over: Partial<PullRequest>): PullRequest => ({
  url: `https://github.com/acme/api/pull/${number}`, number, repo: "acme/api", own: true, title: `PR ${number}`,
  state: "open", checks: "passing", review: "none", check_runs: [], head: "feat", base: "main", additions: 4, deletions: 1,
  created_at: "2026-10-28T13:00:00Z", merged_at: null, closed_at: null, updated_at: "2026-10-28T13:00:00Z", ...over,
});
const failing = pr(88, { own: false, repo: "acme/client-sdk", url: "https://github.com/acme/client-sdk/pull/88", title: "Send Idempotency-Key from the SDK", checks: "failing", check_runs: [{ name: "Fast checks", state: "passing", url: null }, { name: "Integration and browser", state: "failing", url: null }] });
const scenario: PanePullRequests = { gh: "ok", linked: 0, events: [], pull_requests: [pr(1925, { state: "merged", merged_at: "2026-10-28T13:41:00Z" }), pr(1931, { checks: "pending" }), failing].sort(byAttention) };
const render = (data: PanePullRequests) => renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(PullRequestPanel, { data, machineId: "local", paneId: "w1C:p1", agentName: "Claude" }) }));

describe("the pull request panel", () => {
  it("leads with the PR that needs the person, then the open rest, then the ended ones", () => {
    const html = render(scenario);
    expect(html).toContain(">Open · 2</span>");
    expect(html).toContain(">Needs attention first</span>");
    expect(html.indexOf("client-sdk#88")).toBeLessThan(html.indexOf("#1931"));
    expect(html.indexOf("#1931")).toBeLessThan(html.indexOf("Earlier in this chat</span>"));
    expect(html.indexOf("Earlier in this chat</span>")).toBeLessThan(html.indexOf("#1925"));
    expect(html).toContain('class="pr-card is-lead is-failing"');
    expect(html).toContain(">Ask Claude to fix</button>");
    expect(html).not.toContain("Squash and merge");
  });

  it("offers a merge only on an open lead with green checks", () => {
    const html = render({ gh: "ok", linked: 0, events: [], pull_requests: [pr(1931, { review: "approved", check_runs: [{ name: "Fast checks", state: "passing", url: null }] })] });
    expect(html).toContain(">Squash and merge</button>");
    expect(html).toContain("Approved");
  });

  it("puts failing and running checks first and sums them up above the list", () => {
    const runs: PullRequest["check_runs"] = [
      { name: "a", state: "passing", url: null }, { name: "b", state: "failing", url: null },
      { name: "c", state: "pending", url: null }, { name: "d", state: "passing", url: null },
    ];
    expect(orderChecks(runs).map(({ run }) => run.name)).toEqual(["b", "c", "a", "d"]);
    const html = render({ gh: "ok", linked: 0, events: [], pull_requests: [pr(9146, { checks: "failing", check_runs: runs })] });
    expect(html).toContain('<p class="pr-checks-summary">2 passed · 1 running · 1 failed</p>');
    expect(html.indexOf(">b</span>")).toBeLessThan(html.indexOf(">c</span>"));
    expect(html.indexOf(">c</span>")).toBeLessThan(html.indexOf(">a</span>"));
    expect(html).toContain('title="b"');
    expect(html).toContain('<ul class="pr-checks" aria-label="Checks" tabindex="0">');
  });

  it("keys checks that share a name apart, so live updates never keep a stale row", () => {
    const runs: PullRequest["check_runs"] = [
      { name: "Build", state: "passing", url: null }, { name: "Build", state: "passing", url: null }, { name: "Integration", state: "failing", url: null },
    ];
    const keys = orderChecks(runs).map(({ key }) => key);
    expect(new Set(keys).size).toBe(3);
    expect(keys[0]).toBe("Integration\u00000");
  });

  it("leaves states no check is in out of the summary", () => {
    const html = render({ gh: "ok", linked: 0, events: [], pull_requests: [pr(1, { check_runs: [{ name: "Fast checks", state: "passing", url: null }] })] });
    expect(html).toContain('<p class="pr-checks-summary">1 passed</p>');
  });

  it("says why there are none when gh cannot answer", () => {
    const html = render({ gh: "missing", linked: 1, events: [], pull_requests: [] });
    expect(html).toContain("GitHub CLI not found");
    expect(html).not.toContain("pr-card");
  });

  it("asks to fix the failing checks by name, for the person to send", () => {
    expect(fixRequest(failing)).toBe("These checks failed on client-sdk#88 (Send Idempotency-Key from the SDK): Integration and browser. Please fix them and push the branch.");
  });

  it("gives a way in to why when the chat wrote links gh cannot read, and stays quiet otherwise", () => {
    const button = (data: PanePullRequests) => renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(PrHeaderButton, { data, expanded: false, controls: "pull-requests", onToggle: () => {} }) }));
    const unread = button({ gh: "missing", linked: 2, events: [], pull_requests: [] });
    expect(unread).toContain('class="pr-header-button is-unread"');
    expect(unread).toContain('aria-label="Pull requests: GitHub CLI not found"');
    expect(button({ gh: "missing", linked: 0, events: [], pull_requests: [] })).toBe("");
    expect(button({ gh: "ok", linked: 0, events: [], pull_requests: [] })).toBe("");
  });

  it("gives the sheet the id the header button controls", () => {
    const html = renderToStaticMarkup(createElement(SettingsProvider, { children: createElement(PrSheet, { data: scenario, machineId: "local", paneId: "w1C:p1", agentName: "Claude", onClose: () => {} }) }));
    expect(html).toContain('id="pull-requests" class="modal pr-sheet"');
  });
});
