import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { act } from "react";
import type { Machine } from "../../../../packages/protocol/machines.ts";
import type { AppActions } from "../lib/actions.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";
import { SettingsProvider } from "../lib/settings.ts";
import { MachineSidebar } from "./MachineSidebar.tsx";

const pc = (id: string, name: string, kind: Machine["kind"]): Machine =>
  ({ id, name, kind, enabled: true, state: "disconnected", snapshot: null, error: null } as Machine);
const machines = [pc("local", "workstation", "local"), pc("lab-address", "lab", "address")];
const actions = new Proxy({}, { get: () => () => {} }) as AppActions;
const activity = { seqs: () => new Map<string, number>(), status: () => undefined };

let page: Page;
beforeEach(() => { page = openPage(); });
afterEach(async () => { await page.close(); });

async function mount(watching = false) {
  await page.render(<SettingsProvider>
    <MachineSidebar machines={machines} watching={watching} selectedMachineId="local" selectedPaneId={null}
      activity={activity} actions={actions} onSelect={() => {}} onNew={() => {}} onUsageLogin={() => {}} />
  </SettingsProvider>);
}

async function rightClick(name: string) {
  const header = page.one(`section[aria-label="PC ${name}"] .machine-header`);
  const event = new page.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 12 });
  await act(async () => { header.dispatchEvent(event as unknown as Event); });
  return event.defaultPrevented;
}

const menu = () => document.querySelector<HTMLElement>('[role="menuitem"]');
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');

async function rename() {
  expect(await rightClick("lab")).toBe(true);
  expect(menu()?.textContent).toContain("Rename PC…");
  await act(async () => { menu()!.click(); });
  const form = dialog()!.querySelector("form")!;
  const field = form.querySelector("input")!;
  expect(field.value).toBe("lab");
  await page.type(field, "  Lab box ");
  await act(async () => { form.dispatchEvent(new page.window.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
}

it("renames an address PC from its header's right-click menu", async () => {
  using fetched = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () => Response.json({ ok: true }), { preconnect: fetch.preconnect }));
  await mount();
  await rename();
  const patch = fetched.mock.calls.find(([, init]) => init?.method === "PATCH");
  expect(patch?.[0]).toBe("/api/machines/lab-address");
  expect(JSON.parse(String(patch?.[1]?.body))).toEqual({ name: "Lab box" });
  expect(dialog()).toBeNull();
});

it("keeps the rename dialog open when the server refuses the name", async () => {
  using _fetched = spyOn(globalThis, "fetch").mockImplementation(Object.assign(async () =>
    Response.json({ error: { code: "machine_request_failed", message: "Could not rename this PC." } }, { status: 400 }), { preconnect: fetch.preconnect }));
  await mount();
  await rename();
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toContain("Could not rename");
});

it("leaves the Host's and a watching device's right-click to the browser", async () => {
  await mount();
  expect(await rightClick("workstation")).toBe(false);
  expect(menu()).toBeNull();
  await mount(true);
  expect(await rightClick("lab")).toBe(false);
  expect(menu()).toBeNull();
});
