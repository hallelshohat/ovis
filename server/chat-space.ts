import { createHash } from "node:crypto";
import { z } from "zod";
import { chatBinding, chatInputGuard, chatTarget, CHAT_PAGE_PROMPTS, CHAT_TAIL_PROMPTS, type ChatPage, type ChatSpaceResolution, type ChatTarget } from "../shared/chat.ts";
import { workspaceTokenParts } from "../shared/pane-tokens.ts";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { readBoardRows } from "./board-routes.ts";
import { ConversationReadPending, ConversationUnavailable, HistoryChanged, paneConversation, readBoardCodexConversation, type ConversationPage, type RecognizedConversation } from "./conversation.ts";
import { jsonResponse, setRequestRoute } from "./http.ts";

type Roster = Pick<SessionSnapshot, "workspaces" | "panes" | "agents" | "herdr_lifetime">;
type Stores = Parameters<typeof paneConversation>;
export type ChatStores = { codexHome?: Stores[1]; devinDbPath?: Stores[3]; opencodeDb?: Stores[4]; hermesHome?: Stores[5]; grokHome?: Stores[6]; museData?: Stores[7] };
export type ChatBoardLink = { taskId: string; workspaceId: string; paneId: string; terminalId: string; worktree?: string; session: string | null; activeAt: number | null };
type BoardLinks = readonly ChatBoardLink[] | null;

export function resolveChatSpace({ workspaceId, paneId, snapshot, boardLinks }: ChatTarget & { snapshot: Roster; boardLinks: BoardLinks }): ChatSpaceResolution {
  const workspace = snapshot.workspaces.find((space) => space.workspace_id === workspaceId);
  const tokens = workspaceTokenParts(workspace?.tokens);
  const board = tokens.find((token) => token.name === "board")?.value ?? null;
  const progress = tokens.find((token) => token.name === "progress")?.value ?? null;
  const links = boardLinks?.filter((link) => link.workspaceId === workspaceId) ?? [];
  const [link] = links;
  const header = { workspaceId, title: workspace?.label ?? "", board, progress, recentAt: link?.activeAt ?? null };
  if (!workspace) return { ...header, status: "workspace_missing" };
  const panes = snapshot.panes.filter((pane) => pane.workspace_id === workspaceId);
  if (!paneId && board !== null && boardLinks === null) return { ...header, status: "board_unavailable" };
  if (!paneId && (links.length > 1 || (board !== null && !link))) return { ...header, status: "link_changed" };
  const requested = paneId ?? link?.paneId;
  const kindOf = (pane: Roster["panes"][number]) => pane.agent ?? snapshot.agents.find((agent) => agent.pane_id === pane.pane_id)?.agent;
  const pane = requested === undefined
    ? panes.find((entry) => entry.focused && kindOf(entry)) ?? panes.find(kindOf)
    : panes.find((entry) => entry.pane_id === requested);
  if (requested !== undefined && (!pane || (!paneId && link?.terminalId !== pane.terminal_id))) return { ...header, status: "link_changed" };
  const agent = pane && kindOf(pane);
  if (!pane || !agent) return { ...header, status: link && !paneId ? "link_changed" : "no_agent" };
  const report = snapshot.agents.find((entry) => entry.pane_id === pane.pane_id && entry.agent === agent);
  const session = report?.agent_session ?? pane.agent_session;
  const owner = link?.paneId === pane.pane_id && link.terminalId === pane.terminal_id ? link : undefined;
  const binding = createHash("sha256").update(JSON.stringify([
    snapshot.herdr_lifetime, workspaceId, pane.pane_id, pane.terminal_id, agent, session?.value, owner?.taskId, owner?.session, owner?.worktree,
  ])).digest("hex");
  const activity = report?.agent_status ?? pane.agent_status;
  return { ...header, status: "bound", paneId: pane.pane_id, binding, agent, working: activity === "working" || activity === "blocked", blocked: activity === "blocked" };
}

export type ChatPageResult = { kind: "page"; page: ChatPage; version: string } | { kind: "changed" | "unavailable" | "pending" };

const pageReads = new Map<string, Promise<ChatPageResult>>();
type PageRead = { paneId: string; stores: ChatStores; page?: ConversationPage; binding?: string;
  allowFallback?: boolean; snapshot: () => Promise<Roster> };

export function readChatPage(request: PageRead): Promise<ChatPageResult> {
  const { paneId, page, binding } = request;
  const key = JSON.stringify([paneId, binding, page?.before, page?.since, page?.history_id, page?.from, request.allowFallback === true]);
  const reading = pageReads.get(key);
  if (reading) return reading;
  const started = readFreshPage(request).finally(() => { pageReads.delete(key); });
  pageReads.set(key, started);
  return started;
}

async function readFreshPage(request: PageRead): Promise<ChatPageResult> {
  const { paneId, stores, page, allowFallback } = request;
  const { codexHome, devinDbPath, opencodeDb, hermesHome, grokHome, museData } = stores;
  const prompts = page?.before === undefined ? CHAT_TAIL_PROMPTS : CHAT_PAGE_PROMPTS;
  const verified = (page: ConversationPage) => paneConversation(paneId, codexHome, page, devinDbPath, opencodeDb, hermesHome, grokHome, museData);
  const query = { prompts, ...page };
  try {
    return chatPage({ conversation: await verified(query) });
  } catch (error) {
    if (error instanceof HistoryChanged) {
      if (!allowFallback || page?.before === undefined) return { kind: "changed" };
      try { await verified({ prompts: CHAT_TAIL_PROMPTS }); }
      catch (cause) {
        if (cause instanceof ConversationReadPending) return readProvisionalPage({ ...request, page: query });
        if (!(cause instanceof ConversationUnavailable)) throw cause;
      }
      return { kind: "changed" };
    }
    if (error instanceof ConversationReadPending) return allowFallback ? readProvisionalPage({ ...request, page: query }) : { kind: "pending" };
    if (error instanceof ConversationUnavailable) return { kind: "unavailable" };
    throw error;
  }
}

function chatPage({ conversation, fallback }: { conversation: RecognizedConversation; fallback?: true }): ChatPageResult {
  const { version, source, turns, cursor, history_id, metadata } = conversation;
  if (!history_id) return { kind: "unavailable" };
  const visible = turns.map((turn) => ({
    ...turn, parts: turn.parts.filter((part) => part.kind !== "tool" || !part.native_wrapper),
  }));
  return { kind: "page", page: { source, turns: visible, cursor, history_id, metadata, ...(fallback ? { fallback } : {}) },
    version: fallback ? `fallback:${version}` : version };
}

async function readProvisionalPage({ paneId, binding, snapshot, stores, page }: PageRead): Promise<ChatPageResult> {
  const [roster, boardLinks] = await Promise.all([snapshot(), chatBoardLinks()]);
  const entry = roster.panes.find((pane) => pane.pane_id === paneId);
  if (!entry || !binding) return { kind: "unavailable" };
  const links = boardLinks?.filter((link) => link.workspaceId === entry.workspace_id);
  const [link] = links ?? [];
  if (links?.length !== 1 || !link?.worktree || link.paneId !== paneId || link.terminalId !== entry.terminal_id) return { kind: "unavailable" };
  const target = { workspaceId: link.workspaceId, paneId };
  const space = resolveChatSpace({ ...target, snapshot: roster, boardLinks });
  if (space.status !== "bound" || space.agent !== "codex" || space.binding !== binding) return { kind: "unavailable" };
  try {
    const result = await readBoardCodexConversation({ paneId, terminalId: link.terminalId, worktree: link.worktree, codexHome: stores.codexHome, page: page ?? {} });
    const fresh = await resolveLiveChat({ target, snapshot });
    return fresh.status === "bound" && fresh.binding === binding ? chatPage({ conversation: result, fallback: true }) : { kind: "changed" };
  } catch (error) {
    if (error instanceof HistoryChanged) return { kind: "changed" };
    if (error instanceof ConversationReadPending || error instanceof ConversationUnavailable) return { kind: "unavailable" };
    throw error;
  }
}

const linkRow = z.object({
  id: z.string(),
  archivedAt: z.coerce.number().nullish(),
  session: z.string().nullish(),
  worktree: z.string().nullish(),
  workAt: z.number().nullish(),
  created: z.number().nullish(),
  last: z.object({ at: z.number().nullish() }).nullish(),
  link: z.object({ workspace: z.string().min(1), pane: z.string().min(1), terminal: z.string().min(1) }),
});

const BOARD_LINK_CACHE_MS = 1000;
let boardRead: { expires: number; value: Promise<BoardLinks> } | undefined;

export function chatBoardLinks(): Promise<BoardLinks> {
  if (boardRead && boardRead.expires > Date.now()) return boardRead.value;
  const value = readBoardRows().then((rows) => {
    if (rows instanceof Response) return null;
    return rows.flatMap((row) => {
      const entry = linkRow.safeParse(row);
      if (!entry.success || entry.data.archivedAt) return [];
      const { link, id, session, workAt, created, last, worktree } = entry.data;
      return [{ taskId: id, workspaceId: link.workspace, paneId: link.pane, terminalId: link.terminal,
        worktree: worktree ?? undefined, session: session || null, activeAt: Math.max(workAt ?? 0, created ?? 0, last?.at ?? 0) || null }];
    });
  });
  boardRead = { expires: Date.now() + BOARD_LINK_CACHE_MS, value };
  return value;
}


export async function resolveLiveChat({ target, snapshot }: { target: ChatTarget; snapshot: () => Promise<Roster> }): Promise<ChatSpaceResolution> {
  const [roster, boardLinks] = await Promise.all([snapshot(), chatBoardLinks()]);
  return resolveChatSpace({ ...target, snapshot: roster, boardLinks });
}

export async function authorizeChatInput({ guard, paneId, snapshot, interrupt }: {
  guard: unknown; paneId: string; snapshot: () => Promise<Roster>; interrupt?: boolean;
}): Promise<boolean> {
  const parsed = chatInputGuard.safeParse(guard);
  if (!parsed.success) return false;
  const space = await resolveLiveChat({ target: parsed.data, snapshot });
  return space.status === "bound" && space.paneId === paneId && space.binding === parsed.data.binding && (!interrupt || space.working);
}

const pageQuery = chatTarget.extend({
  binding: chatBinding.optional(),
  before: z.string().min(1).max(256).optional(),
  historyId: z.string().min(1).max(256).optional(),
});
const noStore = { "cache-control": "no-store" };

export async function listChatSpaces({ snapshot }: { snapshot: () => Promise<Roster> }): Promise<Response> {
  setRequestRoute("/api/chat/spaces");
  const [roster, boardLinks] = await Promise.all([snapshot(), chatBoardLinks()]);
  const spaces = roster.workspaces.map(({ workspace_id: workspaceId }) => {
    const space = resolveChatSpace({ workspaceId, snapshot: roster, boardLinks });
    const pane = roster.panes.find((entry) => entry.workspace_id === workspaceId);
    return { ...space, openPaneId: space.status === "bound" ? space.paneId : pane?.pane_id ?? null };
  }).sort((a, b) => (b.recentAt ?? 0) - (a.recentAt ?? 0));
  return jsonResponse({ spaces }, 200, noStore);
}

export async function handleChatSpace({ request, url, snapshot, stores }: {
  request: Request; url: URL; snapshot: () => Promise<Roster>; stores: ChatStores;
}): Promise<Response> {
  setRequestRoute("/api/chat/space");
  const query = Object.fromEntries(url.searchParams);
  const parsed = pageQuery.safeParse({
    workspaceId: query["workspace_id"], paneId: query["pane_id"], binding: query["binding"],
    before: query["before"], historyId: query["history_id"],
  });
  if (request.method !== "GET") return jsonResponse({ reason: "method_not_allowed" }, 405, noStore);
  if (!parsed.success) return jsonResponse({ reason: "invalid_target" }, 400, noStore);
  const { binding, before, historyId, ...target } = parsed.data;
  if (before && (!binding || !historyId)) return jsonResponse({ reason: "missing_binding" }, 400, noStore);
  const [roster, boardLinks] = await Promise.all([snapshot(), chatBoardLinks()]);
  const space = resolveChatSpace({ ...target, snapshot: roster, boardLinks });
  if (binding && (space.status !== "bound" || binding !== space.binding)) return jsonResponse({ reason: "changed", space }, 409, noStore);
  if (space.status !== "bound") return jsonResponse({ space }, 200, noStore);
  const result = await readChatPage({ paneId: space.paneId, binding: space.binding, stores, snapshot, allowFallback: before !== undefined, page: { before, history_id: historyId } });
  if (result.kind === "page") return jsonResponse({ space, page: result.page }, 200, noStore);
  return jsonResponse({ space, reason: result.kind }, result.kind === "changed" ? 409 : 503, noStore);
}
