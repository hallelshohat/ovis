import { Check, Copy } from "lucide-react";
import { useMemo, useState } from "react";

import { foldToolOutput } from "../../../../packages/protocol/markdown.ts";
import { CodeLines, useHighlightedLines } from "../components/HighlightedCode.tsx";
import { copyText } from "../lib/clipboard.ts";
import { formatTokens } from "../lib/compose.ts";
import { CHAT_HIGHLIGHT_LIMIT } from "../lib/highlight.ts";
import { useT } from "../lib/i18n.ts";
import { formatWorkDurationMs } from "../lib/workBlocks.ts";
import { commandSegments, outputBody, type BashCall, type CommandSegment } from "./bashCall.ts";

function Code({ text, language }: { text: string; language: string | null }) {
  const { lines } = useHighlightedLines(text, language, CHAT_HIGHLIGHT_LIMIT);
  return <CodeLines lines={lines} open={null} wrap />;
}

function Segment({ segment, afterHeredoc }: { segment: CommandSegment; afterHeredoc: boolean }) {
  // the line after a heredoc body is its terminator, not a new command: no prompt there
  if (segment.kind === "shell") return <div className="next-chat-term-cmd" data-after-heredoc={afterHeredoc || undefined}><Code text={segment.text} language="shell" /></div>;
  return <div className="next-chat-term-heredoc" data-language={segment.language ?? "text"}><Code text={segment.body} language={segment.language} /></div>;
}

/** A command call's command as a terminal shows it: a `$` prompt, wrapped lines, heredoc bodies as their own blocks. */
export function BashInput({ call }: { call: BashCall }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const segments = useMemo(() => commandSegments(call.command), [call.command]);
  const copy = async (): Promise<void> => {
    const ok = await copyText(call.command);
    setCopied(ok);
    setCopyFailed(!ok);
    if (ok) window.setTimeout(() => setCopied(false), 1500);
  };
  const label = t(copied ? "Command copied" : "Copy command");
  return <div className="next-chat-term is-command">
    <button type="button" className="icon-button next-chat-term-copy" onClick={() => void copy()} aria-label={label} title={label}>
      {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
    </button>
    {(call.description !== null || call.timeoutMs !== null || call.background) && <div className="next-chat-term-head">
      {call.description !== null && <small className="next-chat-term-label">{call.description}</small>}
      {call.timeoutMs !== null && <small className="next-chat-term-label">{t("Timeout {time}", { time: formatWorkDurationMs(call.timeoutMs) ?? "" })}</small>}
      {call.background && <small className="next-chat-term-label">{t("Background")}</small>}
    </div>}
    {copyFailed && <p className="markdown-code-error" role="alert">{t("Couldn't copy. Select the text and copy it manually.")}</p>}
    {segments.map((segment, index) => <Segment key={index} segment={segment} afterHeredoc={segments[index - 1]?.kind === "heredoc"} />)}
  </div>;
}

/** A command's output in the same terminal style, its exit code as a chip and a failure in the error color. */
export function BashOutput({ output, exitCode, failed }: { output: string; exitCode: number | null; failed: boolean }) {
  const t = useT();
  const body = useMemo(() => outputBody(output), [output]);
  const fold = useMemo(() => foldToolOutput(body), [body]);
  const [expanded, setExpanded] = useState(false);
  const folded = fold !== null && !expanded;
  const error = exitCode !== null && exitCode !== 0;
  return <div className="next-chat-term is-output" data-failed={failed || error || undefined}>
    <div className="next-chat-term-head">
      <small className="next-chat-term-label">{failed ? t("Error") : t("Output")}</small>
      {exitCode !== null && <small className="next-chat-term-exit" data-error={error || undefined}>{t("exit {n}", { n: exitCode })}</small>}
    </div>
    <pre className="next-chat-term-out">{folded ? fold.head : body}</pre>
    {fold !== null && <button type="button" className="markdown-code-more" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? t("Show less") : fold.lines !== null ? t("Show all {n} lines", { n: fold.lines }) : t("Show all {size} characters", { size: formatTokens(body.length) })}
    </button>}
  </div>;
}
