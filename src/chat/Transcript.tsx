import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Braces, ChevronDown, ChevronRight, CircleAlert, FileCode, Terminal } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { match } from "ts-pattern";
import { machinePath } from "../../shared/machines.ts";
import type { ConversationPart } from "../../shared/protocol.ts";
import { FileChipRootContext } from "../components/FilePathLink.tsx";
import { Markdown } from "../components/Markdown.tsx";
import { useT } from "../lib/i18n.ts";
import { getTransport, serverResourceUrl } from "../lib/transport.ts";
import type { ChatRow, ChatSnapshot } from "./store.ts";

type Resource = { machineId: string; paneId: string };
type Part = { part: ConversationPart; resource: Resource; live: boolean };
type DisplayRow = {
  id: string;
  row: ChatRow;
  part?: ConversationPart;
  first: boolean;
  last: boolean;
};

export function Transcript({ snapshot, agent, resource, checkoutRoot, loadOlder, tail }: {
  snapshot: ChatSnapshot; agent: string; resource: Resource; checkoutRoot: string | null; loadOlder: () => void; tail?: ReactNode;
}) {
  const t = useT();
  const list = useRef<LegendListRef>(null);
  const [away, setAway] = useState(false);
  const display = useMemo(() => transcriptRows(snapshot.rows), [snapshot.rows]);
  const newest = display.at(-1)?.id;
  const previousNewest = useRef(newest);
  const entering = previousNewest.current !== newest ? newest : undefined;
  useLayoutEffect(() => { previousNewest.current = newest; }, [newest]);
  const working = snapshot.space?.status === "bound" && snapshot.space.working;
  const renderFlags = `${newest ?? ""}:${working}:${entering ?? ""}`;
  const renderItem = useCallback(({ item }: { item: DisplayRow }) => (
    <Message item={item} resource={resource} agent={agent} checkoutRoot={checkoutRoot} live={working && newest === item.id} entering={entering === item.id} />
  ), [agent, checkoutRoot, entering, newest, resource, working]);
  const onScroll = useCallback((event: Parameters<NonNullable<React.ComponentProps<typeof LegendList>["onScroll"]>>[0]) => {
    const { contentSize, layoutMeasurement, contentOffset } = event.nativeEvent;
    setAway(contentSize.height - layoutMeasurement.height - contentOffset.y > 120);
  }, []);
  return <div className="next-chat-transcript">
    <LegendList
      ref={list}
      className="next-chat-scroll"
      contentContainerClassName="next-chat-lane"
      role="log"
      aria-live="off"
      aria-label={t("Conversation")}
      data={display}
      extraData={renderFlags}
      keyExtractor={(row) => row.id}
      renderItem={renderItem}
      estimatedItemSize={70}
      drawDistance={350}
      recycleItems={false}
      initialScrollAtEnd
      maintainScrollAtEnd
      maintainVisibleContentPosition
      onScroll={onScroll}
      onStartReached={snapshot.before && snapshot.older === "idle" ? loadOlder : undefined}
      onStartReachedThreshold={0.12}
      ListHeaderComponent={snapshot.before ? <div className="next-chat-history">
        <button type="button" onClick={loadOlder} disabled={snapshot.older === "loading"}>{match(snapshot.older)
          .with("idle", () => t("Load older messages"))
          .with("loading", () => t("Reading older messages…"))
          .with("problem", () => t("Try again"))
          .exhaustive()}</button>
      </div> : null}
      ListFooterComponent={tail ? <div className="next-chat-tail">{tail}</div> : null}
    />
    {away && <button type="button" className="next-chat-jump" onClick={() => {
      void list.current?.scrollToEnd({ animated: !matchMedia("(prefers-reduced-motion: reduce)").matches });
    }}><ChevronDown aria-hidden="true" />{t("Jump to latest")}</button>}
  </div>;
}

function transcriptRows(rows: readonly ChatRow[]): DisplayRow[] {
  return rows.flatMap<DisplayRow>((row) => {
    if (row.turn.role === "user" || row.turn.parts.length === 0) {
      return [{ id: String(row.id), row, first: true, last: true }];
    }
    const parts = row.turn.parts.filter((part) => part.kind !== "tool" || !part.native_wrapper);
    return parts.map((part, index) => ({
      id: `${row.id}:${index}`, row, part, first: index === 0, last: index === parts.length - 1,
    }));
  });
}

const Message = memo(function Message({ item, resource, agent, checkoutRoot, live, entering }: {
  item: DisplayRow; resource: Resource; agent: string; checkoutRoot: string | null; live: boolean; entering: boolean;
}) {
  const t = useT();
  const { row, part, first, last } = item;
  const mine = row.turn.role === "user";
  const date = row.turn.ts === null ? null : new Date(row.turn.ts);
  const parts = part ? [part] : row.turn.parts;
  return <article className={`next-chat-message ${mine ? "next-chat-mine" : "next-chat-reply"}`}
    data-chat-row={item.id} data-chat-entering={entering || undefined} data-chat-first={first} data-chat-last={last}>
    {!mine && <span className="next-chat-avatar" aria-hidden="true">{agent === "Claude Code" ? "✳" : "⌘"}</span>}
    <div className="next-chat-message-body">
      {first && <div className="next-chat-byline">
        <strong>{mine ? t("You") : agent}</strong>
        {date && Number.isFinite(date.getTime()) && <time dateTime={row.turn.ts ?? undefined}>{date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time>}
      </div>}
      {live && !mine && <span className="next-chat-streaming">{t("Responding…")}</span>}
      <div className={mine ? "next-chat-bubble" : "next-chat-prose"}>
        <FileChipRootContext.Provider value={mine ? undefined : checkoutRoot}>
          {parts.map((value, index) => <PartView key={index} part={value} resource={resource} live={live && index === parts.length - 1} />)}
        </FileChipRootContext.Provider>
      </div>
      {mine && row.turn.input_kind === "steering" && <small className="next-chat-steered">{t("Steered the current turn")}</small>}
    </div>
  </article>;
});

function PartView({ part, resource, live }: Part) {
  const t = useT();
  return match(part)
    .with({ kind: "text" }, ({ text, failed }) => <div className={failed ? "next-chat-error" : undefined}>
      <StreamingText text={text} live={live} />
    </div>)
    .with({ kind: "thinking" }, ({ text }) => <Disclosure icon={<Braces />} label={t("Thinking")} summary={text.split("\n")[0]}><Markdown>{text}</Markdown></Disclosure>)
    .with({ kind: "tool" }, (tool) => tool.native_wrapper ? null : <Tool tool={tool} resource={resource} />)
    .with({ kind: "image" }, ({ ref }) => <TranscriptImage resource={resource} reference={ref} />)
    .with({ kind: "skill" }, ({ skill }) => <Disclosure icon={<FileCode />} label={skill.name} summary={skill.status}><code>{skill.path}</code></Disclosure>)
    .with({ kind: "compact" }, ({ text }) => <Disclosure icon={<FileCode />} label={t("Context summary")}><Markdown>{text}</Markdown></Disclosure>)
    .with({ kind: "notice" }, ({ text }) => <div className="next-chat-note"><Markdown>{text}</Markdown></div>)
    .with({ kind: "shell" }, ({ command, stdout, stderr }) => <Disclosure icon={<Terminal />} label={t("Command")} summary={command}><pre>{[stdout, stderr].filter(Boolean).join("\n")}</pre></Disclosure>)
    .with({ kind: "task_result" }, ({ tasks }) => <>{tasks.map((task) => <Disclosure key={task.id} icon={<Terminal />} label={task.title} summary={task.status}><Markdown>{task.result}</Markdown></Disclosure>)}</>)
    .with({ kind: "goal_wait" }, () => <p className="next-chat-note">{t("Waiting for background work")}</p>)
    .exhaustive();
}

function StreamingText({ text, live }: { text: string; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef(text);
  useLayoutEffect(() => {
    const grew = text.length > previous.current.length;
    previous.current = text;
    if (!live || !grew || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const effect = ref.current?.animate([{ opacity: .84 }, { opacity: 1 }], { duration: 190, easing: "ease-out" });
    return () => effect?.cancel();
  }, [text, live]);
  return <div ref={ref} className={live ? "next-chat-live-text" : undefined}><Markdown>{text}</Markdown>
    {live && <span className="next-chat-caret" aria-hidden="true" />}</div>;
}

function Tool({ tool, resource }: { tool: Extract<ConversationPart, { kind: "tool" }>; resource: Resource }) {
  const t = useT();
  const [full, setFull] = useState<string>();
  const [outputStatus, setOutputStatus] = useState<"idle" | "loading" | "problem">("idle");
  const failed = tool.error || tool.state === "error";
  const output = full ?? tool.output;
  const inputDiff = isDiff(tool.input);
  const outputDiff = isDiff(output);

  async function readOutput(reference: string): Promise<void> {
    setOutputStatus("loading");
    try {
      const response = await getTransport().fetch(resourcePath({ resource, reference, kind: "tool-output" }), { signal: AbortSignal.timeout(3_000) });
      if (!response.ok) { setOutputStatus("problem"); return; }
      setFull(await response.text());
      setOutputStatus("idle");
    } catch { setOutputStatus("problem"); }
  }

  const icon = match({ failed, diff: inputDiff || outputDiff })
    .with({ failed: true }, () => <CircleAlert />)
    .with({ failed: false, diff: true }, () => <FileCode />)
    .with({ failed: false, diff: false }, () => <Terminal />)
    .exhaustive();
  const state = match({ failed, phase: tool.state })
    .with({ failed: true }, () => t("Error"))
    .with({ failed: false, phase: "pending" }, () => t("Running"))
    .with({ failed: false, phase: "ok" }, { failed: false, phase: "error" }, { failed: false, phase: undefined }, () => undefined)
    .exhaustive();
  const outputLabel = { problem: t("Try again"), loading: t("Reading output…"), idle: t("Show full output") };
  return <Disclosure icon={icon} label={tool.name} summary={tool.summary} state={state} failed={failed}>
    {tool.input && <div className="next-chat-tool-section"><strong>{inputDiff ? t("Diff") : t("Input")}</strong>
      {inputDiff ? <Diff text={tool.input} /> : <pre>{tool.input}</pre>}</div>}
    {output && <div className="next-chat-tool-section"><strong>{outputDiff ? t("Diff") : t("Output")}</strong>
      {outputDiff ? <Diff text={output} /> : <pre>{output}</pre>}</div>}
    {tool.images?.map((image) => <TranscriptImage key={image.ref} resource={resource} reference={image.ref} />)}
    {tool.output_ref && full === undefined && <button type="button" disabled={outputStatus === "loading"}
      onClick={() => { if (tool.output_ref) void readOutput(tool.output_ref); }}>
      {outputLabel[outputStatus]}
    </button>}
  </Disclosure>;
}

function Disclosure({ icon, label, summary, state, failed, children }: {
  icon: ReactNode; label: string; summary?: string; state?: string; failed?: boolean; children: ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return <details className="next-chat-tool" onToggle={(event) => { if (event.currentTarget.open) setOpened(true); }}>
    <summary>
      <span className="next-chat-tool-icon" aria-hidden="true">{icon}</span>
      <strong>{label}</strong>
      {summary && <span className="next-chat-tool-label">{summary}</span>}
      {state && <small className={failed ? "next-chat-error" : undefined}>{state}</small>}
      <ChevronRight className="next-chat-tool-chevron" aria-hidden="true" />
    </summary>
    <div className="next-chat-tool-body">{opened && children}</div>
  </details>;
}

function isDiff(text: string): boolean {
  return /(^|\n)(?:diff --git |\*\*\* (?:Update|Add|Delete) File:|@@ )/.test(text);
}

function Diff({ text }: { text: string }) {
  return <pre className="next-chat-diff">{text.split("\n").map((line, index) => (
    <code key={index} data-diff={lineTone(line)}>{line || " "}</code>
  ))}</pre>;
}

function lineTone(line: string): "add" | "remove" | undefined {
  if (line.startsWith("+")) return "add";
  if (line.startsWith("-")) return "remove";
  return undefined;
}

function TranscriptImage({ resource, reference }: { resource: Resource; reference: string }) {
  const t = useT();
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const request = new AbortController();
    void Promise.resolve(serverResourceUrl(resourcePath({ resource, reference, kind: "image" }), undefined, request.signal)).then((path) => {
      if (!request.signal.aborted) setUrl(path);
    }).catch(() => {});
    return () => request.abort();
  }, [resource, reference]);
  return url ? <img className="next-chat-image" src={url} alt={t("Conversation image")} loading="lazy" /> : null;
}

function resourcePath({ resource, reference, kind }: { resource: Resource; reference: string; kind: "image" | "tool-output" }): string {
  const params = new URLSearchParams({ pane_id: resource.paneId, ref: reference });
  return `${machinePath(resource.machineId, `pane/conversation/${kind}`)}?${params}`;
}
