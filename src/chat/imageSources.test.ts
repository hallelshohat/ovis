import { expect, it } from "bun:test";
import { chatImageSource, splitImagePaths, toolImagePaths } from "./imageSources.ts";

const resource = { machineId: "local", paneId: "w1:p1" };
const source = (src: string, destination = false) => chatImageSource({ resource, src, destination });
const params = (src: string | undefined) => new URL(src ?? "/", "http://ovis.test").searchParams;

it("resolves the six picture extensions and preserves ordinary file links", () => {
  for (const ext of ["png", "jpg", "jpeg", "gif", "webp", "svg"]) {
    const path = `images/preview.${ext}`;
    expect(splitImagePaths(`See ${path}.`)).toEqual(["See ", { path }, "."]);
    expect(params(source(path)?.src).get("path")).toBe(path);
  }
  expect(splitImagePaths("See src/view.ts and shot.png.backup.")).toEqual(["See src/view.ts and shot.png.backup."]);
  expect(source("src/view.ts")).toBeNull();
});

it("decodes Markdown destinations once and leaves literal paths intact", () => {
  for (const [src, path] of [
    ["docs/my%20chart%23v2.png", "docs/my chart#v2.png"],
    ["file:///C:/My%20Images/chart.svg", "C:/My Images/chart.svg"],
    ["docs/screenshot%2520.png", "docs/screenshot%20.png"],
  ] as const) expect(params(source(src, true)?.src).get("path")).toBe(path);
  expect(params(source("docs/a%20b.png")?.src).get("path")).toBe("docs/a%20b.png");
  expect(params(source("https://example.com/chart.svg?fit=1")?.src).get("url")).toBe("https://example.com/chart.svg?fit=1");
  expect(params(chatImageSource({ resource, src: "https://example.com/chart?id=1", explicit: true })?.src).get("url")).toBe("https://example.com/chart?id=1");
});

it("shows a recorded file write and screenshot path once, including names with spaces", () => {
  const tool = { kind: "tool", name: "apply_patch", summary: "Updated files", output: "", state: "ok" } as const;
  expect(toolImagePaths({ ...tool, input: "*** Add File: figures/a b.svg\n+<svg/>\n*** Delete File: old.png" })).toEqual(["figures/a b.svg"]);
  expect(toolImagePaths({ ...tool, name: "mcp__playwright__browser_take_screenshot", input: "", output: "Saved screenshot to /work/My screenshot.png" })).toEqual(["/work/My screenshot.png"]);
  expect(toolImagePaths({ ...tool, name: "view_image", summary: "/work/a.png", input: "", images: [{ ref: "call", media_type: "image/png" }] })).toEqual([]);
});
