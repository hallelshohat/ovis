import { deepEqual, equal, match, ok } from "node:assert/strict";
import type { Locator, Page } from "playwright-core";
import { projectNextSettings } from "../protocol/preferences.ts";
import type { Pc } from "../protocol/v1.ts";
import type { ScriptedPc } from "./server.ts";
import { come, entry, menuOf, rest, row } from "./ways.menus.ts";
import { gone, see, tap, until, type Ways } from "./ways.ts";

const DESK = { size: { width: 1300, height: 900 }, device: { platform: "Linux x86_64", touch: 0 } };
const sheet = (page: Page): Locator => page.getByRole("dialog", { name: "Settings", exact: true });
/** Opens the folds of a page of the settings, where a row may wait. */
const unfolded = async (page: Page): Promise<void> => {
  await see(sheet(page).locator("details").first());
  await sheet(page).locator("details").evaluateAll((all) => { for (const one of all) one.setAttribute("open", ""); });
};
const rowOf = (page: Page, title: string): Locator => page.locator(".agents li > div").filter({ has: page.locator(".title", { hasText: title }) });
const leftOf = (row: Locator): Locator => row.getByRole("img", { name: /^Context / });
/** Whether it is drawn in the colour that has this name. */
const inked = (what: Locator, name: string): Promise<boolean> => what.evaluate((one, name) => {
  const probe = Object.assign(document.createElement("i"), { className: name }), same = (one.append(probe), getComputedStyle(one.parentElement!).color !== "" && getComputedStyle(one).color === getComputedStyle(probe).color);
  probe.remove();
  return same;
}, name);

/** Another device, or today's Ovis, changes what the PC keeps for all of them. `told`: the pages have not heard of it yet. */
function shares(pc: ScriptedPc, settings: Record<string, unknown>, told = true): void {
  pc.preferencesRev++;
  Object.assign(pc.preferences, settings);
  if (told) pc.put({ ...pc.entities.get("pc") as Pc, settings: projectNextSettings(pc.preferences) });
}
const GROUPS = { agentNamedGroups: true, agentGroupNames: ["Tasks", "Replies"], agentGroupOf: { "local:refund": "Tasks" } };
/** Under which heads of the list who stands, from above. */
const heads = (page: Page): Promise<string[]> => page.locator(".agents section").evaluateAll((all) => all.map((one) => `${one.getAttribute("aria-label")}: ${[...one.querySelectorAll(".title")].map((title) => title.textContent).join(", ")}`));
const stand = async (page: Page, ...wanted: string[]): Promise<void> => { let now: string[] = []; await until(async () => { now = await heads(page); return now.join("\n") === wanted.join("\n"); }).catch(() => deepEqual(now, wanted)); };

export const AGENT_WAYS: Ways = {
  "each agent's row has how much of its context is left once somebody turned that on, in red where that is little": { ...DESK, async walk({ page, pc, pcs, open }) {
    pc.gone("question:q1");
    pc.change("pay", { status: "working", context: { used: 124_000, window: 200_000 } });
    pc.change("export", { context: { used: 160_000, window: 200_000 } });
    pc.change("refund", { context: { used: 158_000, window: 200_000 }, title: "환불 단추를 만들고 그 단추가 하는 일을 적기" });
    pc.change("count", { status: "working", title: "영수증과 재고를 함께 세는 작업" });
    pcs.get("mini")!.change("flag", { context: { used: 40_000, window: 1_000_000 } });
    await open("/next/pane/pay");
    const pay = rowOf(page, "결제 중복 막기"), retry = rowOf(page, "재시도 테스트"), all = page.locator(".agents").getByRole("img", { name: /^Context / });
    await see(pay);
    equal(await all.count(), 0);
    const widths = (): Promise<number[]> => page.locator(".agents .title").evaluateAll((all) => all.map((one) => one.getBoundingClientRect().width)), before = await widths();
    await open("/next/settings/appearance");
    await unfolded(page);
    const turn = sheet(page).getByRole("switch", { name: "Context left on agent rows" });
    equal(await turn.getAttribute("aria-checked"), "false");
    await turn.click();
    equal(await page.evaluate("localStorage.getItem('ovis:sidebar-context')"), "true");
    // the list behind the settings has them at once
    await until(async () => await page.locator(".agents [aria-label^='Context ']").count() === 4);
    await open("/next/pane/pay");
    await see(leftOf(pay));
    equal(await leftOf(pay).getAttribute("aria-label"), "Context 38% left · 124k of 200k tokens");
    // so does whoever rests on the row, and a screen reader with the name of the agent
    match((await pay.getByRole("link").getAttribute("title"))!, /\nContext 38% left · 124k of 200k tokens/);
    await see(page.locator(".agents").getByRole("link", { name: /^결제 중복 막기.*Context 38% left/ }));
    equal(await leftOf(rowOf(page, "--retry 옵션")).getAttribute("aria-label"), "Context 96% left · 40k of 1M tokens");
    // 20% is little, 21% is not yet
    ok(await inked(leftOf(rowOf(page, "내보내기 버튼")), "text-blocked"));
    deepEqual([await leftOf(rowOf(page, "내보내기 버튼")).textContent(), await leftOf(rowOf(page, "환불 단추를")).textContent()], ["20%", "21%"]);
    ok(await inked(leftOf(rowOf(page, "환불 단추를")), "text-dim"));
    ok(await inked(leftOf(pay), "text-dim"));
    // of one whose size nobody knows there is none, and its row moves nothing as it is known
    equal(await leftOf(retry).count(), 0);
    const time = retry.getByText(/^\d+m$/), { x } = (await time.boundingBox())!;
    pc.change("retry", { context: { used: 10_000, window: 200_000 } });
    await see(leftOf(retry));
    equal((await time.boundingBox())!.x, x);
    pc.change("retry", { context: undefined });
    await gone(leftOf(retry));
    // in a row with little room the name of the place goes first and then the time, so that the name of the agent loses less than two letters
    const isSeen = (what: Locator): Promise<boolean> => what.evaluate((one) => { const { top } = one.getBoundingClientRect(), box = one.parentElement!.getBoundingClientRect(); return top < box.bottom - 4; });
    ok(await isSeen(time));
    ok(!await isSeen(rowOf(page, "환불 단추를").locator("small").first()));
    (await widths()).forEach((width, i) => { ok(width > before[i]! - 20, `${width} of ${before[i]}`); });
    // another window of this browser turned it off
    await page.evaluate(() => { localStorage.setItem("ovis:sidebar-context", "false"); dispatchEvent(new StorageEvent("storage", { key: "ovis:sidebar-context" })); });
    await until(async () => await all.count() === 0);
  } },

  "a phone's list has the context left as well, and says none of a PC that is away": { async walk({ page, pc, pcs, open }) {
    await page.addInitScript(() => localStorage.setItem("ovis:sidebar-context", "true"));
    pc.gone("question:q1");
    pc.change("pay", { context: { used: 170_000, window: 200_000 } });
    pcs.get("mini")!.change("flag", { context: { used: 3_000, window: 1_000_000 } });
    await open("/next/");
    const all = page.locator(".agents").getByRole("img", { name: /^Context / });
    await until(async () => await all.count() === 2);
    // all of it is one number, which takes no more room than another
    deepEqual((await all.allTextContents()).sort(), ["100%", "15%"]);
    const [one, other] = await all.evaluateAll((every) => every.map((number) => number.getBoundingClientRect().width));
    equal(one, other);
    // nothing of the row is wider than the phone
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    pcs.get("mini")!.off = true;
    pcs.get("mini")!.cut();
    await until(async () => await all.count() === 1);
  } },

  "agents stand in the groups of today's Ovis, go to another one by their menu, and fold away with it": { ...DESK, async walk({ page, pc, pcs, open }) {
    pc.gone("question:q1");
    pc.change("count", { parent: "retry" });
    shares(pc, GROUPS);
    const groups = (): unknown => pc.preferences["agentGroupOf"], pick = async (id: string, does: string): Promise<void> => { await menuOf(page, row(page, "agent", id)); await entry(page, does).click(); };
    await open("/next/pane/pay");
    // within a group the order is the one that was chosen: who waits for somebody first, and a helper stands under its agent
    await stand(page, "Tasks: 환불 단추 만들기", "No group: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    ok((await menuOf(page, row(page, "agent", "|pay"))).join().includes("Move to Tasks,Move to Replies,Mute alerts"));
    await entry(page, "Move to Replies").click();
    await stand(page, "Tasks: 환불 단추 만들기", "Replies: 결제 중복 막기", "No group: 내보내기 버튼, --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    // one of another PC is kept where all the others are
    await pick("/pc/mini|flag", "Move to Tasks");
    await until(() => JSON.stringify(groups()) === JSON.stringify({ "local:refund": "Tasks", "local:pay": "Replies", "mini:flag": "Tasks" }));
    equal(pcs.get("mini")!.preferencesPuts.length, 0);
    // a helper goes where its agent goes
    await pick("|retry", "Move to Replies");
    await stand(page, "Tasks: --retry 옵션, 환불 단추 만들기", "Replies: 결제 중복 막기, 재시도 테스트, 재고 세기", "No group: 내보내기 버튼, 첫 화면 문구");
    equal((await menuOf(page, row(page, "agent", "|count"))).filter((one) => /^(?:Move to|Remove from) (?:Tasks|Replies)$/.test(one)).length, 0);
    await page.keyboard.press("Escape");
    deepEqual((await menuOf(page, row(page, "agent", "|pay"))).filter((one) => /^(?:Move to|Remove from) (?:Tasks|Replies)$/.test(one)), ["Move to Tasks", "Remove from Replies"]);
    await entry(page, "Remove from Replies").click();
    await stand(page, "Tasks: --retry 옵션, 환불 단추 만들기", "Replies: 재시도 테스트, 재고 세기", "No group: 결제 중복 막기, 내보내기 버튼, 첫 화면 문구");

    // whoever leaves a group is seen to go, where those in none were folded away too
    await pick("|pay", "Move to Tasks");
    const none = page.locator(".agents").getByRole("region", { name: "No group" });
    await none.getByRole("button", { name: /^No group/ }).click();
    await stand(page, "Tasks: 결제 중복 막기, --retry 옵션, 환불 단추 만들기", "Replies: 재시도 테스트, 재고 세기", "No group: ");
    await pick("|pay", "Remove from Tasks");
    await stand(page, "Tasks: --retry 옵션, 환불 단추 만들기", "Replies: 재시도 테스트, 재고 세기", "No group: 결제 중복 막기, 내보내기 버튼, 첫 화면 문구");

    // folded, it says how the one stands that most needs somebody, and whoever goes there is seen
    const tasks = page.locator(".agents").getByRole("region", { name: "Tasks" }), head = tasks.getByRole("button", { name: /^Tasks/ });
    await head.click();
    equal(await head.getAttribute("aria-expanded"), "false");
    await stand(page, "Tasks: ", "Replies: 재시도 테스트, 재고 세기", "No group: 결제 중복 막기, 내보내기 버튼, 첫 화면 문구");
    equal(await page.evaluate("localStorage.getItem('ovis:agent-group-folds')"), '["Tasks"]');
    await page.reload();
    await see(tasks);
    equal(await tasks.locator(".title").count(), 0);
    await pick("|export", "Move to Tasks");
    await stand(page, "Tasks: 내보내기 버튼, --retry 옵션, 환불 단추 만들기", "Replies: 재시도 테스트, 재고 세기", "No group: 결제 중복 막기, 첫 화면 문구");

    // what another device did a moment before stays
    shares(pc, { agentGroupOf: { ...groups() as object, "hatch:copy": "Replies" } }, false);
    await pick("|pay", "Move to Tasks");
    await until(() => JSON.stringify(groups()) === JSON.stringify({ "local:refund": "Tasks", "mini:flag": "Tasks", "local:retry": "Replies", "local:export": "Tasks", "hatch:copy": "Replies", "local:pay": "Tasks" }));
    await stand(page, "Tasks: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 환불 단추 만들기", "Replies: 재시도 테스트, 재고 세기, 첫 화면 문구");
    // what the PC did not do is said, and nothing has moved
    pc.preferencesFail = true;
    await pick("|pay", "Move to Replies");
    await see(page.getByText("Replies: Not done. save failed"));
    pc.preferencesFail = false;
    await stand(page, "Tasks: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 환불 단추 만들기", "Replies: 재시도 테스트, 재고 세기, 첫 화면 문구");

    // no row goes from under the pointer as another device moves it, and a group that is no more leaves its agents
    const pay = row(page, "agent", "|pay"), { y } = (await pay.boundingBox())!;
    await pay.hover();
    shares(pc, { agentGroupNames: ["Replies"], agentGroupOf: { "local:retry": "Replies", "hatch:copy": "Replies" } });
    await page.waitForTimeout(600);
    equal((await pay.boundingBox())!.y, y);
    await page.mouse.move(900, 400);
    await stand(page, "Replies: 재시도 테스트, 재고 세기, 첫 화면 문구", "No group: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 환불 단추 만들기");
    // whoever wants none of them has the order as it was
    shares(pc, { agentNamedGroups: false });
    await until(async () => (await heads(page)).every((one) => !/^(?:Replies|No group)/.test(one)));
  } },

  "the groups of agents are named, put in order and deleted in the settings, by the keyboard too, and their agents stay": { ...DESK, async walk({ page, pc, open }) {
    pc.gone("question:q1");
    pc.preferences = { agentNamedGroups: false };
    await page.addInitScript(() => { if (!localStorage.getItem("ovis:agent-group-by-folder")) localStorage.setItem("ovis:agent-group-by-folder", JSON.stringify({ "local\n/home/me/shop": "Tasks" })); });
    await open("/next/settings/experimental");
    const own = sheet(page), names = own.getByRole("textbox", { name: /^Group name: / }), fresh = own.getByRole("textbox", { name: "New group" }), kept = (): unknown => pc.preferences["agentGroupNames"];
    const turn = own.getByRole("switch", { name: "Named agent groups" }), listed = async (...wanted: string[]): Promise<void> => { await until(async () => JSON.stringify(await names.evaluateAll((all) => all.map((one) => (one as HTMLInputElement).value))) === JSON.stringify(wanted) && JSON.stringify(kept()) === JSON.stringify(wanted)); };
    const at = (name: string): Promise<void> => until(() => own.getByRole("button", { name, exact: true }).evaluate((one) => one === document.activeElement));
    await see(turn);
    equal(await fresh.count(), 0);
    await turn.click();
    await see(fresh);
    // it is sent a moment later, and would go back with what fails below
    await until(() => pc.preferences["agentNamedGroups"] === true);
    for (const name of ["Tasks", "  Replies ", "Watch"]) { await fresh.fill(name); await fresh.press("Enter"); await until(async () => await fresh.inputValue() === ""); }
    await listed("Tasks", "Replies", "Watch");
    ok(await fresh.evaluate((one) => one === document.activeElement));
    // a name that is there already is not added
    await fresh.fill("Tasks");
    await fresh.press("Enter");
    await fresh.fill("");
    await listed("Tasks", "Replies", "Watch");
    // the keyboard goes along with the one it moves, and on to the other way at the end
    await own.getByRole("button", { name: "Move group Watch up" }).focus();
    await page.keyboard.press("Enter");
    await listed("Tasks", "Watch", "Replies");
    await at("Move group Watch up");
    await page.keyboard.press("Enter");
    await listed("Watch", "Tasks", "Replies");
    await at("Move group Watch down");
    // the agents of one stay in it by its new name, also those another device put there a moment before, and so does what this device keeps of it
    shares(pc, { agentGroupOf: { "local:pay": "Tasks", "local:export": "Tasks", "local:refund": "Replies" } }, false);
    const tasks = own.getByRole("textbox", { name: "Group name: Tasks" });
    await tasks.fill("Work");
    await tasks.press("Enter");
    await listed("Watch", "Work", "Replies");
    deepEqual(pc.preferences["agentGroupOf"], { "local:pay": "Work", "local:export": "Work", "local:refund": "Replies" });
    await until(async () => await page.evaluate("localStorage.getItem('ovis:agent-group-by-folder')") === JSON.stringify({ "local\n/home/me/shop": "Work" }));
    // one that stands there already is not taken, nor none at all
    const replies = own.getByRole("textbox", { name: "Group name: Replies" });
    for (const name of ["Work", "  "]) { await replies.fill(name); await replies.press("Enter"); await until(async () => await replies.inputValue() === "Replies"); }
    // what was not kept is said, and stands as it was
    pc.preferencesFail = true;
    await replies.fill("Answers");
    await replies.press("Enter");
    await see(own.getByRole("alert").getByText("Not done. save failed"));
    await until(async () => await replies.inputValue() === "Replies");
    pc.preferencesFail = false;
    // of two that get the same name before the PC has answered the first has it, and the keyboard is where it was
    const answers = pc.hold(/preferences/), watch = own.getByRole("textbox", { name: "Group name: Watch" });
    await watch.fill("Later");
    await page.keyboard.press("Tab");
    await replies.fill("Later");
    await page.keyboard.press("Shift+Tab");
    answers();
    await until(async () => JSON.stringify(kept()) === JSON.stringify(["Later", "Work", "Replies"]) && await replies.inputValue() === "Replies");
    await listed("Later", "Work", "Replies");
    await until(() => own.getByRole("button", { name: "Remove group Work" }).evaluate((one) => one === document.activeElement));
    await own.getByRole("textbox", { name: "Group name: Later" }).fill("Watch");
    await page.keyboard.press("Tab");
    await listed("Watch", "Work", "Replies");
    // the row is the same one, so the keyboard stays in it
    await at("Move group Watch down");
    // whoever writes another name and goes straight to a button of that row does it to the one with the new name
    const held = pc.hold(/preferences/);
    await watch.fill("Seen");
    await own.getByRole("button", { name: "Move group Watch down" }).click();
    await page.waitForTimeout(200);
    held();
    await listed("Work", "Seen", "Replies");
    await at("Move group Seen down");
    await own.getByRole("button", { name: "Move group Seen up" }).click();
    await own.getByRole("textbox", { name: "Group name: Seen" }).fill("Watch");
    await page.keyboard.press("Tab");
    await listed("Watch", "Work", "Replies");
    // the list behind has them already, and the agents of a deleted one stand there with the others
    await stand(page, "Work: 결제 중복 막기, 내보내기 버튼", "Replies: 환불 단추 만들기", "No group: --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    await own.getByRole("button", { name: "Remove group Work" }).focus();
    await page.keyboard.press("Enter");
    await listed("Watch", "Replies");
    await at("Remove group Replies");
    deepEqual(pc.preferences["agentGroupOf"], { "local:refund": "Replies" });
    await stand(page, "Replies: 환불 단추 만들기", "No group: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    // they are found by what they are called
    await own.getByRole("searchbox").fill("agent groups");
    await see(own.getByRole("region", { name: "Search results" }).getByRole("switch", { name: "Named agent groups" }));
  } },

  "new work begins in the group of the last one in its folder, or in another one that somebody chooses": { ...DESK, async walk({ page, pc, open }) {
    pc.gone("question:q1");
    shares(pc, GROUPS);
    const group = page.getByRole("combobox", { name: "Group", exact: true }), folder = page.getByRole("textbox", { name: "Folder", exact: true }), groups = (): Record<string, string> => pc.preferences["agentGroupOf"] as Record<string, string>;
    const start = async (): Promise<string> => {
      const { length } = pc.typed;
      await page.getByRole("button", { name: "Start", exact: true }).click();
      await until(() => pc.typed.length > length && /^\/next\/pane\/[^/]+/.test(new URL(page.url()).pathname));
      return decodeURIComponent(new URL(page.url()).pathname.split("/")[3]!);
    };
    await open("/next/new");
    await folder.fill("/home/me/shop");
    deepEqual(await group.locator("option").allTextContents(), ["No group", "Tasks", "Replies"]);
    equal(await group.inputValue(), "");
    await group.selectOption("Replies");
    const first = await start();
    await until(() => groups()[`local:${first}`] === "Replies");
    await until(async () => (await heads(page)).some((one) => /^Replies: \S/.test(one)));
    await open("/next/new");
    // of another folder nothing is known, and that of this one is chosen
    await folder.fill("/home/me/shop/src");
    equal(await group.inputValue(), "");
    await folder.fill("/home/me/shop/");
    equal(await group.inputValue(), "Replies");
    // a new tab goes the same way
    await open("/next/new/checkout");
    await until(async () => await group.inputValue() === "Replies");
    await group.selectOption("");
    const second = await start();
    await open("/next/new/checkout");
    await see(group);
    equal(await group.inputValue(), "");
    equal(groups()[`local:${second}`], undefined);
    equal(groups()[`local:${first}`], "Replies");
    // what the PC did not keep is said as soon as there is a list again
    pc.preferencesFail = true;
    await group.selectOption("Tasks");
    await page.getByRole("button", { name: "Hide workspace list" }).click();
    await start();
    await page.waitForTimeout(500);
    await page.getByRole("button", { name: "Show workspace list" }).click();
    await see(page.getByRole("alert").getByText("Tasks: Not done. save failed"));
    pc.preferencesFail = false;
    await open("/next/new/checkout");
    await see(group);
    // where nobody splits them there is nothing to choose
    shares(pc, { agentNamedGroups: false });
    await gone(group);
  } },

  "a phone has the groups as well, and moves an agent by a finger that rests on it": { async walk({ page, pc, open }) {
    pc.gone("question:q1");
    shares(pc, GROUPS);
    await open("/next/");
    await stand(page, "Tasks: 환불 단추 만들기", "No group: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await come(page);
    await rest(page, row(page, "agent", "|pay"), 700);
    const asked = page.getByRole("dialog", { name: "결제 중복 막기" });
    await tap(asked.getByRole("button", { name: "Move to Replies" }));
    await stand(page, "Tasks: 환불 단추 만들기", "Replies: 결제 중복 막기", "No group: 내보내기 버튼, --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    equal((pc.preferences["agentGroupOf"] as Record<string, string>)["local:pay"], "Replies");
  } },

  "a device that may only watch sees the groups and changes none of them": { ...DESK, async walk({ page, pc, open }) {
    pc.gone("question:q1");
    pc.watch = true;
    shares(pc, GROUPS);
    await open("/next/pane/pay");
    await stand(page, "Tasks: 환불 단추 만들기", "No group: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    // what is folded is its own affair
    await page.locator(".agents").getByRole("button", { name: /^Tasks/ }).click();
    await stand(page, "Tasks: ", "No group: 결제 중복 막기, 내보내기 버튼, --retry 옵션, 재시도 테스트, 재고 세기, 첫 화면 문구");
    await come(page);
    equal(await page.locator(".agents [data-menu]").count(), 0);
    await open("/next/settings/experimental");
    await see(sheet(page).getByRole("textbox", { name: "Group name: Tasks" }));
    deepEqual(await sheet(page).locator("ol").first().locator("input, button").evaluateAll((all) => all.filter((one) => !one.matches(":disabled")).length), 0);
    ok(await sheet(page).getByRole("textbox", { name: "New group" }).isDisabled());
    equal(pc.preferencesPuts.length, 0);
  } },
};
