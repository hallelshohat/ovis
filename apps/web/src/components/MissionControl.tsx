import { match } from "ts-pattern";
import { ArrowLeft, ArrowUpRight, ChevronLeft, ChevronRight, CircleAlert, Clock3, GitMerge, GitPullRequest, Layers, MessageCircle, Radio, Timer, UserRound } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { machinePath } from "../../../../packages/protocol/machines.ts";
import { missionSnapshotSchema, missionUnavailableSchema, type MissionControlSnapshot, type MissionControlTask, type MissionLane } from "../../../../packages/protocol/mission-control.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { agentDisplayLabel } from "../lib/compose.ts";
import { ExternalLink } from "../../../../next/bridge/lib/externalLink.ts";
import { keepEventStream } from "../lib/eventStream.ts";
import { useLocale, useT, type Translate } from "../lib/i18n.ts";
import { elapsedMissionTime, missionControlModel, MISSION_LANES, type MissionControlModel, type MissionRow } from "../lib/missionControl.ts";
import { usePhoneSheetBack } from "../lib/sheetHistory.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";
import { useFocusTrap } from "../lib/useFocusTrap.ts";
import { AgentMark } from "./AgentMark.tsx";
import { BoardNoteView, boardApprovalItem, useBoard, type BoardQuestion } from "./BoardTasks.tsx";
import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { MissionCoordinator, type CoordinatorTerminalSettings } from "./MissionCoordinator.tsx";
import "./MissionControl.css";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DEFAULT_VISIBLE = 2;
const ATTENTION_PREVIEW = 2;
const TIMELINE_PREVIEW = 3;
const MOVE_MS = 330;
const REVERSE_LANES = [...MISSION_LANES].reverse();

interface Props {
  machineId: string;
  roster: SessionSnapshot | null;
  watching: boolean;
  terminal: CoordinatorTerminalSettings;
  onClose(): void;
  onOpenChat(paneId: string): void;
}

export default function MissionControl({ machineId, roster, watching, terminal, onClose, onOpenChat }: Props) {
  const t = useT();
  const id = useId();
  const [snapshot, setSnapshot] = useState<MissionControlSnapshot | null>(null);
  const [connection, setConnection] = useState<"loading" | "live" | "offline" | "oversize">("loading");
  const [repo, setRepo] = useState("");
  const [now, setNow] = useState(Date.now);
  const [question, setQuestion] = useState<BoardQuestion | null>(null);
  const [expanded, setExpanded] = useState(false);
  const close = useRef<HTMLButtonElement>(null);
  const coordinatorButton = useRef<HTMLButtonElement>(null);
  const [coordinator, setCoordinator] = useState(false);
  const narrow = useMediaQuery("(max-width: 800px)");
  const closeCoordinator = () => {
    setCoordinator(false);
    requestAnimationFrame(() => coordinatorButton.current?.focus({ preventScroll: true }));
  };
  const surface = useFocusTrap<HTMLDivElement>(question === null, { initialFocus: close, paused: coordinator && narrow });
  usePhoneSheetBack(() => { if (question) return false; onClose(); });

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => keepEventStream(machinePath(machineId, "board/mission-control"), {
    opened: () => {},
    lost: () => setConnection("offline"),
    closed: () => setConnection("offline"),
    message(event) {
      try {
        const payload: unknown = JSON.parse(event.data);
        if (missionUnavailableSchema.safeParse(payload).success) { setConnection("oversize"); return; }
        const parsed = missionSnapshotSchema.safeParse(payload);
        if (!parsed.success) { setConnection("offline"); return; }
        setSnapshot(parsed.data);
        setNow(Date.now());
        setConnection("live");
      } catch { setConnection("offline"); }
    },
  }), [machineId]);

  const model = useMemo(() => snapshot ? missionControlModel({ snapshot, roster, now, repo }) : null, [snapshot, roster, now, repo]);
  const board = useBoard();
  const openTask = (row: MissionRow) => { if (row.pane) onOpenChat(row.pane.pane_id); };
  const approval = (task: MissionControlTask) => watching || connection !== "live" || (task.need === "merge" && (!task.pr || !task.reviewedHead)) ? null
    : boardApprovalItem({ task, board, ask: setQuestion, t });
  const liveLabel = {
    live: t("Live"), loading: t("Connecting…"), offline: t("Board disconnected"),
    oversize: t("Board is too large to update"),
  }[connection];
  const emptyText = {
    loading: t("Loading…"), offline: t("Mission Control is unavailable on this PC."), oversize: liveLabel, live: "",
  }[connection];
  return createPortal(
    <div className="mission-control-wrap">
      <div className="mission-shell" data-coordinator={coordinator} ref={surface} role="dialog" aria-modal="true" aria-labelledby={id} tabIndex={-1}
        onKeyDown={event => {
          if (event.key === "Escape" && !question) { event.preventDefault(); event.stopPropagation(); if (coordinator) closeCoordinator(); else onClose(); }
        }}>
        <div className="mission-control" inert={coordinator && narrow}>
          <div className="mission-inner">
            <header className="mission-header">
              <button className="icon-button mission-back" type="button" ref={close} aria-label={t("Close Mission Control")} onClick={onClose}><ArrowLeft aria-hidden="true" /></button>
              <h1 id={id}>{t("Mission Control")}</h1>
              <span role="status" className="mission-live" data-live={connection === "live"}><Radio aria-hidden="true" />{liveLabel}</span>
              <button ref={coordinatorButton} type="button" className="btn mission-coordinator-button" aria-expanded={coordinator}
                onClick={() => { if (coordinator) closeCoordinator(); else setCoordinator(true); }}><MessageCircle aria-hidden="true" />{t("Coordinator")}</button>
              {model && <select className="input mission-repo" value={repo} aria-label={t("Filter by repo")} onChange={event => setRepo(event.target.value)}>
                <option value="">{t("All repos")}</option>
                {model.repos.map(key => <option key={key} value={key}>{key}</option>)}
              </select>}
            </header>

            {model && connection !== "live" && <p className="mission-stale">{t("Showing the last board update")}</p>}
            {!model && <p className="mission-empty" role="status">{emptyText}</p>}
            {model && <>
              <MissionMetrics model={model} />
              <BoardNoteView board={board} />
              <section aria-label={t("Needs you")} className="mission-section mission-attention">
                <div className="mission-section-header"><h2>{t("Needs you")}</h2>{model.waiting.length > 0 && <span>{model.waiting.length}</span>}</div>
                {model.waiting.length === 0 && <p className="mission-empty">{t("Nothing needs your attention.")}</p>}
                <div className="mission-wait-list">
                  {(expanded ? model.waiting : model.waiting.slice(0, ATTENTION_PREVIEW)).map((row, index) => {
                    const action = approval(row.task);
                    const Icon = action?.icon;
                    const pending = board.pending(row.task.id);
                    const need = needText({ need: row.task.need, t });
                    return <article className="mission-wait" data-oldest={index === 0} key={row.task.id}>
                      <span className="mission-wait-age"><Clock3 aria-hidden="true" />{duration({ since: row.task.entered, now, t })}</span>
                      <span className="mission-wait-title"><span className="mission-key">{row.task.key}</span><strong>{row.task.title}</strong></span>
                      <span className="mission-reason" title={row.reason || need}>
                        <strong>{need}</strong>{row.reason && <span> · {row.reason}</span>}
                      </span>
                      {pending ? <span role="status">{pending.word}</span> : action && Icon
                        ? <button type="button" className="btn mission-primary" onClick={action.run}><Icon aria-hidden="true" />{action.label}</button>
                        : row.pane ? <button type="button" className="btn mission-primary" onClick={() => openTask(row)}><MessageCircle aria-hidden="true" />{t("Open chat")}</button>
                        : row.task.pr ? <ExternalLink kind="link" className="btn mission-primary" href={row.task.pr}>{t("Open PR")}<ArrowUpRight aria-hidden="true" /></ExternalLink>
                        : <span className="mission-no-chat">{t("No open chat")}</span>}
                    </article>;
                  })}
                </div>
                {model.waiting.length > ATTENTION_PREVIEW && <button type="button" className="btn btn-ghost mission-more" onClick={() => setExpanded(!expanded)}>{expanded ? t("Show fewer") : t("Show all {count}", { count: model.waiting.length })}</button>}
              </section>
              <MissionFlow key={repo} model={model} now={now} onOpenChat={openTask} />
              <MissionTimeline model={model} now={now} onOpenChat={openTask} />
            </>}
          </div>
        </div>
        {coordinator && <MissionCoordinator machineId={machineId} roster={roster} watching={watching}
          narrow={narrow} terminal={terminal} onClose={closeCoordinator} />}
      </div>
      {question && <ConfirmDialog title={question.title} body={question.body} confirmLabel={question.action}
        onConfirm={async () => { await question.run(); setQuestion(null); }} onClose={() => setQuestion(null)} />}
    </div>, document.body);
}

function MissionMetrics({ model }: { model: MissionControlModel }) {
  const t = useT();
  const locale = useLocale();
  const { working, merged, waiting, tokens, partial, slotsUsed, slotsTotal } = model.metrics;
  const shortNumber = new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 });
  return <dl className="mission-metrics">
    <div><Layers aria-hidden="true" /><dd>{working}</dd><dt>{t("Agents working")} <small>{slotsTotal === null ? t("{used} slots in use", { used: slotsUsed }) : t("{used}/{total} slots", { used: slotsUsed, total: slotsTotal })}</small></dt></div>
    <div><GitMerge aria-hidden="true" /><dd>{merged}</dd><dt>{t("Merged today")}</dt></div>
    <div><UserRound aria-hidden="true" /><dd>{waiting}</dd><dt>{t("Waiting on you")}</dt></div>
    <div title={partial ? t("Token history is partial for today.") : undefined}><Timer aria-hidden="true" /><dd>{partial && tokens > 0 ? "≥" : ""}{partial && tokens === 0 ? "—" : shortNumber.format(tokens)}</dd><dt>{t("Tokens today")}{partial && <small>{t("Partial")}</small>}</dt></div>
  </dl>;
}


type CardPosition = { x: number; y: number; lane: string | undefined };

function MissionFlow({ model, now, onOpenChat }: { model: MissionControlModel; now: number; onOpenChat(row: MissionRow): void }) {
  const t = useT();
  const [expanded, setExpanded] = useState<ReadonlySet<MissionLane>>(new Set());
  const root = useRef<HTMLDivElement>(null);
  const initialLane = model.lanes.building.length ? "building" : MISSION_LANES.find(lane => model.lanes[lane].length > 0) ?? "todo";
  const [activeLane, setActiveLane] = useState<MissionLane>(initialLane);
  const visited = useRef(false);
  const navTarget = useRef<MissionLane | null>(null);
  const flowId = useId();
  const focused = useRef<string | null>(null);
  const prior = useRef(new Map<string, CardPosition>());
  const active = useRef(new Map<string, { animation: Animation; x: number; y: number }>());
  const layout = MISSION_LANES.map(lane => model.lanes[lane].slice(0, expanded.has(lane) ? undefined : DEFAULT_VISIBLE).map(row => row.task.id).join(",")).join("|");

  useLayoutEffect(() => {
    const grid = root.current;
    if (!grid) return;
    if (!visited.current) {
      visited.current = true;
      if (window.matchMedia("(max-width: 1050px)").matches) scrollToLane({ grid, lane: initialLane, smooth: false });
    }
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const bounds = grid.getBoundingClientRect();
    const current = new Map<string, CardPosition>();
    const motions: Array<{ key: string; node: HTMLElement; x: number; y: number }> = [];
    for (const node of grid.querySelectorAll<HTMLElement>("[data-task-card]")) {
      const key = node.dataset.taskCard;
      if (!key) continue;
      const rect = node.getBoundingClientRect();
      const before = prior.current.get(key);
      const motion = active.current.get(key);
      const remaining = motion ? 1 - (motion.animation.effect?.getComputedTiming().progress ?? 1) : 0;
      const sameLane = before?.lane === node.dataset.lane;
      const offsetX = (motion?.x ?? 0) * remaining;
      const offsetY = (motion?.y ?? 0) * remaining;
      const place = {
        x: rect.x - bounds.x + grid.scrollLeft - (sameLane ? offsetX : 0),
        y: rect.y - bounds.y + grid.scrollTop - (sameLane ? offsetY : 0),
        lane: node.dataset.lane,
      };
      current.set(key, place);
      if (before && !sameLane && !reduce) motions.push({
        key, node, x: before.x + offsetX - place.x, y: before.y + offsetY - place.y,
      });
    }
    prior.current = current;
    for (const { key, node, x, y } of motions) {
      active.current.get(key)?.animation.cancel();
      const animation = node.animate([{ transform: `translate3d(${x}px,${y}px,0)`, zIndex: 2 }, { transform: "translate3d(0,0,0)", zIndex: 2 }],
        { duration: MOVE_MS, easing: "cubic-bezier(.2,.75,.22,1)" });
      active.current.set(key, { animation, x, y });
      const clear = () => { if (active.current.get(key)?.animation === animation) active.current.delete(key); };
      animation.onfinish = clear;
      animation.oncancel = clear;
    }
    if (focused.current && document.activeElement === document.body) {
      const card = Array.from(grid.querySelectorAll<HTMLButtonElement>("[data-mission-card-button]")).find(button => button.dataset.missionCardButton === focused.current);
      card?.focus({ preventScroll: true });
    }
  }, [layout, initialLane]);

  function jump(lane: MissionLane | undefined) {
    const grid = root.current;
    if (!lane || !grid) return;
    setActiveLane(lane);
    navTarget.current = lane;
    scrollToLane({ grid, lane, smooth: !window.matchMedia("(prefers-reduced-motion: reduce)").matches });
  }

  return <section className="mission-section" aria-label={t("Live flow")}>
    <div className="mission-section-header"><h2>{t("Live flow")}</h2>
      <div className="mission-lane-nav">
        <button type="button" className="icon-button" aria-label={t("Previous stage")} disabled={activeLane === "todo"}
          onClick={() => jump(MISSION_LANES[MISSION_LANES.indexOf(activeLane) - 1])}><ChevronLeft aria-hidden="true" /></button>
        <select className="input" aria-label={t("Jump to stage")} aria-controls={flowId} value={activeLane} onChange={event => jump(MISSION_LANES.find(lane => lane === event.target.value))}>
          {MISSION_LANES.map(lane => <option key={lane} value={lane}>{laneText({ lane, t })} · {model.lanes[lane].length}</option>)}
        </select>
        <button type="button" className="icon-button" aria-label={t("Next stage")} disabled={activeLane === "done"}
          onClick={() => jump(MISSION_LANES[MISSION_LANES.indexOf(activeLane) + 1])}><ChevronRight aria-hidden="true" /></button>
      </div>
    </div>
    <div className="mission-flow" id={flowId} ref={root}
      onPointerDown={() => { navTarget.current = null; }}
      onWheel={() => { navTarget.current = null; }}
      onKeyDown={event => { navTarget.current = null; moveCardFocus(event); }}
      onScroll={event => {
        const grid = event.currentTarget;
        if (navTarget.current) return;
        const edge = grid.scrollWidth > grid.clientWidth && grid.scrollLeft + grid.clientWidth >= grid.scrollWidth - 2;
        const next = edge ? "done" : REVERSE_LANES.find(lane => (lanePosition({ grid, lane }) ?? Infinity) <= grid.scrollLeft + 8);
        if (next) setActiveLane(next);
      }}
      onFocus={event => { focused.current = event.target.dataset["missionCardButton"] ?? null; }}
      onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) focused.current = null; }}>
      {MISSION_LANES.map(lane => {
        const visible = model.lanes[lane];
        return <section className="mission-lane" data-lane={lane} key={lane} aria-label={laneText({ lane, t })}>
          <header><h3>{laneText({ lane, t })}</h3><span>{visible.length}</span></header>
          {visible.slice(0, expanded.has(lane) ? undefined : DEFAULT_VISIBLE).map(row => <MissionCard key={row.task.id} row={row} now={now} onOpenChat={onOpenChat} />)}
          {visible.length === 0 && <div className="mission-lane-empty" aria-hidden="true">—</div>}
          {visible.length > DEFAULT_VISIBLE && <button type="button" className="btn btn-ghost mission-more" onClick={() => {
            const next = new Set(expanded);
            if (next.has(lane)) next.delete(lane); else next.add(lane);
            setExpanded(next);
          }}>{expanded.has(lane) ? t("Show fewer") : t("Show all {count}", { count: visible.length })}</button>}
        </section>;
      })}
    </div>
  </section>;
}

function lanePosition({ grid, lane }: { grid: HTMLElement; lane: MissionLane }) {
  const first = grid.firstElementChild;
  const target = grid.querySelector<HTMLElement>(`.mission-lane[data-lane="${lane}"]`);
  return first instanceof HTMLElement && target ? target.offsetLeft - first.offsetLeft : undefined;
}

function scrollToLane({ grid, lane, smooth }: { grid: HTMLElement; lane: MissionLane; smooth: boolean }) {
  grid.scrollTo({ left: lanePosition({ grid, lane }) ?? 0, behavior: smooth ? "smooth" : "instant" });
}

function MissionCard({ row, now, onOpenChat }: { row: MissionRow; now: number; onOpenChat(row: MissionRow): void }) {
  const t = useT();
  const { task, pane, progress, eta, working, stuck, retrying } = row;
  const warning = task.reviewFailed || stuck || retrying;
  const agent = pane?.agent ?? task.agent;
  const number = task.pr && /\/pull\/(\d+)/.exec(new URL(task.pr).pathname)?.[1];
  return <article className="mission-card" data-task-card={task.id} data-lane={task.lane} data-warning={warning}>
    {pane ? <button className="mission-card-open" data-mission-card-button={task.id} type="button" aria-label={t("Open chat for {task}", { task: task.title })} onClick={() => onOpenChat(row)} /> : null}
    <div className="mission-card-top"><span className="mission-key">{working && <span className="mission-pulse" title={t("Working")} aria-label={t("Working")} role="img" />}{task.key}</span>
      <span title={t("Time in stage")}>{duration({ since: task.entered, now, t })}</span></div>
    <h4 title={task.title}>{task.title}</h4>
    {task.stage === "stopped" && <span className="mission-card-stopped">{t("Stopped")}</span>}
    {agent && <div className="mission-agent"><AgentMark agent={agent} size={15} /><span title={task.model ?? agentDisplayLabel(agent)}>{task.model ?? agentDisplayLabel(agent)}</span></div>}
    {(progress !== null || eta !== null) && <div className="mission-card-progress">
      {progress !== null && <span className="mission-ring" style={{ "--mission-progress": `${progress}%` } as CSSProperties} role="img" aria-label={t("Progress {percent}%", { percent: progress })}>{progress}%</span>}
      {eta !== null && <span>{t("ETA {minutes}m", { minutes: eta })}</span>}
    </div>}
    {(number || task.rounds > 0 || task.check) && <div className="mission-card-meta">
      {number && task.pr && <ExternalLink kind="link" href={task.pr} data-mission-pr title={t("Open PR")}><GitPullRequest aria-hidden="true" />#{number}</ExternalLink>}
      {task.check && <span data-check={task.check}>{checkText({ check: task.check, t })}</span>}
      {task.rounds > 0 && <span>{t("Round {count}", { count: task.rounds })}</span>}
    </div>}
    {warning && <p className="mission-warning"><CircleAlert aria-hidden="true" />{[
      stuck && t("No activity for {time}", { time: duration({ since: Math.max(task.activity ?? 0, task.entered), now, t }) }),
      task.reviewFailed && t("Review failed"),
      retrying && t("{count} retries", { count: task.retries }),
    ].filter(Boolean).join(" · ")}</p>}
    {!pane && !task.pr && !warning && task.lane !== "todo" && task.lane !== "done" && <p className="mission-no-chat">{t("No open chat")}</p>}
  </article>;
}

function MissionTimeline({ model, now, onOpenChat }: { model: MissionControlModel; now: number; onOpenChat(row: MissionRow): void }) {
  const t = useT();
  const locale = useLocale();
  const [scrub, setScrub] = useState<number | null>(null);
  const [expanded, setExpanded] = useState(false);
  const range = timelineBounds({ model, now });
  const cursor = Math.max(range.start, Math.min(now, scrub ?? now));
  const format = new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" });
  const axis = Array.from({ length: 5 }, (_, i) => range.start + (range.end - range.start) * i / 4);
  const position = (at: number) => `${((at - range.start) / (range.end - range.start)) * 100}%`;
  return <section className="mission-section mission-timeline" aria-label={t("Today timeline")}>
    <div className="mission-section-header"><h2>{t("Today timeline")}</h2>
      {model.timeline.length > 0 && (scrub === null ? <span className="mission-timeline-time">{format.format(cursor)}</span>
        : <button type="button" className="btn btn-ghost" onClick={() => setScrub(null)}>{t("Return to now")}</button>)}
    </div>
    {model.timeline.length === 0 ? <p className="mission-empty">{t("No activity recorded today.")}</p> : <div className="mission-timeline-body">
      <div className="mission-timeline-ruler">
        <span>{t("Task")}</span>
        <div>{axis.map(at => <time key={at}>{format.format(at)}</time>)}</div>
      </div>
      {(expanded ? model.timeline : model.timeline.slice(0, TIMELINE_PREVIEW)).map(({ row, segments, merged }) => {
        const atCursor = segments.find(segment => segment.start <= cursor && cursor < segment.end);
        return <div className="mission-timeline-row" key={row.task.id}>
          <div className="mission-timeline-label">
            {row.pane ? <button type="button" className="mission-timeline-task" onClick={() => onOpenChat(row)} title={row.task.title}>
              <span className="mission-key">{row.task.key}</span><span>{row.task.title}</span></button>
              : <span className="mission-timeline-task" title={row.task.title}><span className="mission-key">{row.task.key}</span><span>{row.task.title}</span></span>}
            {scrub !== null && atCursor && <span className="mission-at-cursor" data-lane={atCursor.lane}>{segmentText({ segment: atCursor, t })}</span>}
          </div>
          <div className="mission-track" aria-label={atCursor && segmentText({ segment: atCursor, t })}>
            {segments.map(segment => {
              const label = segmentText({ segment, t });
              return <span className="mission-segment" key={segment.start} data-lane={segment.lane} data-wait={segment.wait} data-future={scrub !== null && segment.start > cursor}
                style={{ left: position(segment.start), width: position(range.start + segment.end - segment.start) }}
                title={`${label} · ${format.format(segment.start)}–${format.format(segment.end)}`} aria-label={label} />;
            })}
            {merged !== null && <span className="mission-merge-dot" title={t("Merged at {time}", { time: format.format(merged) })} style={{ left: position(merged) }} />}
            <span className="mission-cursor" aria-hidden="true" style={{ left: position(cursor) }} />
          </div>
        </div>;
      })}
      <div className="mission-scrub">
        <output>{format.format(cursor)}</output>
        <input type="range" aria-label={t("Scrub today’s timeline")} aria-valuetext={format.format(cursor)} min={range.start} max={now} style={{ width: position(now) }}
          value={cursor} step={MINUTE} onChange={event => setScrub(event.target.valueAsNumber)} />
      </div>
      {model.timeline.length > TIMELINE_PREVIEW && <button className="btn btn-ghost mission-more" type="button" onClick={() => setExpanded(!expanded)}>
        {expanded ? t("Show fewer") : t("Show all {count}", { count: model.timeline.length })}
      </button>}
      <div className="mission-legend">
        <span><i className="mission-legend-wait" aria-hidden="true" />{t("Waiting on you")}</span>
        <span><i className="mission-legend-merge" aria-hidden="true" />{t("Merged")}</span>
      </div>
    </div>}
  </section>;
}

function segmentText({ segment, t }: { segment: { wait: boolean; lane: MissionLane }; t: Translate }) {
  return segment.wait ? t("Waiting on you") : laneText({ lane: segment.lane, t });
}

function timelineBounds({ model, now }: { model: MissionControlModel; now: number }) {
  let first = now;
  for (const row of model.timeline) first = Math.min(first, row.segments[0]?.start ?? now, row.merged ?? now);
  const start = Math.max(model.midnight, Math.floor(first / HOUR) * HOUR);
  return { start, end: Math.max(start + 4 * HOUR, Math.ceil(now / HOUR) * HOUR) };
}

function moveCardFocus(event: KeyboardEvent<HTMLDivElement>) {
  const active = document.activeElement;
  if (!(active instanceof HTMLButtonElement) || !active.dataset.missionCardButton) return;
  const lane = active.closest<HTMLElement>(".mission-lane");
  if (!lane) return;
  const inLane = (element: Element) => Array.from(element.querySelectorAll<HTMLButtonElement>("[data-mission-card-button]"));
  const own = inLane(lane);
  const index = own.indexOf(active);
  let next: HTMLButtonElement | undefined;
  if (event.key === "ArrowUp") next = own[index - 1];
  if (event.key === "ArrowDown") next = own[index + 1];
  if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    let sibling = event.key === "ArrowLeft" ? lane.previousElementSibling : lane.nextElementSibling;
    while (sibling && !next) {
      const buttons = inLane(sibling);
      next = buttons[Math.min(index, buttons.length - 1)];
      sibling = event.key === "ArrowLeft" ? sibling.previousElementSibling : sibling.nextElementSibling;
    }
  }
  if (next) { event.preventDefault(); event.stopPropagation(); next.focus(); }
}

const laneText = ({ lane, t }: { lane: MissionLane; t: Translate }): string => ({
  todo: t("To do"), plan: t("Plan"), building: t("Building"), review: t("Review"), merging: t("Merging"), done: t("Done today"),
})[lane];

const needText = ({ need, t }: { need: MissionControlTask["need"]; t: Translate }): string => need === null ? "" : ({
  plan: t("Plan ready"), merge: t("Merge approval"), permission: t("Permission request"),
  auth: t("Sign-in required"), question: t("Question for you"), failed: t("Needs investigation"), pick: t("Pick an attempt"),
})[need];

function checkText({ check, t }: { check: string; t: Translate }): string {
  return match(check)
    .with("passing", () => t("Checks passed"))
    .with("waiting", () => t("Checks pending"))
    .with("failing", "failed", () => t("Checks failed"))
    .with("merged", () => t("Merged"))
    // Boards can send their own compact check label.
    .otherwise(() => check); // no-smell: Open board check label.
}

function duration({ since, now, t }: { since: number; now: number; t: Translate }) {
  if (since === 0) return "—";
  const { hours, minutes } = elapsedMissionTime({ since, now });
  if (hours >= 24) return t("{days}d {hours}h", { days: Math.floor(hours / 24), hours: hours % 24 });
  if (hours > 0) return t("{hours}h {minutes}m", { hours, minutes });
  return t("{minutes}m", { minutes });
}
