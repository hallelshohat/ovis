import { useEffect, useRef, useState } from "react";
import { MAX_SEARCH_QUERY, type ConversationSearchResponse } from "../../../../packages/protocol/conversation-search.ts";
import { searchPaneConversation } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";

export function HistorySearch({ paneId, machineId, historyId, close }: {
  paneId: string; machineId: string; historyId?: string | undefined; close: () => void;
}) {
  const t = useT();
  const request = useRef<AbortController>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<ConversationSearchResponse>();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => () => { request.current?.abort(); }, []);

  async function search(before?: string): Promise<void> {
    const text = query.trim();
    if (!text) return;
    request.current?.abort();
    const active = new AbortController();
    request.current = active;
    setPending(true);
    setFailed(false);
    if (!before) setMatches(undefined);
    const deadline = setTimeout(() => active.abort("deadline"), 3_000);
    try {
      const result = await searchPaneConversation(paneId, text, machineId, { before, historyId, signal: active.signal });
      if (request.current !== active || active.signal.aborted) return;
      setMatches((previous) => before && previous ? { ...result, matches: [...previous.matches, ...result.matches] } : result);
    } catch {
      if (request.current === active && active.signal.reason !== "query_changed") setFailed(true);
    } finally {
      clearTimeout(deadline);
      if (request.current === active) setPending(false);
    }
  }

  return <div className="next-chat-search" onKeyDown={(event) => { if (event.key === "Escape") { event.stopPropagation(); close(); } }}>
    <form onSubmit={(event) => { event.preventDefault(); void search(); }}>
      <input autoFocus aria-label={t("Search conversation")} value={query} maxLength={MAX_SEARCH_QUERY} onChange={(event) => {
        request.current?.abort("query_changed");
        request.current = null;
        setQuery(event.currentTarget.value);
        setPending(false);
        setMatches(undefined);
        setFailed(false);
      }} />
      <button type="submit" disabled={!query.trim() || pending}>{t("Search")}</button>
      <button type="button" onClick={close}>{t("Close")}</button>
    </form>
    {pending && <p role="status">{t("Searching conversation…")}</p>}
    {failed && <p role="status">{t("Search failed.")} <button type="button" onClick={() => { void search(matches?.cursor ?? undefined); }}>{t("Try again")}</button></p>}
    {matches && <div className="next-chat-results">
      {matches.matches.length === 0 && <p>{t("No matches")}</p>}
      {matches.matches.map((item, index) => <p key={index}>{item.before}<mark>{item.match}</mark>{item.after}</p>)}
      {matches.cursor && <button type="button" disabled={pending} onClick={() => { if (matches.cursor) void search(matches.cursor); }}>{t("Search older messages")}</button>}
    </div>}
  </div>;
}
