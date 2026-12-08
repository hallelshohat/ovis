import { afterAll, beforeAll, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_ATTACHMENT_BYTES } from "../../packages/protocol/attachments.ts";
import type { SessionSnapshot } from "../../packages/protocol/protocol.ts";
import { remoteChatImage } from "./chat-images.ts";
import * as herdr from "./herdr/client.ts";
import { createServer } from "./index.ts";

const root = mkdtempSync(join(tmpdir(), "ovis-chat-images-"));
const checkout = join(root, "checkout");
const foreground = join(checkout, "docs");
const outside = join(root, "outside.png");
const uploads = join(root, "allowed uploads");
const pasted = join(checkout, ".ovis", "paste-20261130-120000-deadbeef.png");
const png = Buffer.from("89504e470d0a1a0a", "hex");
const roster = {
  panes: [{ pane_id: "pane", workspace_id: "space", cwd: checkout, foreground_cwd: foreground }],
  workspaces: [{ workspace_id: "space", worktree: { checkout_path: checkout } }],
} as SessionSnapshot;
const snapshot = spyOn(herdr, "sessionSnapshot");
let server: ReturnType<typeof createServer>;

beforeAll(() => {
  snapshot.mockResolvedValue(roster);
  mkdirSync(foreground, { recursive: true });
  mkdirSync(join(checkout, ".ovis"));
  mkdirSync(uploads);
  writeFileSync(join(uploads, "paste.png"), png);
  for (const file of [join(foreground, "view.png"), pasted, outside]) writeFileSync(file, png);
  writeFileSync(join(checkout, "bad.png"), "not an image");
  writeFileSync(join(checkout, "chart.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>throw 1</script></svg>');
  symlinkSync(outside, join(checkout, "alias.png"));
  server = createServer({ port: 0, hostname: "127.0.0.1", stateDir: join(root, "state"), token: "", machines: false, sidecar: false });
});

afterAll(() => {
  server?.stop();
  snapshot.mockRestore();
  rmSync(root, { recursive: true, force: true });
});

function image(path: string, paneId = "pane") {
  const query = new URLSearchParams({ path, pane_id: paneId });
  return fetch(`http://127.0.0.1:${server.port}/api/pane/conversation/image?${query}`);
}

it("reads from the pane and its checkout, including .ovis, and sandboxes SVGs", async () => {
  for (const path of ["view.png", "../docs/view.png", pasted]) {
    const response = await image(path);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(png);
  }
  const svg = await image("../chart.svg");
  expect(svg.status).toBe(200);
  expect(svg.headers.get("content-type")).toBe("image/svg+xml");
  expect(svg.headers.get("content-security-policy")).toStartWith("sandbox;");
});

it("refuses outside paths, symlinks, fake images, and unknown panes", async () => {
  for (const path of [outside, "../../outside.png", "../alias.png", "../bad.png", "../absent.png"]) {
    expect((await image(path)).status).toBe(404);
  }
  expect((await image(pasted, "missing")).status).toBe(404);
});

it("accepts the explicitly configured upload folder and refuses cross-site image reads", async () => {
  const before = process.env["OVIS_PASTE_DIR"];
  process.env["OVIS_PASTE_DIR"] = uploads;
  try { expect((await image(join(uploads, "paste.png"))).status).toBe(200); }
  finally {
    if (before === undefined) delete process.env["OVIS_PASTE_DIR"];
    else process.env["OVIS_PASTE_DIR"] = before;
  }
  const query = new URLSearchParams({ path: pasted, pane_id: "pane" });
  const url = `http://127.0.0.1:${server.port}/api/pane/conversation/image?${query}`;
  expect((await fetch(url, { headers: { "sec-fetch-site": "cross-site", "sec-fetch-mode": "no-cors" } })).status).toBe(403);
  expect((await fetch(`${url}&ref=invalid`)).status).toBe(400);
});

it("validates remote destinations at each hop and pins only public addresses", async () => {
  const contacts: string[] = [];
  const picture = await remoteChatImage({
    source: "https://images.example/a",
    signal: new AbortController().signal,
    resolve: async (host) => host === "images.example" ? ["93.184.216.34"] : ["127.0.0.1"],
    connect: async ({ url, address }) => {
      contacts.push(`${url.hostname} ${address}`);
      return new Response(null, { status: 302, headers: { location: "http://internal.example/picture" } });
    },
  });
  expect(picture).toBeNull();
  expect(contacts).toEqual(["images.example 93.184.216.34"]);
});

it("rejects wrong MIME and over-budget streams", async () => {
  const load = (response: Response) => remoteChatImage({
    source: "https://images.example/a",
    signal: new AbortController().signal,
    resolve: async () => ["93.184.216.34"],
    connect: async () => response,
  });
  expect(await load(new Response(png, { headers: { "content-type": "text/html" } }))).toBeNull();
  expect(await load(new Response(png, { headers: { "content-type": "image/png" } }))).toEqual({ bytes: png, mediaType: "image/png" });
  let cancelled = false;
  const chunks = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(MAX_ATTACHMENT_BYTES / 2)); },
    cancel() { cancelled = true; },
  });
  expect(await load(new Response(chunks, { headers: { "content-type": "image/png" } }))).toBeNull();
  expect(cancelled).toBe(true);
});

it("tries another checked address if a public image host is unreachable on the first", async () => {
  const contacts: string[] = [];
  const result = await remoteChatImage({
    source: "https://images.example/a",
    signal: new AbortController().signal,
    resolve: async () => ["2001:4860:4860::8888", "93.184.216.34"],
    connect: async ({ address }) => {
      contacts.push(address);
      if (address === "93.184.216.34") throw new Error("unreachable");
      return new Response(png, { headers: { "content-type": "image/png" } });
    },
  });
  expect(contacts).toEqual(["93.184.216.34", "2001:4860:4860::8888"]);
  expect(result?.mediaType).toBe("image/png");
});
