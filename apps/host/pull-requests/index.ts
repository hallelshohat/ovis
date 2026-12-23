/**
 * A space's pull requests: its board record, successful creations in its chat, and its current
 * branch's PRs by the authenticated author, looked up with
 * `gh` in the pane's working directory. Merged and closed PRs never change, so they are read once;
 * open ones and the branch lists are kept OPEN_TTL_MS unless the caller asks for a fresh read.
 */
import { byAttention, type GhStatus, type PanePullRequests, type PrEvent, type PullRequest } from "../../../packages/protocol/pull-requests.ts";
import { bunRun, ghListHead, ghRepo, ghView, ghViewer, GH_TIMEOUT_MS, type OwnedPullRequest, type Run } from "./gh.ts";
import { runBoard, type BoardRunner } from "../board-routes.ts";
import { remember } from "../platform/remember.ts";
import { boardPrContext, resetBoardPrCache } from "./board.ts";
import { resetSourceCache, type Chat, type ChatSources } from "./sources.ts";

export const OPEN_TTL_MS = 60_000;
const REPO_TTL_MS = 10 * 60_000;
const OBSERVED_PER_PANE = 50;

export interface PrDeps { board: BoardRunner; run: Run; now: () => number; currentBranch: (cwd: string, fresh?: boolean) => Promise<string | null> }
/** `chat`: the conversation the pane shows now (sources.ts); null for a pane with none, a shell. */
export interface PrInput { paneId: string; cwd: string; chat: Chat | null; fresh: boolean }

const prs = new Map<string, { pr: OwnedPullRequest; at: number }>();
const lists = new Map<string, { urls: string[]; at: number }>();
type RepoEntry = { status: GhStatus; repo: string | null; at: number; failedAt?: number };
const repos = new Map<string, RepoEntry>();
const viewers = new Map<string, { status: GhStatus; login: string | null; at: number }>();
/** the branches seen in a chat while it was open, by pane and chat: a new chat in the pane starts with none */
const observed = new Map<string, { branch: string; at: string }[]>();
const inflight = new Map<string, Promise<PanePullRequests>>();
const branches = new Map<string, { at: number; read: Promise<string | null> }>();

let runner: Run = bunRun;
let boardRunner: BoardRunner = runBoard;

/** Tests answer gh and git with fixtures; returns the restore. */
export function setPullRequestRunner({ run, board }: Pick<PrDeps, "run" | "board">): () => void {
  const previous = { run: runner, board: boardRunner };
  runner = run;
  boardRunner = board;
  return () => { runner = previous.run; boardRunner = previous.board; };
}

export function pullRequestDeps(uncachedBranch = false): PrDeps {
  return { board: boardRunner, run: runner, now: Date.now, currentBranch: uncachedBranch ? gitBranchOf(runner) : cachedBranch };
}

/** A merged PR is read again on the next answer, not taken from the open one kept here. */
export function forgetPullRequest(url: string): void {
  prs.delete(url);
}

export function resetPullRequestCache(): void {
  for (const map of [prs, lists, repos, viewers, observed, inflight, branches]) map.clear();
  resetSourceCache();
  resetBoardPrCache();
}

export function gitBranchOf(run: Run): (cwd: string) => Promise<string | null> {
  return async (cwd) => {
    const result = await run(["git", "-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], cwd, GH_TIMEOUT_MS);
    const branch = result?.code === 0 ? result.stdout.trim() : "";
    return branch && branch !== "HEAD" ? branch : null;
  };
}

function cachedBranch(cwd: string, fresh = false): Promise<string | null> {
  const at = Date.now();
  const hit = branches.get(cwd);
  if (!fresh && hit && at - hit.at < OPEN_TTL_MS) return hit.read;
  const read = gitBranchOf(runner)(cwd);
  remember(branches, cwd, { at, read }, 256);
  return read;
}

export async function gitCheckoutOf({ run, cwd }: { run: Run; cwd: string }): Promise<string | null> {
  const result = await run(["git", "-C", cwd, "rev-parse", "--show-toplevel"], cwd, GH_TIMEOUT_MS);
  return result?.code === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

export function panePullRequests(input: PrInput, deps: PrDeps): Promise<PanePullRequests> {
  const key = `${input.cwd}\0${input.paneId}\0${input.chat?.id ?? ""}\0${input.fresh ? 1 : 0}`;
  const running = inflight.get(key);
  if (running) return running;
  const lookup = read(input, deps).finally(() => inflight.delete(key));
  inflight.set(key, lookup);
  return lookup;
}

async function read(input: PrInput, deps: PrDeps): Promise<PanePullRequests> {
  const now = deps.now();
  const sources: ChatSources = input.chat ? await input.chat.read().catch(() => ({ urls: [], branches: [], started_at: null })) : { urls: [], branches: [], started_at: null };
  // a chat's branches are the chat's: resumed in another pane, it keeps them (by pane only with no chat)
  const current = await deps.currentBranch(input.cwd, input.fresh).catch(() => null);
  const board = await boardPrContext({ cwd: input.cwd, run: deps.board, fresh: input.fresh, now });
  const identity = board?.id ?? input.chat?.id ?? input.paneId;
  const timeline = branchTimeline(`${input.cwd}\0${identity}`, sources, current, now);
  const proven = new Set(sources.urls.map(({ url }) => url));
  if (board?.pr) proven.add(board.pr);
  let linked = proven.size;
  const branchEvents = switches(timeline);

  let repo: RepoEntry | undefined = repos.get(input.cwd);
  if (!repo || repoDue(repo, input.fresh, now)) {
    const asked = { ...await ghRepo(deps.run, input.cwd), at: now };
    if (failure(asked.status) && repo && !failure(repo.status)) {
      // a lookup that failed never replaces a good one: the last good answer stands, and is asked again soon
      repo = { ...repo, failedAt: now };
    } else {
      repo = asked;
    }
    repos.set(input.cwd, repo);
  }
  if (failure(repo.status)) {
    return { gh: repo.status, pull_requests: [], events: inWindow(branchEvents, sources.started_at), linked };
  }

  let viewer = viewers.get(input.cwd);
  if (!viewer || input.fresh || now - viewer.at > OPEN_TTL_MS) {
    viewer = { ...await ghViewer({ run: deps.run, cwd: input.cwd }), at: now };
    viewers.set(input.cwd, viewer);
  }
  if (viewer.login === null) return { gh: viewer.status, pull_requests: [], events: inWindow(branchEvents, sources.started_at), linked };
  const login = viewer.login.toLowerCase();

  const fresh = (url: string): OwnedPullRequest | null => {
    const hit = prs.get(url);
    if (!hit) return null;
    if (hit.pr.state === "merged" || hit.pr.state === "closed") return hit.pr;
    return input.fresh || now - hit.at > OPEN_TTL_MS ? null : hit.pr;
  };
  const found = new Map<string, { pr: OwnedPullRequest; linked: boolean }>();
  // a lookup gh could not answer keeps what was known (stale, but true); with nothing known the answer says so
  let failed = false;

  // branch lists only make sense in the pane's own repository
  if (repo.repo !== null && current !== null) {
    const branch = current;
    const listKey = `${input.cwd}\0${login}\0${branch}`;
    const listed = lists.get(listKey);
    let urls = listed && !input.fresh && now - listed.at <= OPEN_TTL_MS ? listed.urls : null;
    if (urls === null) {
      const pulled = await ghListHead({ run: deps.run, cwd: input.cwd, branch, ownRepo: repo.repo });
      if (pulled === null) {
        failed = true;
        urls = listed?.urls ?? [];
      } else {
        // a merged or closed PR keeps what it was first read as: it is never read again
        for (const pr of pulled) if (!ended(prs.get(pr.url)?.pr)) prs.set(pr.url, { pr, at: now });
        urls = pulled.map((pr) => pr.url);
        lists.set(listKey, { urls, at: now });
      }
    }
    for (const url of urls) {
      const pr = fresh(url) ?? prs.get(url)?.pr;
      if (pr && pr.head === branch && pr.repo.toLowerCase() === repo.repo.toLowerCase()) found.set(url, { pr, linked: false });
    }
  }
  for (const url of proven) {
    let pr = fresh(url);
    if (pr === null) {
      pr = await ghView({ run: deps.run, cwd: input.cwd, url, ownRepo: repo.repo });
      if (pr) prs.set(url, { pr, at: now });
      else {
        failed = true;
        pr = prs.get(url)?.pr ?? null;
      }
    }
    if (pr) {
      if (pr.author.toLowerCase() !== login) linked -= 1;
      found.set(url, { pr, linked: true });
    }
  }

  // A late close does not make an old reused-branch PR this task's work.
  const started = board?.started_at ?? sources.started_at;
  const pull_requests = [...found.values()]
    .filter(({ pr, linked }) => pr.author.toLowerCase() === login && (linked || !ended(pr) || (started !== null && Date.parse(pr.created_at) >= Date.parse(started))))
    // the cache is every chat's: whether a PR is in this pane's own repository is said per answer
    .map(({ pr: { author: _author, ...pr } }) => ({ ...pr, own: repo.repo !== null && pr.repo.toLowerCase() === repo.repo.toLowerCase() }))
    .sort(byAttention);
  const events: PrEvent[] = [...branchEvents];
  for (const pr of pull_requests) {
    if (pr.created_at) events.push({ at: pr.created_at, kind: "opened", url: pr.url });
    if (pr.merged_at) events.push({ at: pr.merged_at, kind: "merged", url: pr.url });
    else if (pr.state === "closed" && pr.closed_at) events.push({ at: pr.closed_at, kind: "closed", url: pr.url });
  }
  return { gh: failed && pull_requests.length === 0 ? "error" : "ok", pull_requests, events: inWindow(events, started).sort((a, b) => a.at.localeCompare(b.at)), linked };
}

/** The branches this chat ran on, in time order: its transcript's and every one seen here, a return to a branch included. */
function branchTimeline(chatKey: string, sources: ChatSources, current: string | null, now: number): { branch: string; at: string | null }[] {
  const seen = observed.get(chatKey) ?? [];
  if (current !== null && seen.at(-1)?.branch !== current) {
    seen.push({ branch: current, at: new Date(now).toISOString() });
    if (seen.length > OBSERVED_PER_PANE) seen.shift();
    observed.set(chatKey, seen);
  }
  const merged = [...sources.branches, ...seen];
  merged.sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""));
  return merged.filter((entry, index) => merged[index - 1]?.branch !== entry.branch);
}

const failure = (status: GhStatus): boolean => status === "missing" || status === "unauthenticated" || status === "error";

/**
 * When the repository is asked again: a good answer after REPO_TTL_MS; a failed one (or a good one
 * whose renewal failed) after OPEN_TTL_MS, or at once when the caller asks for a fresh read.
 */
function repoDue(repo: RepoEntry, fresh: boolean, now: number): boolean {
  const failedAt = failure(repo.status) ? repo.at : repo.failedAt;
  if (failedAt !== undefined) return fresh || now - failedAt > OPEN_TTL_MS;
  return now - repo.at > REPO_TTL_MS;
}

const ended = (pr: PullRequest | undefined): boolean => pr?.state === "merged" || pr?.state === "closed";

function switches(timeline: { branch: string; at: string | null }[]): PrEvent[] {
  const events: PrEvent[] = [];
  for (let index = 1; index < timeline.length; index++) {
    const from = timeline[index - 1]!, to = timeline[index]!;
    if (to.at !== null) events.push({ at: to.at, kind: "branch", from: from.branch, to: to.branch });
  }
  return events;
}

function inWindow(events: PrEvent[], started: string | null): PrEvent[] {
  return started === null ? events : events.filter((event) => event.at >= started);
}
