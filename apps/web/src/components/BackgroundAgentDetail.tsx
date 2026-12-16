import { useCallback, useEffect, useId, useRef, useState } from "react";
import { CircleDot, RefreshCw, X } from "lucide-react";

import { ApiError, routeMissing } from "@ovis/sdk/host";
import { useT } from "../lib/i18n.ts";
import { useMachineApi } from "../lib/machineContext.tsx";
import type { OmoTask, PaneBackgroundAgentDetail } from "../../../../packages/protocol/protocol.ts";
import { toolSummary } from "../../../../packages/protocol/tool-summary.ts";
import { parseJsonObject } from "../lib/toolMeta.ts";
import { formatElapsed, spanMs } from "../lib/omoTasks.ts";
import { BackgroundTaskOutput } from "./BackgroundTaskOutput.tsx";
import { Markdown } from "./Markdown.tsx";
import { Button } from "./ui/Button.tsx";
import { UiDialog, UiDialogBody, UiDialogHeader, UiDialogTitle } from "./ui/Dialog.tsx";

type Failure = "update" | "unsupported" | "missing" | "changed" | "offline" | "unavailable" | "error";

const failureOf = (error: unknown): Failure => {
  if (routeMissing(error)) return "update";
  if (!(error instanceof ApiError)) return "error";
  if (error.status === 501) return "unsupported";
  if (error.status === 404) return "missing";
  if (error.status === 409) return "changed";
  if (error.code === "machine_offline") return "offline";
  if (error.status === 503) return "unavailable";
  return "error";
};


export function BackgroundAgentDetail({ paneId, task, onClose, clockOffset = 0 }: { paneId: string; task: OmoTask; onClose: () => void; clockOffset?: number }) {
  const t = useT();
  const id = useId();
  const { fetchPaneBackgroundAgent } = useMachineApi();
  const supported = task.detail_kind === "claude-subagent" || task.detail_kind === "opencode-subagent";
  const output = task.detail_kind === "output";
  const [detail, setDetail] = useState<PaneBackgroundAgentDetail | null>(null);
  const [loading, setLoading] = useState(supported);
  const [failure, setFailure] = useState<Failure | null>(supported || output ? null : task.detail_kind === undefined ? "update" : "unsupported");
  const running = task.status === "running";
  // a running task's time ticks with the PC's clock
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  // each read is one generation: an answer to an earlier read, or to a read of a sheet since closed, is dropped
  const generation = useRef(0);
  // the agent's session the sheet shows, as its first answer named it: an answer of another session is
  // the pane's next session, whose agent of the same id is another agent, and is never shown here
  const session = useRef<string | null>(null);
  const load = useCallback((): void => {
    const mine = ++generation.current;
    setLoading(true);
    fetchPaneBackgroundAgent(paneId, task.id).then(
      (next) => {
        if (mine !== generation.current) return;
        if (session.current !== null && next.session_id !== session.current) { setDetail(null); setFailure("changed"); setLoading(false); return; }
        session.current = next.session_id;
        setDetail(next); setFailure(null); setLoading(false);
      },
      (reason: unknown) => {
        if (mine !== generation.current) return;
        const failed = failureOf(reason);
        if (failed !== "offline" && failed !== "unavailable" && failed !== "error") setDetail(null);
        setFailure(failed); setLoading(false);
      },
    );
  }, [fetchPaneBackgroundAgent, paneId, task.id]);
  useEffect(() => {
    if (supported) load();
    return () => { generation.current += 1; };
  }, [supported, load]);

  const notes: Record<Failure, [string, string]> = {
    update: [t("This PC's bridge does not offer this yet"), t("Update this PC's bridge to see what a running agent is doing.")],
    unsupported: [t("This PC can't show details for this task"), t("Only Claude Code, Codex and OpenCode background tasks can be opened here.")],
    missing: [t("The agent is no longer in this pane's session"), t("It may have ended. Close this and look at the task list again.")],
    changed: [t("The pane moved to another session"), t("Close this and open the task again from the list.")],
    offline: [t("This PC is disconnected"), t("Refresh once the PC is connected again.")],
    unavailable: [t("The agent's files can't be read right now"), t("Try Refresh in a moment.")],
    error: [t("Couldn't read the agent's details"), t("Try Refresh. If it keeps failing, restart Ovis on the PC.")],
  };
  const note = (lines: string[], isFailure = false, role?: "status") => (
    <p
      className={
        isFailure
          ? "bg-agent-note is-failure flex flex-col gap-1 m-0 px-3 py-2 border border-status-blocked rounded-md bg-danger-tint text-danger-text text-md leading-[var(--lh-base)] [@media(max-width:640px)]:text-chat"
          : "bg-agent-note flex flex-col gap-1 m-0 text-text-dim text-md leading-[var(--lh-base)] [@media(max-width:640px)]:text-chat"
      }
      role={role}
    >
      {lines.map((line) => <span key={line} className="bg-agent-note-line">{line}</span>)}
    </p>
  );
  const elapsed = spanMs(task.started_at, task.ended_at, running, now + clockOffset);
  const statusWords = { running: t("running"), completed: t("done"), failed: t("failed"), cancelled: t("stopped"), lost: t("lost"), ended: t("ended") };
  const meta = [
    statusWords[task.status], task.exit_code != null ? t("exit {n}", { n: task.exit_code }) : null,
    detail?.agent ?? task.category, task.model, elapsed === null ? null : formatElapsed(elapsed),
  ].filter(Boolean).join(" · ");
  const empty = detail !== null && detail.prompt === null && detail.events.length === 0;
  return (
    <UiDialog
      open
      onClose={onClose}
      render={<section />}
      aria-labelledby={`${id}-title`}
      aria-busy={loading}
      tabIndex={-1}
      className="bg-agent-detail [@media(min-width:641px)]:w-[min(100%,640px)] [@media(min-width:641px)]:h-[min(100%,720px)] [@media(max-width:640px)]:w-full [@media(max-width:640px)]:h-[92%] focus:outline-none"
    >
      <UiDialogHeader className="bg-agent-detail-header [&.bg-agent-detail-header]:items-start [@media(pointer:coarse)]:[&_.icon-button]:w-[var(--touch-target)] [@media(pointer:coarse)]:[&_.icon-button]:h-[var(--touch-target)] [@media(pointer:coarse)]:[&_.icon-button]:my-[calc((var(--control-h)-var(--touch-target))/2)]">
        <CircleDot className="bg-agent-detail-icon w-4 h-4 flex-none mt-[3px] text-status-working" aria-hidden="true" />
        <div className="bg-agent-detail-heading flex flex-auto flex-col gap-1 min-w-0 [@media(pointer:coarse)]:select-text [@media(pointer:coarse)]:[-webkit-touch-callout:default]">
          <UiDialogTitle className="bg-agent-detail-title [overflow-wrap:anywhere] [@media(max-width:640px)]:[&.bg-agent-detail-title]:text-xl" id={`${id}-title`}>{detail?.title ?? task.title}</UiDialogTitle>
          {meta.length > 0 && <p className="bg-agent-detail-meta m-0 text-text-dim text-md [overflow-wrap:anywhere] [@media(max-width:640px)]:text-chat">{meta}</p>}
          {task.command && task.command !== task.title && <code className="bg-task-command">{task.command}</code>}
        </div>
        {supported && <Button variant="icon" aria-label={t("Refresh")} title={t("Refresh")} disabled={loading} onClick={load}><RefreshCw aria-hidden="true" /></Button>}
        <Button variant="icon" aria-label={t("Close details")} title={t("Close details")} onClick={onClose}><X aria-hidden="true" /></Button>
      </UiDialogHeader>
      <UiDialogBody className="bg-agent-detail-body flex flex-col gap-3 focus-visible:outline-offset-[calc(-1*var(--ring-offset))]" role="region" aria-labelledby={`${id}-title`} tabIndex={0}>
        {output && <BackgroundTaskOutput paneId={paneId} taskId={task.id} running={running} />}
        {loading && detail === null && note([t("Loading…")])}
        {failure !== null && note(notes[failure], true, "status")}
        {failure !== null && detail !== null && note([t("Couldn't refresh: this is what it last read")])}
        {empty && note([t("Nothing recorded yet"), t("The agent may still be starting. Try Refresh in a moment.")])}
        {detail?.truncated === true && note([t("The agent wrote more than this view reads."), t("The middle part is left out.")])}
        {detail?.incomplete === true && note([t("Some records couldn't be read and are left out")])}
        {detail?.prompt && <div className="self-end max-w-[88%] rounded-lg bg-accent-tint px-3 py-2 [overflow-wrap:anywhere]"><Markdown>{detail.prompt}</Markdown></div>}
        {detail !== null && detail.events.length > 0 && <div className="flex flex-col gap-2 text-chat [overflow-wrap:anywhere]" role="group" aria-label={t("Work so far")}>
          {detail.events.map((event, index) => {
            if (event.kind === "text") return <Markdown key={index}>{event.text}</Markdown>;
            const space = event.text.indexOf(" ");
            if (space === -1) return <code key={index}>{event.text}</code>;
            const name = event.text.slice(0, space);
            const args = event.text.slice(space + 1);
            if (!args || args === "{}") return <code key={index}>{name}</code>;
            const fields = parseJsonObject(args);
            return <details key={index} className="text-md">
              <summary className="cursor-pointer text-text-dim">{name} {fields ? toolSummary(name, fields) : args}</summary>
              <pre className="overflow-auto whitespace-pre-wrap">{fields ? JSON.stringify(fields, null, 2) : args}</pre>
            </details>;
          })}
          {running && <p className="m-0 text-status-working text-md">{t("Working…")}</p>}
        </div>}
      </UiDialogBody>
    </UiDialog>
  );
}
