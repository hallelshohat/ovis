import { MessageSquare, Radio, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { match } from "ts-pattern";
import { agentDisplayLabel } from "../lib/compose.ts";
import { ImageLightbox } from "../components/ImageLightbox.tsx";
import { MarkdownImageOpenContext } from "../components/Markdown.tsx";
import type { GalleryImage } from "../lib/imageViewer.ts";
import { BackgroundTasks } from "../components/BackgroundTasks.tsx";
import { HistorySearch } from "./HistorySearch.tsx";
import { ChatPrompt } from "./ChatPrompt.tsx";
import { useT } from "../lib/i18n.ts";
import { useReconnectGrace } from "../lib/reconnectGrace.ts";
import { Composer, type ChatActions } from "./Composer.tsx";
import type { ChatKey, ChatSnapshot } from "./store.ts";
import { Transcript } from "./Transcript.tsx";
import { chatStore } from "./runtime.ts";
import "./Chat.css";

export function ChatSurface({ machineId, workspaceId, paneId, title, checkoutRoot = null, enabled, actions, readOnly = false, inputAvailable = true, searchRequest = 0, backgroundTasks = 0, agentWorking, header, store = chatStore }: ChatKey & {
  title?: string | null | undefined; checkoutRoot?: string | null | undefined; enabled: boolean; actions?: ChatActions | undefined; readOnly?: boolean | undefined; inputAvailable?: boolean | undefined; searchRequest?: number | undefined; backgroundTasks?: number | undefined; agentWorking?: boolean | undefined; header?: { title: ReactNode; action: ReactNode } | undefined; store?: typeof chatStore | undefined;
}) {
  const t = useT();
  const key = useMemo(() => ({ machineId, workspaceId, paneId }), [machineId, workspaceId, paneId]);
  const subscribe = useCallback((listener: () => void) => store.subscribe({ key, listener }), [key, store]);
  const getSnapshot = useCallback(() => store.getSnapshot(key), [key, store]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot);
  useEffect(() => enabled ? store.open(key) : undefined, [enabled, key, store]);
  useEffect(() => { if (enabled) store.setAgentWorking({ key, working: agentWorking }); }, [agentWorking, enabled, key, store]);
  const loadOlder = useCallback(() => { void store.loadOlder(key); }, [key, store]);
  const space = snapshot.space;
  const bound = space?.status === "bound" ? space : undefined;
  const currentPane = bound?.paneId ?? paneId ?? "";
  const resource = useMemo(() => ({ machineId, paneId: currentPane }), [machineId, currentPane]);
  const [viewer, setViewer] = useState<{ resource: typeof resource; historyId: ChatSnapshot["historyId"]; images: GalleryImage[] } | null>(null);
  const openImage = useCallback((image: GalleryImage) => setViewer({ resource, historyId: snapshot.historyId, images: [image] }), [resource, snapshot.historyId]);
  const closeImage = useCallback(() => setViewer(null), []);
  const agent = bound?.agent === "claude" ? "Claude Code" : bound ? agentDisplayLabel(bound.agent) : t("Agent");
  const issue = messageFor({ snapshot, t });
  const reconnectQuiet = useReconnectGrace(!snapshot.reconnecting, true, false);
  const reconnectShown = snapshot.reconnecting && !reconnectQuiet;
  const details = [space?.board, space?.progress].filter(Boolean);
  const [search, setSearch] = useState({ request: searchRequest, shown: searchRequest > 0 });
  if (search.request !== searchRequest) setSearch({ request: searchRequest, shown: searchRequest > 0 });
  const showSearch = (shown: boolean) => setSearch({ request: searchRequest, shown });
  const composerScope = JSON.stringify(key);
  const guard = bound && { workspaceId, paneId, binding: bound.binding };
  const conversationReadOnly = readOnly || snapshot.fallback === true;
  const canAct = enabled && snapshot.online && inputAvailable && !conversationReadOnly && !!actions;

  return <MarkdownImageOpenContext.Provider value={openImage}><section className="next-chat" data-chat-workspace={workspaceId} data-chat-status={snapshot.status} data-chat-pane={currentPane} data-chat-source={snapshot.source} aria-label={t("Chat")}>
    <header className="next-chat-header">
      <div className="next-chat-heading">
        <h2>{header?.title ?? (space?.title || title || t("Chat"))}</h2>
        {details.length > 0 && <p>{details.join(" · ")}</p>}
      </div>
      <div className="next-chat-header-actions">
        {snapshot.online && !snapshot.fallback && <span className="next-chat-live"><Radio aria-hidden="true" />{t("Live")}</span>}
        {reconnectShown && <span className="next-chat-reconnecting" role="status">{t("Reconnecting…")}</span>}
        {enabled && snapshot.online && bound && bound.paneId === paneId && <BackgroundTasks key={bound.binding}
          paneId={bound.paneId} count={backgroundTasks} placement="chat-header" />}
        {bound && !snapshot.fallback && <button type="button" className="next-chat-search-toggle" aria-label={t("Search conversation")}
          aria-expanded={search.shown} onClick={() => showSearch(!search.shown)}><Search aria-hidden="true" /></button>}
        {header?.action}
      </div>
    </header>
    {issue && <div className="next-chat-notice" role="status">
      <span>{issue}</span>
      {snapshot.status !== "opening" && <button type="button" onClick={() => store.retry(key)}>{t("Try again")}</button>}
    </div>}
    <div className="next-chat-body" key={snapshot.historyId ?? workspaceId}>
      {search.shown && bound && !snapshot.fallback && <HistorySearch key={bound.binding} paneId={bound.paneId} machineId={machineId}
        historyId={snapshot.historyId} close={() => showSearch(false)} />}
      {snapshot.rows.length ? <Transcript snapshot={snapshot} agent={agent} resource={resource} checkoutRoot={checkoutRoot} loadOlder={loadOlder} /> :
        <div className="next-chat-empty"><span className="next-chat-avatar"><MessageSquare aria-hidden="true" /></span>
          <strong>{snapshot.status === "empty" ? t("No agent in this space") : t("Conversation")}</strong>
          <p>{match(snapshot.status)
            .with("ready", () => t("Your messages and replies will appear here."))
            .with("empty", () => t("Open an agent to start a conversation."))
            .with("opening", "problem", "unavailable", () => title)
            .exhaustive()}</p>
        </div>}
    </div>
    <div className="next-chat-input">
      {bound?.blocked && enabled && <ChatPrompt key={bound.binding} machineId={machineId} paneId={bound.paneId} readOnly={conversationReadOnly || !snapshot.online} />}
      <Composer key={composerScope} scope={composerScope} guard={guard} machineId={machineId} paneId={currentPane} agent={agent} rows={snapshot.rows}
      working={bound?.working ?? false} canSend={canAct && !bound?.blocked} canDiscard={canAct} readOnly={conversationReadOnly}
      actions={actions} />
    </div>
    {viewer?.resource === resource && viewer.historyId === snapshot.historyId
      && <ImageLightbox images={viewer.images} index={0} onClose={closeImage} />}
  </section></MarkdownImageOpenContext.Provider>;
}

function messageFor({ snapshot, t }: { snapshot: ChatSnapshot; t: ReturnType<typeof useT> }): string | null {
  if (snapshot.reconnecting) return null;
  const status = snapshot.space?.status;
  return match(snapshot.status)
    .with("ready", () => snapshot.fallback ? t("Showing the latest worktree conversation. The live session could not be verified.") : null)
    .with("empty", () => null)
    .with("opening", () => snapshot.problem === "pending" ? t("The agent session is changing…") : t("Opening conversation…"))
    .with("unavailable", () => {
      if (status === "link_changed") return t("The board’s agent link changed.");
      if (status === "board_unavailable") return t("The board link could not be read.");
      return t("This conversation is unavailable.");
    })
    .with("problem", () => match(snapshot.problem)
      .with("timeout", () => t("Opening the conversation took too long."))
      .with("pending", () => t("The agent session is changing."))
      .with("unavailable", () => t("This conversation is unavailable."))
      .with("unsupported", () => t("Update the server to use Chat."))
      .with("connection", undefined, () => t("The connection was lost. Your draft is still here."))
      .exhaustive())
    .exhaustive();
}
