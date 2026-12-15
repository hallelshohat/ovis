import { languageForPath } from "../lib/highlight.ts";
import { toolArgs } from "../lib/todos.ts";
import { isCommandTool } from "../lib/workBlocks.ts";

export type BashCall = {
  command: string;
  description: string | null;
  /** Only when the input sets `timeout` (Bash) or `timeout_ms` (Codex) as a positive number. */
  timeoutMs: number | null;
  background: boolean;
};

export type CommandSegment =
  | { kind: "shell"; text: string }
  | { kind: "heredoc"; body: string; terminator: string; language: string | null };

/** A command call's command and labels, read from its JSON input; null when it is no command call we can read. */
export function bashCall(tool: { name: string; input: string; arguments_omitted?: boolean | undefined }): BashCall | null {
  if (!isCommandTool(tool.name) || tool.arguments_omitted) return null;
  const input = toolArgs(tool);
  const command = typeof input.command === "string" ? input.command : typeof input.cmd === "string" ? input.cmd : null;
  if (command === null) return null;
  const positive = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
  return {
    command,
    description: typeof input.description === "string" && input.description.trim() !== "" ? input.description.trim() : null,
    timeoutMs: positive(input.timeout) ?? positive(input.timeout_ms),
    background: input.run_in_background === true,
  };
}

type Opener = { terminator: string; stripTabs: boolean };

const OPENER = /<<(-?)\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2/y;

/** The heredoc openers of one line, outside quotes and `$(( … ))`; a `<<<` here-string is none. */
function openers(line: string): Opener[] {
  const found: Opener[] = [];
  let quote: string | null = null;
  let arithmetic = 0;
  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (quote !== null) {
      if (char === "\\" && quote === "\"") i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\\") { i++; continue; }
    if (char === "'" || char === "\"") { quote = char; continue; }
    if (line.startsWith("$((", i)) { arithmetic++; i += 2; continue; }
    if (arithmetic > 0) {
      if (line.startsWith("))", i)) { arithmetic--; i++; }
      continue;
    }
    if (!line.startsWith("<<", i) || line[i - 1] === "<" || line[i + 2] === "<") continue;
    OPENER.lastIndex = i;
    const match = OPENER.exec(line);
    if (match === null) continue;
    found.push({ terminator: match[3]!, stripTabs: match[1] === "-" });
    i = OPENER.lastIndex - 1;
  }
  return found;
}

/**
 * A command split into shell text and heredoc bodies. Joining every segment's text, bodies and
 * terminators with "\n" gives the command back. A heredoc whose terminator never comes (a cut-off
 * input) leaves the rest as shell text.
 */
export function commandSegments(command: string): CommandSegment[] {
  const lines = command.split("\n");
  const segments: CommandSegment[] = [];
  let shell: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const opened = openers(line);
    shell.push(line);
    i++;
    if (opened.length === 0) continue;
    const bodies: { start: number; end: number; opener: Opener }[] = [];
    let at = i;
    for (const opener of opened) {
      let end = at;
      while (end < lines.length && (opener.stripTabs ? lines[end]!.replace(/^\t+/, "") : lines[end]) !== opener.terminator) end++;
      if (end === lines.length) break;
      bodies.push({ start: at, end, opener });
      at = end + 1;
    }
    if (bodies.length < opened.length) continue;
    const language = heredocLanguage(line);
    for (const { start, end, opener } of bodies) {
      segments.push({ kind: "shell", text: shell.join("\n") });
      shell = [];
      if (end > start) segments.push({ kind: "heredoc", body: lines.slice(start, end).join("\n"), terminator: opener.terminator, language });
      shell.push(lines[end]!);
    }
    i = at;
  }
  segments.push({ kind: "shell", text: shell.join("\n") });
  return segments;
}

const PROGRAMS: [RegExp, string][] = [
  [/^python(\d+(\.\d+)?)?$/, "python"],
  [/^(node|bun|deno)$/, "js"],
  [/^(bash|sh|zsh)$/, "shell"],
  [/^(psql|sqlite3|mysql)$/, "sql"],
];

/** The language of a heredoc body, from the program its opener line feeds; null when not obvious. */
export function heredocLanguage(openerLine: string): string | null {
  const words = openerLine.split(/[\s|;&()]+/).filter((word) => word !== "");
  for (let n = 0; n < words.length; n++) {
    const word = words[n]!.split("/").at(-1)!;
    const program = PROGRAMS.find(([pattern]) => pattern.test(word));
    if (program) return program[1];
    if (word === "cat") {
      const target = words.slice(n + 1).find((next, k, rest) => /^>>?./.test(next) || /^>>?$/.test(rest[k - 1] ?? ""));
      if (target !== undefined) return languageForPath(target.replace(/^>>?/, ""));
    }
    if (word === "tee") {
      const target = words.slice(n + 1).find((next) => !next.startsWith("-") && !next.startsWith("<"));
      if (target !== undefined) return languageForPath(target);
    }
  }
  return null;
}

/** A command's output without the `Exit code N` line Claude writes at the head of a failed Bash result. */
export function outputBody(output: string): string {
  return output.replace(/^Exit code \d+(\n|$)/, "");
}
