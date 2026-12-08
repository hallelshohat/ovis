import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import * as i18n from "../lib/i18n.ts";

await mock.module("../lib/i18n.ts", () => ({ ...i18n, useT: () => i18n.t }));
const { RunTimer } = await import("./Transcript.tsx");

const NOW = 1_800_000_000_000;
let clock = NOW;
let page: Page;
let nowSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  page = openPage();
  clock = NOW;
  jest.useFakeTimers();
  nowSpy = spyOn(Date, "now").mockImplementation(() => clock);
});

afterEach(async () => {
  nowSpy.mockRestore();
  jest.useRealTimers();
  await page.close();
});

function view() {
  const timer = page.container.querySelector("small.next-chat-run-timer");
  const progress = timer?.querySelector("progress");
  return {
    text: timer?.querySelector("span")?.textContent,
    near: timer?.hasAttribute("data-near"),
    label: timer?.getAttribute("aria-label"),
    progress: progress ? { value: Number(progress.getAttribute("value")), max: Number(progress.getAttribute("max")) } : undefined,
  };
}

async function render(props: { startedAtMs: number; timeoutMs: number | null }) {
  await page.render(<RunTimer {...props} />);
  return view();
}

test("shows elapsed time against the timeout with a bar", async () => {
  const shown = await render({ startedAtMs: NOW - 134_000, timeoutMs: 600_000 });
  expect(shown).toMatchObject({ text: "2m 14s / 10m", near: false, progress: { value: 134_000, max: 600_000 } });
  expect(shown.label).toBe("Running for 2m 14s of its 10m timeout");
});

test("marks a command past 80% of its timeout", async () => {
  expect((await render({ startedAtMs: NOW - 479_000, timeoutMs: 600_000 })).near).toBe(false);
  expect((await render({ startedAtMs: NOW - 480_000, timeoutMs: 600_000 })).near).toBe(true);
});

test("keeps counting past the timeout with the bar full", async () => {
  expect(await render({ startedAtMs: NOW - 662_000, timeoutMs: 600_000 })).toMatchObject({
    text: "11m 2s / 10m", near: true, progress: { value: 600_000, max: 600_000 },
  });
});

test("shows zero when the browser clock is behind the agent's", async () => {
  expect(await render({ startedAtMs: NOW + 5_000, timeoutMs: 120_000 })).toMatchObject({ text: "0s / 2m", progress: { value: 0 } });
});

test("shows the elapsed time alone for a command with no timeout", async () => {
  const shown = await render({ startedAtMs: NOW - 45_000, timeoutMs: null });
  expect(shown).toMatchObject({ text: "45s", near: false, progress: undefined, label: "Running for 45s" });
});

test("counts up every second", async () => {
  expect((await render({ startedAtMs: NOW - 1_000, timeoutMs: null })).text).toBe("1s");
  clock += 1_000;
  act(() => { jest.advanceTimersByTime(1_000); });
  expect(view().text).toBe("2s");
});
