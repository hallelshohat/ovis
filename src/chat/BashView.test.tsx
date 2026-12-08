import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { act } from "react";
import * as clipboard from "../lib/clipboard.ts";
import * as i18n from "../lib/i18n.ts";
import { openPage, type Page } from "../lib/page.fixture.ts";

await mock.module("../lib/i18n.ts", () => ({ ...i18n, useT: () => i18n.t }));
const { BashInput, BashOutput } = await import("./BashView.tsx");

const COMMAND = "gh pr view 66 --json body\npython3 - <<'EOF'\nimport json\nprint(1)\nEOF\necho done";
const CALL = { command: COMMAND, description: "List files", timeoutMs: 300_000, background: true };

let page: Page;
let copyTextSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  page = openPage();
  copyTextSpy = spyOn(clipboard, "copyText").mockImplementation(() => Promise.resolve(true));
});

afterEach(async () => {
  copyTextSpy.mockRestore();
  await page.close();
});

const texts = (selector: string): string[] => [...page.container.querySelectorAll(selector)].map((node) => node.textContent ?? "");

test("shows a command as shell text with its heredoc body as its own block, never JSON", async () => {
  await page.render(<BashInput call={CALL} />);
  const text = page.container.textContent ?? "";
  expect(text).not.toContain('{"command"');
  expect(text).not.toContain('"description":');
  expect(texts(".next-chat-term-cmd")[0]).toContain("gh pr view");
  expect(page.one(".next-chat-term-heredoc[data-language=python]").textContent).toContain("import json");
  expect(texts(".next-chat-term-label")).toEqual(["List files", "Timeout 5m", "Background"]);
  expect(page.one(".next-chat-term-cmd[data-after-heredoc]").textContent).toBe("EOF\necho done");
  for (const code of page.container.querySelectorAll(".next-chat-term .hl-code")) expect(code.hasAttribute("data-wrap")).toBe(true);
});

test("copies the exact command", async () => {
  await page.render(<BashInput call={CALL} />);
  await act(async () => { page.one("button.next-chat-term-copy").click(); });
  expect(copyTextSpy).toHaveBeenCalledWith(COMMAND);
  expect(page.one("button.next-chat-term-copy").getAttribute("aria-label")).toBe("Command copied");
});

test("marks a failed command's output and exit code", async () => {
  await page.render(<BashOutput output={"Exit code 2\nboom"} exitCode={2} failed />);
  expect(page.one(".next-chat-term.is-output").hasAttribute("data-failed")).toBe(true);
  expect(page.one(".next-chat-term-exit[data-error]").textContent).toBe("exit 2");
  expect(page.one(".next-chat-term-out").textContent).toBe("boom");
});

test("folds a long output behind Show all", async () => {
  const output = Array.from({ length: 200 }, (_, n) => `line ${n + 1}`).join("\n");
  await page.render(<BashOutput output={output} exitCode={0} failed={false} />);
  expect(page.one(".next-chat-term.is-output").hasAttribute("data-failed")).toBe(false);
  const more = page.one("button.markdown-code-more");
  expect(more.textContent).toBe("Show all 200 lines");
  expect(page.one(".next-chat-term-out").textContent).not.toContain("line 200");
  await act(async () => { more.click(); });
  expect(page.one(".next-chat-term-out").textContent).toContain("line 200");
  expect(more.textContent).toBe("Show less");
});
