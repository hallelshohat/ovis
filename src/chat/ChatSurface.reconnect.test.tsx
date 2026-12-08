import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import * as i18n from "../lib/i18n.ts";
import { RECONNECT_GRACE_MS } from "../lib/reconnectGrace.ts";
import { SettingsProvider } from "../lib/settings.ts";
import type { ChatSnapshot } from "./store.ts";

await mock.module("../lib/i18n.ts", () => ({ ...i18n, useT: () => i18n.t }));
const { ChatSurface } = await import("./ChatSurface.tsx");

let page: Page;
beforeEach(() => { page = openPage(); jest.useFakeTimers(); });
afterEach(async () => { jest.useRealTimers(); await page.close(); });

test("Chat says Reconnecting only for a drop that outlasts the grace", async () => {
  const snapshot: ChatSnapshot = { status: "ready", online: false, reconnecting: true, rows: [], older: "idle" };
  const store = { subscribe: () => () => {}, getSnapshot: () => snapshot, open: () => () => {}, setAgentWorking: () => {}, loadOlder: async () => {}, retry: () => {} };
  await page.render(<SettingsProvider><ChatSurface machineId="local" workspaceId="w1" enabled={false} store={store as never} /></SettingsProvider>);
  const label = () => page.container.querySelector(".next-chat-reconnecting");
  expect(label()).toBeNull();
  await act(async () => { jest.advanceTimersByTime(RECONNECT_GRACE_MS - 100); });
  expect(label()).toBeNull();
  await act(async () => { jest.advanceTimersByTime(200); });
  expect(label()?.textContent).toBe("Reconnecting…");
});
