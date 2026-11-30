import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Braces, ChevronDown, ChevronRight, CircleAlert, FileCode, MessageSquare, Terminal } from "lucide-react";
import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { match } from "ts-pattern";
import { machinePath } from "../../shared/machines.ts";
import type { ConversationPart } from "../../shared/protocol.ts";
import { FileChipRootContext } from "../components/FilePathLink.tsx";
import { Markdown, MarkdownImageRenderContext } from "../components/Markdown.tsx";
import { useT } from "../lib/i18n.ts";
import type { GalleryImage } from "../lib/imageViewer.ts";
import { ChatImage, ChatImageGallery } from "./ChatImage.tsx";
import { chatImageReference, chatImageSource, chatPromptImages, splitImagePaths, toolImagePaths } from "./imageSources.ts";
import { getTransport } from "../lib/transport.ts";
import { endedOnAnswer, formatWorkDurationMs } from "../lib/workBlocks.ts";
import type { ChatRow, ChatSnapshot } from "./store.ts";

type Resource = { machineId: string; paneId: string };
type Step = { id: string; active: boolean; choices: Map<string, boolean> };
type Part = { part: ConversationPart; resource: Resource; live: boolean; workingTurn: boolean; reply: boolean; step: Step };
type DisplayRow = {
  id: string;
  row: ChatRow;
  part?: ConversationPart;
  first: boolean;
  last: boolean;
  legacyReply?: boolean;
};
const STEP_SUMMARY_LIMIT = 120;

export function Transcript({ snapshot, agent, resource, checkoutRoot, loadOlder, tail }: {
  snapshot: ChatSnapshot; agent: string; resource: Resource; checkoutRoot: string | null; loadOlder: () => void; tail?: ReactNode;
}) {
  const t = useT();
  const list = useRef<LegendListRef>(null);
  const choices = useRef(new Map<string, boolean>());
  const [away, setAway] = useState(false);
  const markdownImages = useMemo(() => ({
    render: ({ interactive, ...source }: { src: string; alt?: string; destination?: boolean; explicit?: boolean; interactive: boolean }) => {
      const image = chatImageSource({ resource, ...source });
      return image === null ? null : <ChatImage image={image} interactive={interactive} />;
    },
    splitPaths: splitImagePaths,
  }), [resource]);
  const display = useMemo(() => transcriptRows(snapshot.rows), [snapshot.rows]);
  const newest = display.at(-1)?.id;
  const previousNewest = useRef(newest);
  const entering = previousNewest.current !== newest ? newest : undefined;
  useLayoutEffect(() => { previousNewest.current = newest; }, [newest]);
  const lastTurn = display.at(-1)?.row;
  const working = snapshot.space?.status === "bound" && snapshot.space.working && lastTurn?.turn.role === "assistant" && !lastTurn.turn.turn_complete;
  const workingTurnId = working && lastTurn && !endedOnAnswer(lastTurn.turn) ? lastTurn.id : undefined;
  const renderFlags = `${newest ?? ""}:${working}:${workingTurnId ?? ""}:${entering ?? ""}`;
  const renderItem = useCallback(({ item }: { item: DisplayRow }) => (
    <Message item={item} resource={resource} agent={agent} checkoutRoot={checkoutRoot} live={working && newest === item.id}
      workingTurn={workingTurnId === item.row.id} entering={entering === item.id} choices={choices.current} />
  ), [agent, checkoutRoot, entering, newest, resource, working, workingTurnId]);
  const onScroll = useCallback((event: Parameters<NonNullable<React.ComponentProps<typeof LegendList>["onScroll"]>>[0]) => {
    const { contentSize, layoutMeasurement, contentOffset } = event.nativeEvent;
    setAway(contentSize.height - layoutMeasurement.height - contentOffset.y > 120);
  }, []);
  return <MarkdownImageRenderContext.Provider value={markdownImages}>
    <div className="next-chat-transcript">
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
    </div>
  </MarkdownImageRenderContext.Provider>;
}

function transcriptRows(rows: readonly ChatRow[]): DisplayRow[] {
  return rows.flatMap<DisplayRow>((row) => {
    if (row.turn.role === "user" || row.turn.parts.length === 0) {
      return [{ id: String(row.id), row, first: true, last: true }];
    }
    const parts = row.turn.parts.filter((part) => part.kind !== "tool" || !part.native_wrapper);
    let replyStart = parts.length;
    while (replyStart > 0) {
      const part = parts[replyStart - 1];
      if (part?.kind !== "image" && (part?.kind !== "text" || part.phase === "commentary")) break;
      replyStart--;
    }
    const occurrences = new Map<string, number>();
    return parts.map((part, index) => {
      const key = part.kind === "tool" ? `tool:${part.call_id ?? part.name}` : part.kind;
      const occurrence = occurrences.get(key) ?? 0;
      occurrences.set(key, occurrence + 1);
      return {
        id: `${row.id}:${key}:${occurrence}`, row, part, first: index === 0, last: index === parts.length - 1,
        legacyReply: part.kind === "text" && part.phase === undefined && index >= replyStart,
      };
    });
  });
}

const Message = memo(function Message({ item, resource, agent, checkoutRoot, live, workingTurn, entering, choices }: {
  item: DisplayRow; resource: Resource; agent: string; checkoutRoot: string | null; live: boolean; workingTurn: boolean; entering: boolean; choices: Step["choices"];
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
          {mine ? <MarkdownImageRenderContext.Provider value={null}>
            <UserParts parts={parts} resource={resource} />
          </MarkdownImageRenderContext.Provider> : parts.map((value, index) => <PartView key={index} part={value} resource={resource} live={live}
            workingTurn={workingTurn} reply={value.kind === "text" && value.phase === "final_answer" || item.legacyReply === true && !workingTurn}
            step={{ id: `${item.id}:${index}`, active: live && workingTurn, choices }} />)}
        </FileChipRootContext.Provider>
      </div>
      {mine && row.turn.input_kind === "steering" && <small className="next-chat-steered">{t("Steered the current turn")}</small>}
    </div>
  </article>;
});

function UserParts({ parts, resource }: { parts: readonly ConversationPart[]; resource: Resource }) {
  const t = useT();
  const images = new Map<string, GalleryImage>();
  const prose = parts.map((part, index) => {
    if (part.kind === "image") {
      const image = chatImageReference({ resource, image: part, name: t("Attached image"), index });
      images.set(image.src, image);
    }
    if (part.kind !== "text") return null;
    const prompt = chatPromptImages({ resource, text: part.text });
    for (const image of prompt.images) images.set(image.src, image);
    return prompt.text.trim() ? <Markdown key={index}>{prompt.text}</Markdown> : null;
  });
  return <>{prose}<ChatImageGallery images={images.values()} /></>;
}

function PartView({ part, resource, live, workingTurn, reply, step }: Part) {
  const t = useT();
  return match(part)
    .with({ kind: "text" }, ({ text, failed }) => {
      if (reply && !failed) return <StreamingText text={text} live={live} />;
      const active = step.active && !failed;
      const progress = active ? t("Running") : t("Done");
      return <Disclosure step={{ ...step, active }} icon={failed ? <CircleAlert /> : <MessageSquare />}
        label={t("Update")} summary={firstLine(text)} state={failed ? t("Failed") : progress} failed={failed} durationMs={null}>
        <StreamingText text={text} live={active} />
      </Disclosure>;
    })
    .with({ kind: "thinking" }, ({ text, completed, duration_ms }) => {
      const active = step.active && !completed;
      return <Disclosure step={{ ...step, active }} icon={<Braces />} label={t("Thinking")} summary={firstLine(text)}
        state={active ? t("Running") : t("Done")} durationMs={duration_ms ?? null}><Markdown>{text}</Markdown></Disclosure>;
    })
    .with({ kind: "tool" }, (tool) => <Tool tool={tool} resource={resource} step={step} workingTurn={workingTurn} />)
    .with({ kind: "image" }, (image) => <ChatImage image={chatImageReference({ resource, image, index: 0, name: t("Conversation image") })} />)
    .with({ kind: "skill" }, ({ skill }) => <Disclosure step={{ ...step, active: false }} icon={<FileCode />} label={skill.name} summary={skill.status}><code>{skill.path}</code></Disclosure>)
    .with({ kind: "compact" }, ({ text }) => <Disclosure step={{ ...step, active: false }} icon={<FileCode />} label={t("Context summary")}><Markdown>{text}</Markdown></Disclosure>)
    .with({ kind: "notice" }, ({ text }) => <div className="next-chat-note"><Markdown>{text}</Markdown></div>)
    .with({ kind: "shell" }, ({ command, stdout, stderr }) => <Disclosure step={{ ...step, active: false }} icon={<Terminal />} label={t("Command")} summary={firstLine(command)}><pre>{[stdout, stderr].filter(Boolean).join("\n")}</pre></Disclosure>)
    .with({ kind: "task_result" }, ({ tasks }) => <>{tasks.map((task) => <Disclosure key={task.id} step={{ ...step, id: `${step.id}:${task.id}`, active: false }}
      icon={<Terminal />} label={task.title} summary={task.status}><Markdown>{task.result}</Markdown></Disclosure>)}</>)
    .with({ kind: "goal_wait" }, () => <p className="next-chat-note">{t("Waiting for background work")}</p>)
    .exhaustive();
}

function firstLine(text: string): string {
  return text.trimStart().slice(0, STEP_SUMMARY_LIMIT).split(/\r?\n/, 1)[0] ?? "";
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

function Tool({ tool, resource, step, workingTurn }: { tool: Extract<ConversationPart, { kind: "tool" }>; resource: Resource; step: Step; workingTurn: boolean }) {
  const t = useT();
  const [full, setFull] = useState<string>();
  const [outputStatus, setOutputStatus] = useState<"idle" | "loading" | "problem">("idle");
  const failed = tool.error || tool.state === "error" || (tool.exit_code ?? 0) !== 0;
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
  const state = match({ failed, phase: tool.state, workingTurn })
    .with({ failed: true }, () => t("Failed"))
    .with({ failed: false, phase: "pending", workingTurn: true }, () => t("Running"))
    .with({ failed: false, phase: "pending", workingTurn: false }, () => t("Incomplete"))
    .with({ failed: false, phase: "ok" }, { failed: false, phase: "error" }, { failed: false, phase: undefined }, () => t("Done"))
    .exhaustive();
  const outputLabel = { problem: t("Try again"), loading: t("Reading output…"), idle: t("Show full output") };
  const images = useMemo(() => tool.images?.length
    ? tool.images.map((image, index) => chatImageReference({ resource, image, index, name: t("Conversation image") }))
    : toolImagePaths(tool).flatMap((path) => chatImageSource({ resource, src: path }) ?? []), [resource, t, tool]);
  return <><Disclosure step={{ ...step, active: step.active && tool.state === "pending" && !failed }}
    icon={icon} label={tool.name} summary={tool.summary === tool.name ? undefined : firstLine(tool.summary)}
    state={state} failed={failed} durationMs={tool.duration_ms ?? null}>
    {tool.input && <div className="next-chat-tool-section"><strong>{inputDiff ? t("Diff") : t("Input")}</strong>
      {inputDiff ? <Diff text={tool.input} /> : <pre>{tool.input}</pre>}</div>}
    {output && <div className="next-chat-tool-section"><strong>{outputDiff ? t("Diff") : t("Output")}</strong>
      {outputDiff ? <Diff text={output} /> : <pre>{output}</pre>}</div>}
    {tool.output_ref && full === undefined && <button type="button" disabled={outputStatus === "loading"}
      onClick={() => { if (tool.output_ref) void readOutput(tool.output_ref); }}>
      {outputLabel[outputStatus]}
    </button>}
  </Disclosure><ChatImageGallery images={images} /></>;
}

function Disclosure({ step, icon, label, summary, state, failed, durationMs, children }: {
  step: Step; icon: ReactNode; label: string; summary?: string; state?: string; failed?: boolean; durationMs?: number | null; children: ReactNode;
}) {
  const t = useT();
  const bodyId = useId();
  const [choice, setChoice] = useState(() => step.choices.get(step.id));
  const open = choice ?? step.active;
  const openContent = useRef<ReactNode>(null);
  useLayoutEffect(() => {
    // A result can be taller than its running preview. Keep the closing height tied to the preview.
    if (open) openContent.current = children;
  }, [children, open]);
  const content = open ? children : openContent.current;
  const duration = typeof durationMs === "number" ? formatWorkDurationMs(durationMs) : null;
  return <div className="next-chat-tool" data-open={open}>
    <button className="next-chat-tool-summary" type="button" aria-expanded={open} aria-controls={bodyId} onClick={() => {
      step.choices.set(step.id, !open);
      setChoice(!open);
    }}>
      <span className="next-chat-tool-icon" aria-hidden="true">{icon}</span>
      <strong>{label}</strong>
      {summary && <span className="next-chat-tool-label">{summary}</span>}
      {state && <small className={failed ? "next-chat-step-status next-chat-error" : "next-chat-step-status"}>{state}</small>}
      {durationMs !== undefined && <small className="next-chat-step-duration" title={duration === null ? t("Duration unavailable") : undefined}>{duration ?? "—"}</small>}
      <ChevronRight className="next-chat-tool-chevron" aria-hidden="true" />
    </button>
    <div className="next-chat-tool-content" id={bodyId} inert={!open}>
      <div className="next-chat-tool-clip">{content !== null && <div className="next-chat-tool-body">{content}</div>}</div>
    </div>
  </div>;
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

function resourcePath({ resource, reference, kind }: { resource: Resource; reference: string; kind: "tool-output" }): string {
  const params = new URLSearchParams({ pane_id: resource.paneId, ref: reference });
  return `${machinePath(resource.machineId, `pane/conversation/${kind}`)}?${params}`;
}
