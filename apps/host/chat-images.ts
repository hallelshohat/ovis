import { readFileInFolders } from "./services/files/file-page.ts";
import { lookup } from "node:dns/promises";
import { request as http, type IncomingMessage } from "node:http";
import { request as https } from "node:https";
import { BlockList, isIP } from "node:net";
import { basename, isAbsolute } from "node:path";

import { MAX_ATTACHMENT_BYTES } from "../../packages/protocol/attachments.ts";
import type { HerdrPane, SessionSnapshot } from "../../packages/protocol/protocol.ts";
import { paneImageFolders } from "./chat-image-folders.ts";
import { imageType } from "./agents/common/codex-images.ts";
import { paneClaudeTempFolder } from "./routes/file-routes.ts";
import { FILE_POLICY, resolveFilePath } from "./services/files/file-view.ts";
import { sessionSnapshot } from "./herdr/client.ts";
import { resolveAgent } from "./agents/common/pane-context.ts";
import { jsonResponse } from "./platform/http.ts";
import { discard, readCapped } from "./platform/remote-json.ts";

type Picture = { bytes: Uint8Array<ArrayBuffer>; mediaType: string };
type Source = { path: string } | { url: string };

const IMAGE_TIMEOUT_MS = 8_000;
const MAX_REDIRECTS = 3;
const IMAGE_NAME = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const MIME = /^image\/(?:png|jpeg|gif|webp|svg\+xml)$/i;

export async function chatImageResponse({ request, paneId, source }: {
  request: Request; paneId: string; source: Source;
}): Promise<Response> {
  const snapshot = await sessionSnapshot();
  const pane = snapshot.panes.find((entry) => entry.pane_id === paneId);
  const signal = AbortSignal.any([request.signal, AbortSignal.timeout(IMAGE_TIMEOUT_MS)]);
  if (pane === undefined) return missingImage();
  const picture = "path" in source
    ? await localChatImage({ path: source.path, snapshot, pane, signal })
    : await remoteChatImage({ source: source.url, signal });
  if (picture === null) return missingImage();
  const headers = new Headers({
    "content-type": picture.mediaType,
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": FILE_POLICY,
  });
  if (new URL(request.url).searchParams.get("download") === "1") {
    const name = "path" in source ? basename(source.path) : basename(new URL(source.url).pathname) || "image";
    headers.set("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}`);
  }
  return new Response(picture.bytes, { headers });
}

function missingImage(): Response {
  return jsonResponse({ error: { code: "image_not_found", message: "no readable image at that source" } }, 404);
}

async function localChatImage({ path, snapshot, pane, signal }: {
  path: string; snapshot: SessionSnapshot; pane: HerdrPane; signal: AbortSignal;
}): Promise<Picture | null> {
  if (!IMAGE_NAME.test(path)) return null;
  const cwd = pane.foreground_cwd ?? pane.cwd ?? null;
  const target = resolveFilePath(path, cwd);
  if (target === null) return null;
  const folders = paneImageFolders({ pane, snapshot });
  const picture = await readLocalImage({ target, folders, signal });
  if (picture !== null || resolveAgent(pane).agent !== "claude") return picture;
  const scratch = await paneClaudeTempFolder({ paneId: pane.pane_id });
  if (scratch === null) return null;
  const scratchTarget = isAbsolute(path) ? target : resolveFilePath(path, scratch);
  return scratchTarget === null ? null : readLocalImage({ target: scratchTarget, folders: [scratch], signal });
}

async function readLocalImage({ target, folders, signal }: {
  target: string; folders: string[]; signal: AbortSignal;
}): Promise<Picture | null> {
  const file = await readFileInFolders({ path: target, folders, limit: MAX_ATTACHMENT_BYTES, signal });
  return file === null ? null : checkedPicture(file);
}

function checkedPicture({ bytes, mime }: { bytes: Uint8Array<ArrayBuffer>; mime: string }): Picture | null {
  if (!MIME.test(mime)) return null;
  if (mime === "image/svg+xml") {
    const head = new TextDecoder().decode(bytes.subarray(0, 4096));
    return /^(?:\s|<\?[\s\S]*?\?>|<!--[\s\S]*?-->)*(?:<svg(?:\s|\/?>))/.test(head) ? { mediaType: mime, bytes } : null;
  }
  const detected = imageType(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  return detected === mime ? { mediaType: mime, bytes } : null;
}

type Connect = (options: { url: URL; address: string; signal: AbortSignal }) => Promise<Response>;
type Resolve = (host: string) => Promise<string[]>;

export async function remoteChatImage({ source, signal, resolve = resolveHost, connect = connectToImage }: {
  source: string; signal: AbortSignal; resolve?: Resolve; connect?: Connect;
}): Promise<Picture | null> {
  try {
    let url = new URL(source);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      if (signal.aborted || !allowedUrl(url)) return null;
      const host = url.hostname.replace(/^\[|\]$/g, "");
      const addresses = isIP(host) ? [host] : await resolve(host);
      if (!addresses.every(publicAddress) || signal.aborted) return null;
      const response = await connectPublicImage({ url, addresses, signal, connect });
      if (response === null) return null;
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        await discard(response);
        url = new URL(location, url);
        continue;
      }
      const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (!response.ok || mime === undefined || !MIME.test(mime)) { await discard(response); return null; }
      return checkedPicture({ bytes: await readCapped(response, MAX_ATTACHMENT_BYTES), mime });
    }
  } catch { return null; }
  return null;
}

async function connectPublicImage({ url, addresses, signal, connect }: {
  url: URL; addresses: string[]; signal: AbortSignal; connect: Connect;
}): Promise<Response | null> {
  const ranked = [...addresses].sort((left, right) => isIP(left) - isIP(right));
  for (const address of ranked) {
    if (signal.aborted) return null;
    try { return await connect({ url, address, signal }); }
    catch { continue; }
  }
  return null;
}

function allowedUrl(url: URL): boolean {
  return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
}

async function resolveHost(host: string): Promise<string[]> {
  return (await lookup(host, { all: true })).map(({ address }) => address);
}

function connectToImage({ url, address, signal }: Parameters<Connect>[0]): Promise<Response> {
  return new Promise((done, fail) => {
    const request = (url.protocol === "https:" ? https : http)({
      hostname: address, port: url.port || undefined, path: url.pathname + url.search, agent: false, signal,
      servername: isIP(url.hostname) || url.hostname.startsWith("[") ? undefined : url.hostname,
      headers: { host: url.host, accept: "image/png,image/jpeg,image/gif,image/webp,image/svg+xml" },
    }, (response) => {
      const headers = new Headers();
      for (const name of ["content-type", "content-length", "location"]) {
        const value = response.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const status = response.statusCode ?? 502;
      const empty = status === 204 || status === 205 || status === 304;
      if (empty) response.destroy();
      done(new Response(empty ? null : imageResponseBody(response), { status, headers }));
    });
    request.on("error", fail);
    request.end();
  });
}

function imageResponseBody(response: IncomingMessage): ReadableStream<Uint8Array> {
  const chunks = response[Symbol.asyncIterator]();
  return new ReadableStream({
    async pull(controller) {
      const chunk = await chunks.next();
      if (chunk.done) { controller.close(); return; }
      if (!(chunk.value instanceof Uint8Array)) { response.destroy(); controller.error(new Error("Invalid image bytes")); return; }
      controller.enqueue(chunk.value);
    },
    cancel() { response.destroy(); },
  });
}

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8],
  ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublic.addSubnet(address, prefix, "ipv4");
for (const [address, prefix] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) nonPublic.addSubnet(address, prefix, "ipv6");
const globalIpv6 = new BlockList();
globalIpv6.addSubnet("2000::", 3, "ipv6");

function publicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address, "ipv4");
  return family === 6 && globalIpv6.check(address, "ipv6") && !nonPublic.check(address, "ipv6");
}
