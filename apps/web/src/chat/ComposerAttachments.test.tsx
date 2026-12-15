import { DEFAULT_SETTINGS, type Settings } from "../lib/settings-model.ts";
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ComponentProps } from "react";
import { MAX_ATTACHMENT_BYTES } from "../../../../packages/protocol/attachments.ts";
import * as api from "../lib/api.ts";
import * as settings from "../lib/settings.ts";
import { DEFAULT_THEME, rowFor } from "../lib/themes.ts";
import { Composer, type ChatActions } from "./Composer.tsx";

const sent: Parameters<ChatActions["send"]>[0][] = [];
const actions: ChatActions = {
  send: async (request) => { sent.push(request); return { ok: true }; },
  resolveHeld: async () => ({ ok: true }),
  interrupt: () => true,
};
const guard = { workspaceId: "workspace", paneId: "pane", binding: "binding" };
let renderer: ReactTestRenderer | undefined;
let sequence = 0;
let upload: ReturnType<typeof mockUpload>;
let settingsSpy: ReturnType<typeof mockSettings>;
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, "IS_REACT_ACT_ENVIRONMENT");

beforeEach(() => {
  Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, writable: true, value: true });
  sent.length = 0;
  upload = mockUpload();
  settingsSpy = mockSettings();
});

afterEach(() => {
  act(() => renderer?.unmount());
  renderer = undefined;
  upload.mockRestore();
  settingsSpy.mockRestore();
  if (actEnvironment) Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", actEnvironment);
  else Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
});

test("stages a pasted screenshot and sends its path without requiring text", async () => {
  await render();
  const screenshot = new File(["image"], "screenshot.png", { type: "image/png" });
  let prevented = false;
  act(() => paste([screenshot], () => { prevented = true; }));
  expect(prevented).toBe(true);
  expect(upload).not.toHaveBeenCalled();
  expect(button("Remove screenshot.png").props.disabled).toBe(false);
  expect(button("Send").props.disabled).toBe(false);
  await submit();
  expect(upload).toHaveBeenCalledWith("pane", screenshot, "selected-machine");
  expect(sent.map(({ text }) => text)).toEqual(["@/work/.ovis/paste-20261130-120000-12345678.png"]);
  expect(button("Send").props.disabled).toBe(true);
});

test("keeps plain text paste, stages dropped files, and sends only the retained attachments in order", async () => {
  await render();
  act(() => paste([], () => { throw new Error("Plain text paste was prevented"); }));
  act(() => {
    textarea().props.onChange({ currentTarget: { value: "/review notes" } });
    drop([new File(["1"], "first.pdf"), new File(["2"], "removed.pdf"), new File(["3"], "last.txt")]);
  });
  act(() => button("Remove removed.pdf").props.onClick());
  await submit();
  expect(upload.mock.calls.map(([, file]) => file instanceof File && file.name)).toEqual(["first.pdf", "last.txt"]);
  expect(sent.map(({ text }) => text)).toEqual(["/review notes @/work/.ovis/first.pdf @/work/.ovis/last.txt"]);
});

test("keeps the draft after a partial failure and retries only the failed file", async () => {
  await render();
  act(() => {
    textarea().props.onChange({ currentTarget: { value: "Look at these" } });
    drop([new File(["1"], "first.pdf"), new File(["2"], "second.pdf")]);
  });
  upload.mockResolvedValueOnce("/work/.ovis/first.pdf");
  upload.mockRejectedValueOnce(new Error("ENOSPC"));
  await submit();
  expect(sent).toEqual([]);
  expect(renderer?.root.findByProps({ role: "alert" }).children).toContain("second.pdf could not be attached: PC disk is full");
  expect(textarea().props.value).toBe("Look at these");
  expect(button("Remove first.pdf")).toBeTruthy();
  await submit();
  expect(upload.mock.calls.map(([, file]) => file instanceof File && file.name)).toEqual(["first.pdf", "second.pdf", "second.pdf"]);
  expect(sent.map(({ text }) => text)).toEqual(["@/work/.ovis/first.pdf @/work/.ovis/second.pdf Look at these"]);
});

test("checks the size before staging and accepts a file at the 32 MB ceiling", async () => {
  await render();
  act(() => drop([
    new File([new ArrayBuffer(MAX_ATTACHMENT_BYTES + 1)], "too-big.png"),
    new File([new ArrayBuffer(MAX_ATTACHMENT_BYTES)], "large.png"),
  ]));
  expect(renderer?.root.findByProps({ role: "alert" }).children.join("")).toContain("too-big.png");
  expect(button("Remove large.png")).toBeTruthy();
  await submit();
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload.mock.calls[0]?.[1].size).toBe(MAX_ATTACHMENT_BYTES);
});

test("claims one upload and stops before delivery if the target changes", async () => {
  const props = await render();
  act(() => drop([new File(["1"], "queued.pdf")]));
  const saved = Promise.withResolvers<string>();
  upload.mockReturnValueOnce(saved.promise);
  await act(async () => {
    form().props.onSubmit({ preventDefault() {} });
    form().props.onSubmit({ preventDefault() {} });
  });
  expect(upload).toHaveBeenCalledTimes(1);
  await act(async () => renderer?.update(<Composer {...props} guard={{ ...guard, binding: "changed" }} />));
  await act(async () => saved.resolve("/old/.ovis/queued.pdf"));
  expect(sent).toEqual([]);
  expect(button("Remove queued.pdf")).toBeTruthy();
  await submit();
  expect(upload).toHaveBeenCalledTimes(2);
  expect(sent.map(({ text }) => text)).toEqual(["@/work/.ovis/queued.pdf"]);
});

test("keeps complete paths and the draft when the references would exceed the message limit", async () => {
  await render();
  const full = "x".repeat(32_768);
  act(() => {
    textarea().props.onChange({ currentTarget: { value: full } });
    drop([new File(["1"], "note.txt")]);
  });
  await submit();
  expect(sent).toEqual([]);
  expect(textarea().props.value).toBe(full);
  expect(renderer?.root.findByProps({ role: "alert" }).children.join("")).toContain("Shorten");
  act(() => textarea().props.onChange({ currentTarget: { value: "note" } }));
  await submit();
  expect(upload).toHaveBeenCalledTimes(1);
  expect(sent.map(({ text }) => text)).toEqual(["@/work/.ovis/note.txt note"]);
});

test("keeps attachments in their own pane draft across a view change", async () => {
  const props = await render();
  act(() => drop([new File(["1"], "pane-one.txt")]));
  await act(async () => renderer?.update(<Composer key="other" {...props} scope="other" />));
  expect(button("Send").props.disabled).toBe(true);
  await act(async () => renderer?.update(<Composer key="original" {...props} />));
  expect(button("Remove pane-one.txt")).toBeTruthy();
});

test("honors the quick replies toggle and skips blank replies", async () => {
  const props = await render();
  expect(renderer?.root.findAllByProps({ "aria-label": "Quick replies" })).toHaveLength(0);
  showQuickReplies();
  await act(async () => renderer?.update(<Composer {...props} />));
  expect(renderer?.root.findByProps({ "aria-label": "Quick replies" }).findAllByType("button")
    .map((reply) => reply.children.join(""))).toEqual(["Retry the build"]);
});

test("sends the quick reply by itself and leaves the draft and staged file in place", async () => {
  showQuickReplies();
  const props = await render({ working: true });
  act(() => {
    textarea().props.onChange({ currentTarget: { value: "Unsent draft" } });
    drop([new File(["1"], "draft.txt")]);
  });
  const reply = () => renderer!.root.findByProps({ title: "Send “Retry the build”" });
  await act(async () => {
    reply().props.onClick();
    reply().props.onClick();
  });
  expect(sent.map(({ text, steer }) => ({ text, steer }))).toEqual([{ text: "Retry the build", steer: true }]);
  expect(upload).not.toHaveBeenCalled();
  expect(textarea().props.value).toBe("Unsent draft");
  expect(button("Remove draft.txt")).toBeTruthy();
  await act(async () => renderer?.update(<Composer {...props} readOnly />));
  expect(reply().props.disabled).toBe(true);
});

function mockUpload() {
  return spyOn(api, "uploadPaneImage").mockImplementation(async (_pane, file) =>
    file instanceof File && file.type === "image/png"
      ? "/work/.ovis/paste-20261130-120000-12345678.png"
      : `/work/.ovis/${file instanceof File ? file.name : "upload"}`);
}

function mockSettings() {
  return spyOn(settings, "useSettings").mockReturnValue(settingsValue(DEFAULT_SETTINGS));
}

function settingsValue(current: Settings): ReturnType<typeof settings.useSettings> {
  return { settings: current, resolvedLanguage: "en", resolvedTheme: "dark", resolvedEntry: rowFor(DEFAULT_THEME, "dark"), own: () => current, watch: () => () => {}, update() {} };
}

function showQuickReplies(): void {
  settingsSpy.mockReturnValue(settingsValue({
    ...DEFAULT_SETTINGS, showQuickReplies: true, quickReplies: ["  ", "Retry the build"],
  }));
}

async function render(overrides: Partial<ComponentProps<typeof Composer>> = {}) {
  const props = {
    scope: `attachments-test-${++sequence}`, guard, paneId: "pane", machineId: "selected-machine",
    agent: "Claude Code", rows: [], actions, working: false, canSend: true, canDiscard: true, readOnly: false, ...overrides,
  };
  await act(async () => { renderer = create(<Composer {...props} />); });
  return props;
}

const textarea = () => renderer!.root.findByType("textarea");
const form = () => renderer!.root.findByType("form");
const button = (label: string) => renderer!.root.findByProps({ "aria-label": label });

function paste(files: File[], preventDefault: () => void): void {
  textarea().props.onPaste({ clipboardData: { files, items: files.map((file) => ({ kind: "file", getAsFile: () => file })) }, preventDefault });
}
function drop(files: File[]): void {
  form().props.onDrop({ dataTransfer: { files, types: ["Files"] }, preventDefault() {} });
}
async function submit(): Promise<void> {
  await act(async () => form().props.onSubmit({ preventDefault() {} }));
}
