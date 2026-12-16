import { useEffect, useState } from "react";
import type { InteractivePrompt } from "../../../../packages/protocol/protocol.ts";
import { PromptCard } from "../components/PromptCard.tsx";
import { fetchPanePrompt } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";
import { MachineContext } from "../lib/machineContext.tsx";

export function ChatPrompt({ machineId, paneId, readOnly }: { machineId: string; paneId: string; readOnly: boolean }) {
  const t = useT();
  const [prompt, setPrompt] = useState<InteractivePrompt | null>(null);
  const [waiting, setWaiting] = useState(true);
  const [revision, setRevision] = useState(0);
  const refresh = () => { setWaiting(true); setRevision((current) => current + 1); };
  useEffect(() => {
    const lifetime = new AbortController();
    const timer = setTimeout(() => lifetime.abort("timeout"), 3_000);
    void fetchPanePrompt(paneId, machineId, lifetime.signal).then((current) => {
      if (!lifetime.signal.aborted) setPrompt(current);
    }).catch(() => {
      if (lifetime.signal.reason !== "unmounted") setPrompt(null);
    }).finally(() => {
      clearTimeout(timer);
      if (lifetime.signal.reason !== "unmounted") setWaiting(false);
    });
    return () => { clearTimeout(timer); lifetime.abort("unmounted"); };
  }, [machineId, paneId, revision]);

  return <div className="next-chat-prompt">
    {prompt
      ? <MachineContext.Provider value={machineId}>
        <PromptCard key={prompt.id} paneId={paneId} prompt={prompt} watching={readOnly} refreshing={waiting}
          onPromptChanged={refresh} onAnswered={refresh} />
      </MachineContext.Provider>
      : <div role="status">{t("Waiting for input")} {!waiting && <button type="button" onClick={refresh}>{t("Try again")}</button>}</div>}
  </div>;
}
