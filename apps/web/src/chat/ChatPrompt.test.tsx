import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act } from "react";
import { openPage, type Page } from "../lib/page.fixture.ts";
import type { InteractivePrompt, PromptAnswer } from "../../../../packages/protocol/protocol.ts";
import * as api from "../lib/api.ts";
import * as machineContext from "../lib/machineContext.tsx";
import * as settingsModule from "../lib/settings.ts";
import { DEFAULT_SETTINGS } from "../lib/settings-model.ts";
import { ChatPrompt } from "./ChatPrompt.tsx";

let page: Page;
let sent: PromptAnswer[];
const spies: { mockRestore(): void }[] = [];

beforeEach(() => {
  page = openPage();
  sent = [];
  spies.push(spyOn(machineContext, "useMachineApi").mockReturnValue({
    answerPanePrompt: async (answer: PromptAnswer) => { sent.push(answer); },
  } as ReturnType<typeof machineContext.useMachineApi>));
  spies.push(spyOn(settingsModule, "useSettings").mockReturnValue({ settings: DEFAULT_SETTINGS, resolvedLanguage: "en" } as ReturnType<typeof settingsModule.useSettings>));
});

afterEach(async () => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  await page.close();
});

async function show(prompt: InteractivePrompt): Promise<void> {
  spies.push(spyOn(api, "fetchPanePrompt").mockResolvedValue(prompt));
  await page.render(<ChatPrompt machineId="local" paneId="w1:p1" readOnly={false} />);
  await act(async () => { await Promise.resolve(); });
}

const options = (): HTMLButtonElement[] => [...page.container.querySelectorAll<HTMLButtonElement>("button.prompt-card-option")];

test("shows an approval's command as code, never as Markdown", async () => {
  await show({
    id: "a1", agent: "claude", kind: "approval", title: "Command approval", question: "This shell -c script runs rm and could not be checked",
    body: "bash -c \"B=/tmp/oxb; rm -rf \\$B\"\n# 50f49153-690f-46a1-9a56-3b6ba03f0083",
    options: [{ label: "Yes", description: null }, { label: "No", description: null }], multi_select: false, custom_option_index: null,
  });
  expect(page.container.querySelector("h1")).toBeNull();
  expect(page.one("pre.prompt-card-body").textContent).toEndWith("# 50f49153-690f-46a1-9a56-3b6ba03f0083");
  expect(page.one(".prompt-card-question").textContent).toBe("This shell -c script runs rm and could not be checked");
});

test("answers with one click on the option's own button", async () => {
  await show({
    id: "a2", agent: "claude", kind: "approval", title: "Bash command", question: "Do you want to proceed?", body: "ls",
    options: [{ label: "Yes", description: null }, { label: "Yes, and don't ask again", description: null }, { label: "No", description: null }],
    multi_select: false, custom_option_index: null,
  });
  expect(options().map((button) => button.querySelector(".prompt-card-option-title")?.textContent)).toEqual(["Yes", "Yes, and don't ask again", "No"]);
  await act(async () => { options()[2]!.click(); });
  expect(sent).toEqual([{ pane_id: "w1:p1", prompt_id: "a2", option_index: 2 }]);
});

test("shows each AskUserQuestion option with its description", async () => {
  const colors = [["Teal", "Cool blue-green"], ["Amber", "Warm golden orange"], ["Indigo", "Deep blue-violet"], ["Slate", "Muted blue-gray"]] as const;
  await show({
    id: "q1", agent: "claude", kind: "question", title: "Theme color", question: "Which color should the new theme use?", body: null,
    options: [...colors.map(([label, description]) => ({ label, description })), { label: "Type something else", description: null }],
    multi_select: false, custom_option_index: 4,
  });
  expect([...page.container.querySelectorAll(".prompt-card-option-description")].map((node) => node.textContent)).toEqual(colors.map(([, description]) => description));
});

test("keeps a fallback card's raw keys and body", async () => {
  await show({
    id: "f1", agent: "claude", kind: "menu", fallback: true, title: "Waiting for input", question: "Do you want to proceed?", body: "❯ 1. Yes\n  2. No",
    options: [{ label: "Enter", description: null }, { label: "Esc", description: null }], multi_select: false, custom_option_index: null,
  });
  expect(options()).toHaveLength(2);
  expect(page.one("pre.prompt-card-body").textContent).toBe("❯ 1. Yes\n  2. No");
});
