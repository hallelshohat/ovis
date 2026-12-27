import { useState, useEffect, type MouseEvent } from "react";
import { GitMerge, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft } from "lucide-react";
import type { WorkspaceInfo } from "../../../../packages/protocol/protocol.ts";
import { prStatus, prStatusWord } from "../../../../packages/protocol/pr-status.ts";
import { useMachineApi, useMachineId } from "../lib/machineContext.tsx";
import { ExternalLink, openExternal } from "../../../../next/bridge/lib/externalLink.ts";
import { useT } from "../lib/i18n.ts";
import { StatusTip } from "./StatusTip.tsx";

const PR_ICONS = { open: GitPullRequest, draft: GitPullRequestDraft, merged: GitMerge, closed: GitPullRequestClosed } as const;
/** each PC's repositories' web pages, asked once per page load; a failed ask is asked again by the next badge */
const repoPages = new Map<string, Promise<string | null>>();

/** The web page of the workspace's repository, once its PC has said it; null until then, and when it has none. */
function useRepoPage(workspace: WorkspaceInfo | undefined, wanted: boolean): string | null {
  const machineId = useMachineId();
  const { worktreeRemote } = useMachineApi();
  const workspaceId = workspace?.workspace_id ?? "";
  const key = `${machineId}\n${workspace?.worktree?.repo_key ?? workspaceId}`;
  const [known, setKnown] = useState<{ key: string; url: string | null } | null>(null);
  useEffect(() => {
    if (!wanted || workspaceId === "") return;
    let live = true;
    let page = repoPages.get(key);
    if (page === undefined) {
      page = worktreeRemote(workspaceId).then((answer) => answer.url, () => { repoPages.delete(key); return null; });
      repoPages.set(key, page);
    }
    void page.then((url) => { if (live) setKnown({ key, url }); });
    return () => { live = false; };
  }, [key, wanted, worktreeRemote, workspaceId]);
  return known?.key === key ? known.url : null;
}

/**
 * The workspace's pull request, as the PR plugin reports it in the workspace's tokens
 * (shared/pr-status.ts), linked to its page on GitHub; nothing without one. Compact is the state's
 * mark and the number, for an agent row; else the checks, the review and the diff follow. `nested`
 * is for a row that is itself a control (a command palette option), which can hold no link: a
 * `<span>` that opens the page itself and keeps the click from the row.
 */
export function PrBadge({ workspace, compact = false, nested = false }: { workspace: WorkspaceInfo | undefined; compact?: boolean; nested?: boolean }) {
  const t = useT();
  const pr = prStatus(workspace?.tokens);
  const repo = useRepoPage(workspace, pr !== null);
  if (pr === null) return null;
  const Icon = PR_ICONS[pr.state];
  const number = { number: pr.number };
  const [label, word] = pr.state === "merged" ? [t("Pull request #{number}, merged", number), t("Merged")]
    : pr.state === "closed" ? [t("Pull request #{number}, closed", number), t("Closed")]
    : pr.state === "draft" ? [t("Pull request #{number}, draft", number), t("Draft")]
    : [t("Pull request #{number}, open", number), null];
  const words = {
    ready: t("Ready to merge"), review: t("Waiting for review"), changes: t("Changes requested"), running: t("Checks running"),
    failed: t("Checks failed"), draft: t("Draft"), merged: t("Merged"), closed: t("Closed"),
  };
  const status = words[prStatusWord(pr)];
  const detail = [pr.checks === null ? null : `${t("Checks")} ${pr.checks}`, pr.review?.text, pr.threads].filter(Boolean).join(" · ");
  const spoken = `${label}: ${[status, detail].filter(Boolean).join(" · ")}`;
  const parts = <>
    <span className="pr-badge-mark"><Icon aria-hidden="true" />#{pr.number}</span>
    {!compact && <>
      {word !== null && <span className="pr-badge-state">{word}</span>}
      {pr.checks !== null && <span className="pr-badge-part" data-tone={pr.checksTone}>{pr.checks}</span>}
      {pr.review !== null && <span className="pr-badge-part" data-tone={pr.review.tone}>{pr.review.text}</span>}
      {pr.diff !== null && <span className="pr-badge-part">{pr.diff}</span>}
    </>}
    <StatusTip word={status} detail={[detail]} />
  </>;
  const className = `pr-badge${compact ? " is-compact" : ""}`;
  const href = repo === null ? undefined : `${repo}/pull/${pr.number}`;
  if (nested) {
    const open = (event: MouseEvent): void => {
      if (href === undefined) return;
      event.stopPropagation();
      openExternal(href, "link");
    };
    return <span className={className} data-state={pr.state} data-checks={pr.checksTone} data-testid="pr-badge" data-href={href} onClick={open}>{parts}<span className="visually-hidden">{spoken}</span></span>;
  }
  return (
    <ExternalLink kind="link" className={className} data-state={pr.state} data-checks={pr.checksTone} data-testid="pr-badge"
      href={href} aria-label={spoken} tabIndex={href === undefined ? 0 : undefined}>
      {parts}
    </ExternalLink>
  );
}
