import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { Braces, ChevronDown, ChevronRight, CircleAlert, FileCode, Terminal } from "lucide-react";
import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { match } from "ts-pattern";
import { machinePath } from "../../shared/machines.ts";
import type { ConversationPart } from "../../shared/protocol.ts";
import { FileChipRootContext } from "../components/FilePathLink.tsx";
import { Markdown, MarkdownImageRenderContext } from "../components/Markdown.tsx";
import { useT } from "../lib/i18n.ts";
import { plainText } from "../lib/plainText.ts";
import type { GalleryImage } from "../lib/imageViewer.ts";
import { ChatImage, ChatImageGallery } from "./ChatImage.tsx";
import { chatImageReference, chatImageSource, chatPromptImages, splitImagePaths, toolImagePaths } from "./imageSources.ts";
import { getTransport } from "../lib/transport.ts";
import { endedOnAnswer, formatWorkDurationMs } from "../lib/workBlocks.ts";
import type { ChatSnapshot } from "./store.ts";
import { toolFailed, toolRunning, transcriptRows, type ActivityRow, type DisplayRow } from "./transcriptRows.ts";

type Resource = { machineId: string; paneId: string };
type Step = { id: string; active: boolean; choices: Map<string, boolean> };
type Part = { part: ConversationPart; resource: Resource; live: boolean; workingTurn: boolean; reply: boolean; step: Step };
const STEP_SUMMARY_LIMIT = 120;
const ACTIVITY_DURATION_WIDTH_SAMPLE_MS = 3_599_940_000;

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
  const lastTurn = snapshot.rows.at(-1);
  const working = snapshot.space?.status === "bound" && snapshot.space.working && lastTurn?.turn.role === "assistant" && !lastTurn.turn.turn_complete;
  const workingTurnId = working && !endedOnAnswer(lastTurn.turn) ? lastTurn.id : undefined;
  const display = useMemo(() => transcriptRows({ rows: snapshot.rows, workingTurnId }), [snapshot.rows, workingTurnId]);
  const newest = display.at(-1)?.id;
  const previousNewest = useRef(newest);
  const entering = previousNewest.current !== newest ? newest : undefined;
  useLayoutEffect(() => { previousNewest.current = newest; }, [newest]);
  const renderFlags = `${newest ?? ""}:${working}:${workingTurnId ?? ""}:${entering ?? ""}`;
  const renderItem = useCallback(({ item }: { item: DisplayRow }) => (
    <Message item={item} resource={resource} agent={agent} checkoutRoot={checkoutRoot} live={working && lastTurn?.id === item.row.id && newest === item.id}
      workingTurn={workingTurnId === item.row.id} entering={entering === item.id} choices={choices.current} />
  ), [agent, checkoutRoot, entering, lastTurn?.id, newest, resource, working, workingTurnId]);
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

const Message = memo(function Message({ item, resource, agent, checkoutRoot, live, workingTurn, entering, choices }: {
  item: DisplayRow; resource: Resource; agent: string; checkoutRoot: string | null; live: boolean; workingTurn: boolean; entering: boolean; choices: Step["choices"];
}) {
  const t = useT();
  const { row, first, last } = item;
  const mine = row.turn.role === "user";
  const date = row.turn.ts === null ? null : new Date(row.turn.ts);
  const parts = item.kind === "message" && item.part ? [item.part] : row.turn.parts;
  const reply = mine || (item.kind === "message" && item.reply === true);
  const renderPart = ({ part, index }: { part: ConversationPart; index: number }) => <PartView key={index} part={part} resource={resource}
    live={live} workingTurn={workingTurn} reply={reply} step={{ id: `${item.id}:${index}`, active: live && workingTurn, choices }} />;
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
          {item.kind === "activity" ? <ActivityGroup item={item} resource={resource} workingTurn={workingTurn} choices={choices} /> :
            mine ? <MarkdownImageRenderContext.Provider value={null}>
              <UserParts parts={parts} resource={resource} renderPart={renderPart} />
            </MarkdownImageRenderContext.Provider> : parts.map((part, index) => renderPart({ part, index }))}
        </FileChipRootContext.Provider>
      </div>
      {mine && row.turn.input_kind === "steering" && <small className="next-chat-steered">{t("Steered the current turn")}</small>}
    </div>
  </article>;
});

function UserParts({ parts, resource, renderPart }: {
  parts: readonly ConversationPart[]; resource: Resource; renderPart: ({ part, index }: { part: ConversationPart; index: number }) => ReactNode;
}) {
  const t = useT();
  const images = new Map<string, GalleryImage>();
  const prose = parts.map((part, index) => {
    if (part.kind === "image") {
      const image = chatImageReference({ resource, image: part, name: t("Attached image"), index });
      images.set(image.src, image);
      return null;
    }
    if (part.kind !== "text") return renderPart({ part, index });
    const prompt = chatPromptImages({ resource, text: part.text });
    for (const image of prompt.images) images.set(image.src, image);
    return prompt.text.trim() ? renderPart({ part: { ...part, text: prompt.text }, index }) : null;
  });
  return <>{prose}<ChatImageGallery images={images.values()} /></>;
}

function ActivityGroup({ item, resource, workingTurn, choices }: {
  item: ActivityRow; resource: Resource; workingTurn: boolean; choices: Step["choices"];
}) {
  const t = useT();
  const { failed, durationMs, terminal, edit } = activitySummary(item.steps);
  const heading = item.heading?.text;
  const images = useMemo(() => {
    const pictures = new Map<string, GalleryImage>();
    for (const { part } of item.steps) {
      if (part.kind !== "tool") continue;
      const previews = part.images?.length
        ? part.images.map((image, index) => chatImageReference({ resource, image, index, name: t("Conversation image") }))
        : toolImagePaths(part).flatMap((path) => chatImageSource({ resource, src: path }) ?? []);
      for (const image of previews) pictures.set(image.src, image);
    }
    return [...pictures.values()];
  }, [item.steps, resource, t]);

  return <>
    <Disclosure step={{ id: item.id, active: item.live, choices }}
      activity={{ heading: heading && plainText(heading).replace(/\s+/g, " ").trim(), terminal, edit }}
      label={item.steps.length === 1 ? t("1 step") : t("{count} steps", { count: item.steps.length })}
      state={failed ? t("Failed") : undefined} failed={failed} durationMs={durationMs}>
      {heading && <div className="next-chat-activity-update"><Markdown>{heading}</Markdown></div>}
      {item.steps.map((step) => {
        const active = step === item.current;
        return <PartView key={step.id} part={step.part} resource={resource} live={active}
          workingTurn={workingTurn} reply={false} step={{ id: step.id, active, choices }} />;
      })}
    </Disclosure>
    <ChatImageGallery images={images} />
  </>;
}

function activitySummary(steps: readonly ActivityRow["steps"][number][]) {
  let failed = false;
  let durationMs: number | undefined;
  let terminal = false;
  let edit = false;
  for (const { part } of steps) {
    if (part.kind === "tool") {
      failed ||= toolFailed(part);
      if (toolHasDiff(part)) edit = true;
      else terminal = true;
    }
    if (part.kind === "text" && part.failed) failed = true;
    if ((part.kind === "tool" || part.kind === "thinking") && part.duration_ms !== undefined
      && Number.isFinite(part.duration_ms) && part.duration_ms >= 0) {
      durationMs = (durationMs ?? 0) + part.duration_ms;
    }
  }
  return { failed, durationMs, terminal, edit };
}

function PartView({ part, resource, live, workingTurn, reply, step }: Part) {
  const t = useT();
  return match(part)
    .with({ kind: "text" }, ({ text, failed }) => reply && !failed ? <StreamingText text={text} live={live} /> :
      <div className="next-chat-update" data-failed={failed}><Markdown>{text}</Markdown></div>)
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
  const failed = toolFailed(tool);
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
  return <Disclosure step={{ ...step, active: step.active && toolRunning(tool) }}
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
  </Disclosure>;
}

function Disclosure({ step, icon, label, summary, state, failed, durationMs, children, activity }: {
  step: Step; icon?: ReactNode; label: string; summary?: string; state?: string; failed?: boolean; durationMs?: number | null; children: ReactNode;
  activity?: { heading?: string; terminal: boolean; edit: boolean };
}) {
  const t = useT();
  const bodyId = useId();
  const [choice, setChoice] = useState(() => step.choices.get(step.id));
  const open = choice ?? step.active;
  const openContent = useRef<ReactNode>(null);
  const button = useRef<HTMLButtonElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const [retained, setRetained] = useState(open);
  useLayoutEffect(() => {
    if (open) {
      // A result can be taller than its running preview. Close from the last visible content.
      openContent.current = children;
      if (activity) setRetained(true);
    } else if (activity) {
      if (body.current?.contains(document.activeElement)) button.current?.focus({ preventScroll: true });
      if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
        openContent.current = null;
        setRetained(false);
      }
    }
  }, [activity, children, open]);
  const retainedContent = !activity || retained ? openContent.current : null;
  const content = open ? children : retainedContent;
  const duration = typeof durationMs === "number" ? formatWorkDurationMs(durationMs) : null;
  return <div className={activity ? "next-chat-tool next-chat-activity" : "next-chat-tool"} data-open={open}>
    <button className={activity ? "next-chat-tool-summary next-chat-activity-summary" : "next-chat-tool-summary"}
      type="button" ref={button} aria-expanded={open} aria-controls={bodyId} onClick={() => {
      step.choices.set(step.id, !open);
      setChoice(!open);
    }}>
      {activity ? <ActivitySummary {...activity} label={label} duration={duration} state={state} failed={failed} open={open} live={step.active} /> : <>
        {icon && <span className="next-chat-tool-icon" aria-hidden="true">{icon}</span>}
        <strong>{label}</strong>
        {summary && <span className="next-chat-tool-label">{summary}</span>}
        {state && <small className={failed ? "next-chat-step-status next-chat-error" : "next-chat-step-status"}>{state}</small>}
        {durationMs !== undefined && <small className="next-chat-step-duration" title={duration === null ? t("Duration unavailable") : undefined}>{duration ?? "—"}</small>}
      </>}
      <ChevronRight className="next-chat-tool-chevron" aria-hidden="true" />
    </button>
    <div className="next-chat-tool-content" id={bodyId} ref={body} inert={!open}
      onTransitionEnd={activity ? (event) => {
        if (event.target === event.currentTarget && event.propertyName === "grid-template-rows" && !open) {
          openContent.current = null;
          setRetained(false);
        }
      } : undefined}>
      <div className="next-chat-tool-clip">{content !== null && <div className="next-chat-tool-body">{content}</div>}</div>
    </div>
  </div>;
}

type ActivityDetails = { label?: string; duration: string | null; state?: string; failed?: boolean; terminal: boolean; edit: boolean };
type ActivityHeadingLayout = { offset: number | null; overflow: boolean };

function ActivitySummary({ heading, label, open, live, ...details }: ActivityDetails & {
  heading?: string; label: string; open: boolean; live: boolean;
}) {
  const t = useT();
  const preview = useRef<HTMLSpanElement>(null);
  const text = useRef<HTMLElement>(null);
  const metadata = useRef<HTMLSpanElement>(null);
  const reserved = useRef<HTMLSpanElement>(null);
  const wasLive = useRef(live);
  const [layout, setLayout] = useState<ActivityHeadingLayout>({ offset: null, overflow: false });
  const steps = heading ? label : undefined;

  useLayoutEffect(() => {
    wasLive.current ||= live;
    if (!preview.current || !text.current || !metadata.current) return;
    return observeActivityHeading({
      preview: preview.current, text: text.current, metadata: metadata.current,
      reserved: wasLive.current ? reserved.current : null, setLayout,
    });
  }, [heading, label, live]);

  return <span className="next-chat-activity-title">
    <span className="next-chat-activity-preview" ref={preview}>
      <strong className="next-chat-activity-heading" ref={text}>{heading || label}</strong>
      {layout.overflow && <span className="next-chat-activity-more">{!open && t("More")}</span>}
    </span>
    <span className="next-chat-activity-meta" ref={metadata} data-inline={layout.offset !== null}
      style={{ insetInlineStart: layout.offset ?? undefined }}>
      <ActivityMetadata {...details} label={steps} />
    </span>
    <span className="next-chat-activity-meta next-chat-activity-meta-reserved" ref={reserved} aria-hidden="true">
      <ActivityMetadata label={steps} duration={formatWorkDurationMs(ACTIVITY_DURATION_WIDTH_SAMPLE_MS)}
        state={t("Failed")} failed terminal edit />
    </span>
  </span>;
}

function observeActivityHeading({ preview, text, metadata, reserved, setLayout }: {
  preview: HTMLElement; text: HTMLElement; metadata: HTMLElement; reserved: HTMLElement | null;
  setLayout: (update: (previous: ActivityHeadingLayout) => ActivityHeadingLayout) => void;
}): () => void {
  const range = document.createRange();
  const measure = () => {
    const bounds = text.getBoundingClientRect();
    const overflow = bounds.height > preview.getBoundingClientRect().height + 1;
    range.selectNodeContents(text);
    const lines = Array.from(range.getClientRects());
    const last = lines.at(-1);
    const end = last ? Math.max(...lines.filter((line) => line.bottom > last.top && line.top < last.bottom)
      .map((line) => line.right)) - bounds.left : 0;
    const width = Math.max(metadata.scrollWidth, reserved?.scrollWidth ?? 0);
    // Leave room for completion metadata without taking columns away from the text.
    const offset = !overflow && end + width <= bounds.width ? end : null;
    setLayout((previous) => previous.offset === offset && previous.overflow === overflow ? previous : { offset, overflow });
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(text);
  observer.observe(metadata);
  if (reserved) observer.observe(reserved);
  return () => observer.disconnect();
}

function ActivityMetadata({ label, duration, state, failed, terminal, edit }: ActivityDetails) {
  return <>
    {label && <small className="next-chat-step-status">· {label}</small>}
    {duration && <small className="next-chat-step-duration">· {duration}</small>}
    {(terminal || edit) && <span className="next-chat-activity-icons" aria-hidden="true">
      {terminal && <Terminal />}{edit && <FileCode />}
    </span>}
    {state && <small className={failed ? "next-chat-step-status next-chat-error" : "next-chat-step-status"}>· {state}</small>}
  </>;
}

function toolHasDiff(tool: Extract<ConversationPart, { kind: "tool" }>): boolean {
  return isDiff(tool.input) || isDiff(tool.output);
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
