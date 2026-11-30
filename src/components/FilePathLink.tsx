import { Check, Copy } from "lucide-react";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { copyText } from "../lib/clipboard.ts";
import { fileLineTarget, filePathLabel, pathParts, shortFileDirectory, splitFilePaths } from "../lib/filePaths.ts";
import { FileNameLookupContext } from "../lib/fileNameLookup.ts";
import { useT } from "../lib/i18n.ts";
import { FileGlyph } from "./FileGlyph.tsx";

/** Undefined uses plain Markdown links. Null enables chips without a checkout root. */
export const FileChipRootContext = createContext<string | null | undefined>(undefined);

/**
 * Text past this many characters stays plain: a whole tool output can be megabytes, and every
 * path in it would be an element.
 */
export const FILE_LINK_LIMIT = 256 * 1024;
/** Nor does a text with more paths than this link any: a listing of thousands would be thousands of buttons. */
export const FILE_LINK_COUNT = 500;

/** Whether `text` links its paths at all: short enough, and not a listing of thousands. */
export function linksFilePaths(text: string): boolean {
  return text.length <= FILE_LINK_LIMIT && splitFilePaths(text).filter((part) => typeof part !== "string").length <= FILE_LINK_COUNT;
}

/** A file path the viewer opens: a button that reads as the text or code it replaced. */
export function FilePathLink({ path, code, open, chipRoot, label }: { path: string; code: boolean; open: (path: string) => void; chipRoot?: string | null; label?: ReactNode }) {
  const t = useT();
  if (chipRoot !== undefined && !/[\\/]$/.test(path)) return <FileChip path={path} root={chipRoot} open={open} />;
  const text = code ? <code>{path}</code> : path;
  return <button type="button" className={`markdown-file${code ? " is-code" : ""}`} title={t("Open {path}", { path })} onClick={() => open(path)}>{label ?? text}</button>;
}

function FileChip({ path, root, open }: { path: string; root: string | null; open: (path: string) => void }) {
  const t = useT();
  const source = fileLineTarget(path);
  const { folder, stem, extension } = pathParts(filePathLabel({ path: source.path, root }));
  const name = stem + extension;
  const [copied, setCopied] = useState<string>();
  useEffect(() => {
    if (copied === undefined) return;
    const timer = window.setTimeout(() => setCopied(undefined), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  const done = copied === path;
  return <span className="next-chat-file-chip">
    <button type="button" className="next-chat-file-open" title={path} aria-label={t("Open {path}", { path })} onClick={() => open(path)}>
      <FileGlyph name={name} /><strong className="next-chat-file-name">{name}</strong>
      {folder !== "" && <span className="next-chat-file-folder">{shortFileDirectory(folder)}</span>}
      {source.line !== null && <span className="next-chat-file-line">{source.line}</span>}
    </button>
    <button type="button" className="next-chat-file-copy" title={t("Copy path")} aria-label={t("Copy path")}
      onClick={() => { void copyText(path).then((ok) => setCopied(ok ? path : undefined)); }}>
      {done ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </button>
    <span className="visually-hidden" role="status">{done ? t("Path copied") : ""}</span>
  </span>;
}

/**
 * A bare name in a code span (`README.md`): a link while the pane's PC may have it, plain code
 * once it has nothing of that name (lib/fileNameLookup.ts). An answer asked again keeps the last
 * one shown until it comes.
 */
export function CodeFileName({ name, open, chipRoot }: { name: string; open: (path: string) => void; chipRoot?: string | null }) {
  const lookup = useContext(FileNameLookupContext);
  const [missing, setMissing] = useState(() => lookup?.known(name) === false);
  useEffect(() => {
    if (lookup === null) return;
    let live = true;
    void lookup.ask(name).then((found) => { if (live) setMissing(!found); });
    return () => { live = false; };
  }, [lookup, name]);
  return missing && lookup !== null ? <code>{name}</code> : <FilePathLink path={name} code open={open} chipRoot={chipRoot} />;
}

/**
 * `text` with the file paths in it as links to the viewer (a tool's output, a log in a code
 * block): `/tmp/shot/t0.png (1600, 1000)` opens the picture. Plain where nothing can open one.
 * With `end`, only the text before it (a folded output's head), a path that end cuts left as text.
 */
export function linkFilePaths(text: string, open: ((path: string) => void) | null, end = text.length): ReactNode {
  if (open === null || text.length > FILE_LINK_LIMIT) return text.slice(0, end);
  const parts = splitFilePaths(text, end);
  if (parts.length === 1 && typeof parts[0] === "string") return parts[0];
  if (parts.filter((part) => typeof part !== "string").length > FILE_LINK_COUNT) return text.slice(0, end);
  return parts.map((part, index) => typeof part === "string" ? part : <FilePathLink key={index} path={part.path} code={false} open={open} />);
}
