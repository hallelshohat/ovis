import { machinePath } from "../../shared/machines.ts";
import type { ConversationPart } from "../../shared/protocol.ts";
import { fileUrl } from "./api.ts";
import type { Translate } from "./i18n.ts";
import { attachmentFileName, mentionFileName } from "./imageViewer.ts";
import { folderPattern, pasteFolder } from "./pasteFolders.ts";
import { toolDisplayName } from "./toolVerbs.ts";
import type { GalleryImage } from "./imageViewer.ts";
import type { WorkImage } from "./workImages.ts";

export function toolGalleryImage(machineId: string, paneId: string, image: WorkImage, t: Translate): GalleryImage {
  return {
    src: machinePath(machineId, `pane/conversation/image?${new URLSearchParams({ pane_id: paneId, ref: image.ref }).toString()}`),
    name: t("Image {n} from {tool}", { n: image.ordinal + 1, tool: toolDisplayName(image.part.name) }),
    file: attachmentFileName(image.mediaType, image.ordinal),
  };
}

const MENTION = /(?:^|\s)@((?:\/|[a-z]:[\\/])(?:(?:(?!\s(?:@\S|[\\/]|~[\\/]|[a-z]:[\\/]))[^\r\n\t]){0,1024}?[\\/]\.ovis[\\/][^\s\\/]*-\d{8}-\d{6}-[0-9a-f]{8}\.(?:png|jpe?g|gif|webp|svg)(?=\s|$)|(?:(?!\s(?:@\S|[\\/]|~[\\/]|[a-z]:[\\/])|\.(?:png|jpe?g|gif|webp|svg)\s)[^\r\n\t]){0,1024}?[\\/][^\s\\/]*-\d{8}-\d{6}-[0-9a-f]{8}\.(?:png|jpe?g|gif|webp|svg)(?=\s|$))|\S+\.(?:png|jpe?g|gif|webp|svg)(?=\s|$))/gi;
const uploadsUnder = new Map<string, RegExp>();

/** The folder is matched as its server wrote it, case and all: MENTION's `i` would let a different folder in. */
function uploadPattern(folder: string): RegExp {
  let pattern = uploadsUnder.get(folder);
  if (pattern === undefined) {
    pattern = new RegExp(String.raw`(^|\s)@(${folderPattern(folder)}[\\/][^\s\\/]*-\d{8}-\d{6}-[0-9a-f]{8}\.(?:png|jpe?g|gif|webp|svg))(?=\s|$)`, "g");
    uploadsUnder.set(folder, pattern);
  }
  return pattern;
}

export function splitImageMentions({ text, folder }: { text: string; folder?: string | undefined }): { text: string; paths: string[] } {
  if (!text.includes("@")) return { text, paths: [] };
  const found: { start: number; end: number; path: string }[] = [];
  const rest = folder ? text.replace(uploadPattern(folder), (whole: string, lead: string, path: string, at: number) => {
    found.push({ start: at + lead.length, end: at + whole.length, path });
    return lead + " ".repeat(whole.length - lead.length);
  }) : text;
  for (const match of rest.matchAll(MENTION)) {
    const path = match[1]!;
    const end = match.index + match[0].length;
    found.push({ start: end - path.length - 1, end, path });
  }
  found.sort((a, b) => a.start - b.start);
  let offset = 0;
  const prose = found.map(({ start, end }) => {
    const portion = text.slice(offset, start);
    offset = end;
    return portion;
  });
  prose.push(text.slice(offset));
  return { text: prose.join(""), paths: [...new Set(found.map(({ path }) => path))] };
}

export function userGalleryImages(machineId: string, paneId: string, parts: readonly ConversationPart[], text: string, t: Translate): GalleryImage[] {
  const pasted = parts.filter((part): part is Extract<ConversationPart, { kind: "image" }> => part.kind === "image");
  // Uploads insert an unquoted absolute path, and the pane's cwd may hold spaces (an iCloud folder).
  // A path with spaces counts only in the shape an upload takes (server/paste.ts: `<name>-<YYYYMMDD>-
  // <HHMMSS>-<8 hex>.<ext>`), so prose after another @mention never reads as a file; it stops at a
  // line break, the next mention or path (a folder's " @" followed by a space is part of it), as
  // lib/tabLabels.ts reads it, and is bounded so a long line stays quick to scan.
  const { paths: mentioned } = splitImageMentions({ text, folder: pasteFolder(machineId) });
  return [
    ...pasted.map((part, index): GalleryImage => ({
      src: machinePath(machineId, `pane/conversation/image?${new URLSearchParams({ pane_id: paneId, ref: part.ref }).toString()}`),
      name: t("Attached image"),
      file: attachmentFileName(part.media_type, index),
    })),
    ...mentioned.map((path): GalleryImage => ({ src: fileUrl(path, paneId, machineId), name: path, file: mentionFileName(path) })),
  ];
}
