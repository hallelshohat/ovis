import { z } from "zod";
import { fileUriPath } from "../../../../packages/protocol/fileUri.ts";
import { machinePath } from "../../../../packages/protocol/machines.ts";
import type { ConversationPart } from "../../../../packages/protocol/protocol.ts";
import { splitImageMentions } from "../lib/chatImages.ts";
import { pasteFolder } from "../lib/pasteFolders.ts";
import { fileLineTarget } from "../lib/filePaths.ts";
import { attachmentFileName, mentionFileName, type GalleryImage } from "../lib/imageViewer.ts";

export type ChatPicture = GalleryImage & { sourceLabel?: string | undefined };

type Resource = { machineId: string; paneId: string };
type Tool = Extract<ConversationPart, { kind: "tool" }>;
type ImageRef = Pick<Extract<ConversationPart, { kind: "image" }>, "ref" | "media_type">;

const SUFFIX = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const IMAGE_WORD = /(?:^|[^\p{L}\p{N}\p{M}_./\\@%:+~-])((?:[A-Za-z]:)?(?:~?[\\/])?(?:[\p{L}\p{N}\p{M}_@.+%~-]+[\\/])*[\p{L}\p{N}\p{M}_@.+%~-]+\.(?:png|jpe?g|gif|webp|svg))(?![\p{L}\p{N}\p{M}_/\\@%+~-]|\.[\p{L}\p{N}])/giu;

export function chatPromptImages({ resource, text }: { resource: Resource; text: string }): { text: string; images: ChatPicture[] } {
  const prompt = splitImageMentions({ text, folder: pasteFolder(resource.machineId) });
  const images = prompt.paths.flatMap((path) => chatImageSource({ resource, src: path, explicit: true }) ?? []);
  return { text: prompt.text, images };
}

export function chatImageReference({ resource, image, name, index }: {
  resource: Resource; image: ImageRef; name: string; index: number;
}): GalleryImage {
  return { src: imageUrl({ resource, source: { ref: image.ref } }), name, file: attachmentFileName(image.media_type, index) };
}

export function chatImageSource({ resource, src, alt, destination = false, explicit = false }: {
  resource: Resource; src: string; alt?: string | undefined; destination?: boolean | undefined; explicit?: boolean | undefined;
}): ChatPicture | null {
  if (/^https?:\/\//i.test(src)) {
    try {
      const url = new URL(src);
      if (!explicit && !SUFFIX.test(url.pathname)) return null;
      return { src: imageUrl({ resource, source: { url: url.href } }), name: alt || src, sourceLabel: src, file: mentionFileName(url.pathname) };
    } catch { return null; }
  }
  const path = destination ? destinationPath(src) : fileLineTarget(src).path;
  if (path === null || (!explicit && !SUFFIX.test(path))) return null;
  return { src: imageUrl({ resource, source: { path } }), name: alt || path, sourceLabel: path, file: mentionFileName(path) };
}

export function splitImagePaths(text: string): (string | { path: string })[] {
  if (!/\.(?:png|jpe?g|gif|webp|svg)/i.test(text)) return [text];
  const parts: (string | { path: string })[] = [];
  let offset = 0;
  for (const match of text.matchAll(IMAGE_WORD)) {
    const path = match[1]!;
    const end = match.index + match[0].length;
    const start = end - path.length;
    if (start > offset) parts.push(text.slice(offset, start));
    parts.push({ path });
    offset = end;
  }
  if (offset < text.length) parts.push(text.slice(offset));
  return parts;
}

const fileToolInput = z.object({ file_path: z.string().optional(), path: z.string().optional(), filename: z.string().optional() });
const FILE_TOOL = /(?:^|__)(?:read|write|edit|view_?image|take_screenshot|browser_take_screenshot)$/i;

export function toolImagePaths(tool: Tool): string[] {
  if (tool.images?.length || tool.state === "pending" || tool.error || tool.state === "error") return [];
  const patch = [...tool.input.matchAll(/^\*\*\* (?:Add|Update) File: (.+)$/gm)].map((match) => match[1]!);
  const files = FILE_TOOL.test(tool.name) ? [fileToolPath(tool.input) ?? tool.summary] : [];
  const saved = [...tool.output.matchAll(/^\s*Saved(?: (?:screenshot|image))? to:? +(.+)$/gim)].map((match) => match[1]!);
  const path = tool.output.trim();
  if (!/[\r\n]/.test(path) && /^(?:[~/]|[A-Za-z]:[\\/])/.test(path)) saved.push(path);
  return [...new Set([...patch, ...saved, ...files].map((value) => value.trim().replace(/^[`"']|[`"']$/g, "")).filter((path) => SUFFIX.test(path)))];
}

function fileToolPath(input: string): string | undefined {
  if (!input.startsWith("{")) return undefined;
  try {
    const parsed = fileToolInput.safeParse(JSON.parse(input));
    if (parsed.success) return parsed.data.file_path ?? parsed.data.path ?? parsed.data.filename;
  } catch { return undefined; }
  return undefined;
}

function imageUrl({ resource, source }: { resource: Resource; source: { ref: string } | { path: string } | { url: string } }): string {
  return machinePath(resource.machineId, `pane/conversation/image?${new URLSearchParams({ pane_id: resource.paneId, ...source })}`);
}

function destinationPath(src: string): string | null {
  if (/^file:/i.test(src)) return fileUriPath(src);
  try {
    const path = decodeURIComponent(src.replace(/[?#].*$/s, ""));
    return !path || /^[\\/]{2}|[\u0000-\u001f\u007f]/.test(path) ? null : path;
  } catch { return null; }
}
