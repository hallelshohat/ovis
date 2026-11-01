import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { CircleCheck, CircleDot, CircleMinus, CircleX, ExternalLink as ExternalLinkIcon, GitBranch, GitMerge, MessageSquare, RefreshCw } from "lucide-react";

import { ConfirmDialog } from "./ConfirmDialog.tsx";
import { Skeleton } from "./Skeleton.tsx";
import { Button } from "./ui/Button.tsx";
import { cn } from "./ui/cn.ts";

import { LOCAL_MACHINE, paneStorageId } from "../../../../packages/protocol/machines.ts";
import type { PullRequestCheck, PullRequestCheckState, PullRequestThread, PullRequestView } from "../../../../packages/protocol/pull-request.ts";
import { blockIntoComposer } from "../lib/chatQuote.ts";
import { useLocale, useT } from "../lib/i18n.ts";
import { useMachineApi, useMachineId } from "../lib/machineContext.tsx";
import { skeletonRows } from "../lib/skeleton.ts";
import { checkDraft, mergeBlockedWord, mergeLabel, pullRequestErrorMessage, threadDraft } from "../lib/pullRequest.ts";
import { ExternalLink } from "../../../../next/bridge/lib/externalLink.ts";

export interface PullRequestPanelProps {
  data: PanePullRequests;
  machineId: string;
  paneId: string;
  directory: string;
  machineName?: string | undefined;
}

/** What the person is asked to send when checks fail: it goes into the message box, never out on its own. */
export function fixRequest(pr: PullRequest): string {
  const failed = pr.check_runs.filter((run) => run.state === "failing").map((run) => run.name);
  return `These checks failed on ${prLabel(pr)} (${pr.title}): ${failed.join(", ") || "the required checks"}. Please fix them and push the branch.`;
}

const CHECK_ORDER: Record<PrCheck["state"], number> = { failing: 0, pending: 1, passing: 2 };

/**
 * The checks that need the person first: failing, then running, then passed, each in GitHub's order.
 * Checks from two workflows can share a name, so each gets a key of its name and how many of that
 * name came before it: a key React can tell apart while the rows change places.
 */
export function orderChecks(runs: PrCheck[]): { run: PrCheck; key: string }[] {
  const seen = new Map<string, number>();
  return runs.map((run) => {
    const nth = seen.get(run.name) ?? 0;
    seen.set(run.name, nth + 1);
    return { run, key: `${run.name}\u0000${nth}` };
  }).sort((a, b) => CHECK_ORDER[a.run.state] - CHECK_ORDER[b.run.state]);
}

/** One line over the list: "48 passed · 1 running · 1 failed", leaving out the states no check is in. */
export function checksSummary(runs: PrCheck[], t: ReturnType<typeof useT>): string {
  const count = (state: PrCheck["state"]): number => runs.filter((run) => run.state === state).length;
  return [
    count("passing") > 0 ? t("{n} passed", { n: count("passing") }) : null,
    count("pending") > 0 ? t("{n} running", { n: count("pending") }) : null,
    count("failing") > 0 ? t("{n} failed", { n: count("failing") }) : null,
  ].filter((part) => part !== null).join(" · ");
}

/** Puts a request in the pane's message box, after anything the person already wrote there, and gives the box the focus. */
export function askToFix(machineId: string, paneId: string, pr: PullRequest): void {
  const key = `ovis:composer-draft:${paneStorageId(machineId, paneId)}`;
  const request = fixRequest(pr);
  composerDrafts.set(key, (previous) => previous.trim() === "" ? request : `${previous.trimEnd()}\n\n${request}`);
  document.querySelector<HTMLTextAreaElement>(".pane-slot.is-active .composer-text, .composer-text")?.focus({ preventScroll: true });
}

function ghSentence(status: GhStatus, t: ReturnType<typeof useT>): { title: string; detail: string } {
  switch (status) {
    case "missing": return { title: t("GitHub CLI not found"), detail: t("Install gh on this PC to see this chat's pull requests.") };
    case "unauthenticated": return { title: t("GitHub CLI is signed out"), detail: t("Run gh auth login on this PC.") };
    case "no_remote": return { title: t("No GitHub remote"), detail: t("This folder's repository is not on GitHub.") };
    default: return { title: t("GitHub did not answer"), detail: t("Pull requests show again on the next try.") };
  }
}

/** The chat's pull requests (DESIGN.md: Pull requests): the ones needing the person first, then the open rest, then the ones that ended. */
export function PullRequestPanel({ data, machineId, paneId, agentName }: PullRequestPanelProps) {
  const t = useT();
  const locale = useLocale();
  const machineId = useMachineId();
  const { fetchPullRequest, fetchPullRequestLog, mergePullRequest } = useMachineApi();
  const target = useMemo(() => ({ paneId, directory }), [paneId, directory]);
  const [load, setLoad] = useState<Load>(PENDING);
  const [sent, setSent] = useState<ReadonlyMap<string, Sent>>(() => new Map());
  const [confirming, setConfirming] = useState(false);
  const request = useRef(0);
  const checksId = useId();
  const threadsId = useId();

  const read = useCallback(() => {
    const id = ++request.current;
    setLoad(PENDING);
    setSent(new Map());
    fetchPullRequest(target).then(
      (view) => { if (id === request.current) setLoad({ status: "ready", view }); },
      (error: unknown) => { if (id === request.current) setLoad({ status: "failed", error }); },
    );
  }, [fetchPullRequest, target]);
  useEffect(() => { read(); return () => { request.current += 1; }; }, [read]);

  const paneKey = paneStorageId(machineId, paneId);
  const mark = (key: string, value: Sent): void => setSent((current) => new Map(current).set(key, value));
  const sendCheck = async (view: PullRequestView, check: PullRequestCheck, key: string): Promise<void> => {
    mark(key, "sending");
    let log = null;
    if (check.job_id !== null) log = await fetchPullRequestLog(target, check.job_id, new URL(view.url).host).catch(() => null);
    const added = blockIntoComposer(paneKey, checkDraft(view, check, log));
    mark(key, !added ? "too_long" : check.job_id !== null && log === null ? "added_without_log" : "added");
  };
  const sendThread = (view: PullRequestView, thread: PullRequestThread, key: string): void => {
    mark(key, blockIntoComposer(paneKey, threadDraft(view, thread)) ? "added" : "too_long");
  };

  const sentNote = (key: string) => {
    const state = sent.get(key);
    if (state === undefined || state === "sending") return null;
    const text = state === "too_long" ? t("Too long for the message box; shorten the draft first.")
      : state === "added_without_log" ? t("Added to the message box without its log, which could not be read.")
      : t("Added to the message box. Review it, then press Send.");
    return (
      <p
        className={cn(
          "pull-request-sent m-0 mb-1 ml-[calc(1rem+var(--space-2))] text-xs",
          state === "too_long" ? "text-status-blocked" : "text-text-dim",
        )}
        role="status"
        data-state={state}
      >
        {text}
      </p>
    );
  };
  const sendButton = (key: string, run: () => void) => (
    <Button className="pull-request-send flex-none [@media(pointer:coarse)]:min-h-[var(--touch-target)] [@media(pointer:coarse)]:h-[var(--touch-target)]" disabled={sent.get(key) === "sending"} onClick={run}>{t("Send to agent")}</Button>
  );
}

function LeadCard({ pr, agentName, onAskFix, onMerge }: { pr: PullRequest; agentName: string; onAskFix(): void; onMerge(): void }) {
  const t = useT();
  const tone = prTone(pr);
  const mergeable = canMerge(pr);
  return (
    <article className={`pr-card is-lead is-${tone}`}>
      <div className="pr-card-head"><PullRequestBadge pr={pr} size="full" /><GitHubLink pr={pr} /></div>
      <p className="pr-card-title">{pr.title}</p>
      <p className="pr-card-meta"><GitBranch aria-hidden="true" /><span className="pr-card-branch">{pr.head} → {pr.base}</span><span className="pr-plus">+{pr.additions}</span><span className="pr-minus">−{pr.deletions}</span></p>
      {pr.check_runs.length > 0 && <p className="pr-checks-summary">{checksSummary(pr.check_runs, t)}</p>}
      {/* its own scroller, so 50 checks never push the card's actions away; tabIndex lets the keyboard scroll it */}
      {pr.check_runs.length > 0 && <ul className="pr-checks" aria-label={t("Checks")} tabIndex={0}>
        {orderChecks(pr.check_runs).map(({ run, key }) => <li key={key} className={`pr-check is-${run.state}`}>
          {run.state === "passing" ? <Check aria-hidden="true" /> : run.state === "failing" ? <X aria-hidden="true" /> : <Circle aria-hidden="true" />}
          <span className="pr-check-name" title={run.name}>{run.name}</span>
          <span className="visually-hidden">{run.state === "passing" ? t("passed") : run.state === "failing" ? t("failed") : t("running")}</span>
        </li>)}
      </ul>}
      {pr.review === "approved" && <p className="pr-review is-approved"><Check aria-hidden="true" />{t("Approved")}</p>}
      {tone === "failing" && <button type="button" className="btn pr-card-action" onClick={onAskFix}>{t("Ask {agent} to fix", { agent: agentName })}</button>}
      {mergeable && <button type="button" className="btn btn-primary pr-card-action" onClick={onMerge}>{t("Squash and merge")}</button>}
    </article>
  );
}

  const badgeState = view === null ? null : view.draft && view.state === "open" ? "draft" : view.state;
  const noteClass = "pull-request-note m-0 p-2 text-text-dim text-md [@media(pointer:coarse)]:text-reading";

  return (
    <div className="pull-request flex flex-col border border-border rounded-md bg-surface-raised overflow-hidden" role="group" aria-label={t("Pull request")} aria-busy={load.status === "pending"}>
      <div className="pull-request-bar flex items-center justify-between gap-2 py-1 pr-1 pl-2 border-b border-border [&>.pull-request-heading]:min-w-0 [&>.pull-request-heading]:truncate [&>.pull-request-heading]:font-semibold [&>.pull-request-heading]:text-md">
        {view === null
          ? <span className="pull-request-heading" title={directory || undefined}><span dir="ltr">{fallbackHeading}</span></span>
          : <ExternalLink kind="link" className="pull-request-heading pull-request-title flex items-center gap-1 text-text no-underline [&_svg]:flex-none [&_svg]:w-[0.9em] [&_svg]:h-[0.9em] [&_svg]:text-text-dim" href={view.url} title={view.title}>
            <span className="pull-request-number flex-none text-text-dim">#{view.number}</span> <span className="truncate">{view.title}</span>
            <ExternalLinkIcon aria-hidden="true" />
          </ExternalLink>}
        <Button variant="icon" className="[@media(pointer:coarse)]:w-[var(--touch-target)] [@media(pointer:coarse)]:h-[var(--touch-target)]" aria-label={t("Refresh pull request")} title={t("Refresh pull request")} disabled={load.status === "pending"} onClick={read}>
          <RefreshCw aria-hidden="true" />
        </Button>
      </div>
      {load.status === "pending" && <div className="pull-request-loading flex flex-col gap-2 p-2" role="status">
        <span className="visually-hidden">{t("Loading…")}</span>
        {skeletonRows(4).map((width, index) => <Skeleton key={index} width={width} />)}
      </div>}
      {load.status === "failed" && <p className="pull-request-note pull-request-error m-0 p-2 text-status-blocked text-md [@media(pointer:coarse)]:text-reading" role="alert">{pullRequestErrorMessage(t, load.error, pcName ?? undefined)}</p>}
      {view !== null && <>
        <p className="pull-request-branches m-0 flex items-center gap-2 py-1 px-2 border-b border-border text-text-dim text-xs">
          <span
            className={cn(
              "pull-request-state flex-none px-2 rounded-pill font-semibold",
              badgeState === "draft" || badgeState === "closed"
                ? "bg-transparent text-text-dim border border-border"
                : badgeState === "merged"
                  ? "bg-status-working-tint text-status-working"
                  : "bg-status-done-tint text-status-done",
            )}
            data-state={badgeState ?? undefined}
          >
            {stateWord}
          </span>
          <span className="pull-request-refs inline-flex items-center gap-1 min-w-0 truncate font-mono [&_svg]:flex-none [&_svg]:w-[1em] [&_svg]:h-[1em]" dir="ltr"><GitBranch aria-hidden="true" />{view.head_ref} → {view.base_ref}</span>
        </p>
        <section className="pull-request-section border-b border-border" aria-labelledby={checksId}>
          <h3 className="pull-request-section-title m-0 flex items-baseline justify-between gap-2 pt-2 px-2 pb-1 text-sm font-semibold" id={checksId}>{t("Checks")}
            {view.checks.length > 0 && <span className="pull-request-count text-text-dim font-normal text-xs">{t("{failing} failing, {pending} pending, {passed} passed", { failing: failing.toLocaleString(locale), pending: pending.toLocaleString(locale), passed: passed.toLocaleString(locale) })}</span>}
          </h3>
          {view.checks.length === 0
            ? <p className={noteClass}>{t("No checks have run on this pull request.")}</p>
            : <ul className="pull-request-list m-0 p-0 list-none">
              {view.checks.map((check, index) => {
                const Icon = STATE_ICON[check.state];
                const key = `check:${index}`;
                const iconColor = check.state === "pass" ? "text-status-done"
                  : check.state === "fail" ? "text-status-blocked"
                  : check.state === "pending" ? "text-status-working"
                  : "text-text-dim";
                return <li key={key} className="pull-request-row py-1 px-2 border-t border-border first:border-t-0" data-state={check.state}>
                  <div className="pull-request-row-main flex items-center gap-2 min-h-[var(--control-h)]">
                    <Icon className={cn("pull-request-check-icon flex-none w-4 h-4", iconColor)} aria-hidden="true" />
                    <span className="visually-hidden">{checkStateWord(t, check.state)}</span>
                    <span className="pull-request-check-name flex-auto min-w-0 truncate text-md">{check.workflow !== null && <span className="pull-request-workflow text-text-dim">{check.workflow} / </span>}{check.name}</span>
                    {check.url !== null && <ExternalLink kind="link" className="icon-button pull-request-link flex-none text-text-dim" href={check.url} aria-label={t("Open {name} on GitHub", { name: check.name })} title={t("Open on GitHub")}><ExternalLinkIcon aria-hidden="true" /></ExternalLink>}
                    {check.state === "fail" && sendButton(key, () => void sendCheck(view, check, key))}
                  </div>
                  {sentNote(key)}
                </li>;
              })}
            </ul>}
        </section>
        <section className="pull-request-section border-b border-border" aria-labelledby={threadsId}>
          <h3 className="pull-request-section-title m-0 flex items-baseline justify-between gap-2 pt-2 px-2 pb-1 text-sm font-semibold" id={threadsId}>{t("Open review threads")}
            {view.threads.length > 0 && <span className="pull-request-count text-text-dim font-normal text-xs">{view.threads.length.toLocaleString(locale)}</span>}
          </h3>
          {view.threads.length === 0
            ? <p className={noteClass}>{t("No open review threads.")}</p>
            : <ul className="pull-request-list m-0 p-0 list-none">
              {view.threads.map((thread, index) => {
                const key = `thread:${index}`;
                return <li key={key} className="pull-request-row pull-request-thread py-1 px-2 border-t border-border first:border-t-0">
                  <div className="pull-request-row-main flex items-center gap-2 min-h-[var(--control-h)]">
                    <MessageSquare className="pull-request-check-icon flex-none w-4 h-4 text-text-dim" aria-hidden="true" />
                    <span className="pull-request-thread-place flex-auto min-w-0 overflow-hidden text-ellipsis font-mono text-sm whitespace-normal" dir="ltr">{breakAfterSlashes(thread.line === null ? thread.path : `${thread.path}:${thread.line}`)}</span>
                    {thread.outdated && <span className="pull-request-tag flex-none text-text-dim text-xs">{t("Outdated")}</span>}
                    {thread.url !== null && <ExternalLink kind="link" className="icon-button pull-request-link flex-none text-text-dim" href={thread.url} aria-label={t("Open this thread on GitHub")} title={t("Open on GitHub")}><ExternalLinkIcon aria-hidden="true" /></ExternalLink>}
                    {sendButton(key, () => sendThread(view, thread, key))}
                  </div>
                  <p className="pull-request-comment m-0 mb-1 ml-[calc(1rem+var(--space-2))] line-clamp-4 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                    {thread.author !== null && <span className="pull-request-author mr-1 text-text-dim font-semibold">@{thread.author}</span>}
                    {thread.body}
                  </p>
                  {thread.comments > 1 && <p className="pull-request-replies m-0 mb-1 ml-[calc(1rem+var(--space-2))] text-text-dim text-xs">{t("{count} more on GitHub", { count: (thread.comments - 1).toLocaleString(locale) })}</p>}
                  {sentNote(key)}
                </li>;
              })}
            </ul>}
          {view.threads_truncated && <p className={noteClass} role="status">{t("Only the first {count} threads are listed.", { count: view.threads.length.toLocaleString(locale) })}</p>}
        </section>
        {view.state === "open" && <div className="pull-request-merge flex flex-col items-end gap-1 p-2 [@media(max-width:480px)]:items-stretch">
          {blocked !== null && <p className="pull-request-note m-0 p-0 text-text-dim text-sm text-end [@media(max-width:480px)]:text-start">{blocked}</p>}
          <Button variant="primary" className="[&_svg]:w-4 [&_svg]:h-4 [@media(pointer:coarse)]:min-h-[var(--touch-target)] [@media(pointer:coarse)]:h-[var(--touch-target)]" disabled={!view.mergeable} onClick={() => setConfirming(true)}>
            <GitMerge aria-hidden="true" />{mergeLabel(t, view.merge_method)}
          </Button>
        </div>}
        {confirming && <ConfirmDialog title={t("Merge pull request #{number}?", { number: view.number })}
          body={t("GitHub merges {head} into {base} as it was shown here. This cannot be undone.", { head: view.head_ref, base: view.base_ref })}
          confirmLabel={mergeLabel(t, view.merge_method)}
          onConfirm={async () => {
            await mergePullRequest(target, { number: view.number, head_oid: view.head_oid, base_ref: view.base_ref, method: view.merge_method });
            setConfirming(false);
            read();
          }}
          onClose={() => setConfirming(false)} />}
      </>}
    </div>
  );
}

function GitHubLink({ pr }: { pr: PullRequest }) {
  const t = useT();
  return <a className="icon-button pr-card-link" href={pr.url} target="_blank" rel="noreferrer" aria-label={t("Open {label} on GitHub", { label: prLabel(pr) })} title={t("Open {label} on GitHub", { label: prLabel(pr) })}><ExternalLink aria-hidden="true" /></a>;
}

/** The header's way in: the leading PR and its state; it shows and hides the inspector, or opens the sheet on a narrow window. */
export function PrHeaderButton({ data, expanded, controls, onToggle }: { data: PanePullRequests | null; expanded: boolean; controls: string; onToggle(): void }) {
  const t = useT();
  const lead = data?.pull_requests[0];
  // links the chat wrote that gh cannot read: a quiet way in to the sentence that says why
  if (!lead && data && data.gh !== "ok" && data.linked > 0) {
    const sentence = ghSentence(data.gh, t).title;
    return (
      <button type="button" className="pr-header-button is-unread" aria-expanded={expanded} aria-controls={controls} aria-label={t("Pull requests: {reason}", { reason: sentence })} title={sentence} onClick={onToggle}>
        <GitPullRequest className="pr-header-unread" aria-hidden="true" />
      </button>
    );
  }
  if (!lead || !data) return null;
  const more = data.pull_requests.filter((pr) => pr !== lead && (pr.state === "open" || pr.state === "draft")).length;
  return (
    <button type="button" className="pr-header-button" aria-expanded={expanded} aria-controls={controls} title={expanded ? t("Hide pull requests") : t("Show pull requests")} onClick={onToggle}>
      <PullRequestBadge pr={lead} more={more} size="full" />
    </button>
  );
}

/** The panel as a sheet, where the window is too narrow for the inspector beside the pane. */
export function PrSheet(props: PullRequestPanelProps & { onClose(): void }) {
  const t = useT();
  const surface = useFocusTrap<HTMLElement>(true);
  useSheetSwipe(surface, props.onClose);
  usePhoneSheetBack(props.onClose);
  const { onClose } = props;
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => { if (event.key === "Escape" && !nativeModalOver(surface.current)) onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, surface]);
  return (
    <div className="modal-scrim" onMouseDown={(event) => { if (event.target === event.currentTarget) props.onClose(); }}>
      {/* the header button's aria-controls: only one of this sheet and the inspector column is ever drawn */}
      <section ref={surface} id="pull-requests" className="modal pr-sheet" role="dialog" aria-modal="true" aria-label={t("Pull requests")} tabIndex={-1}>
        <header className="modal-header"><h2 className="modal-title">{t("Pull requests")}</h2>
          <button type="button" className="icon-button" aria-label={t("Close")} onClick={props.onClose}><X aria-hidden="true" /></button></header>
        <div className="modal-body"><PullRequestPanel {...props} /></div>
      </section>
    </div>
  );
}
