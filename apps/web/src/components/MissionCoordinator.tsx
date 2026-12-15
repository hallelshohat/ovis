import { paneSessionKey } from "../../../../packages/protocol/live-session.ts";
import { MessageCircle, X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { BoardCoordinator } from "../../../../packages/protocol/mission-control.ts";
import type { SessionSnapshot } from "../../../../packages/protocol/protocol.ts";
import { fetchBoardCoordinator, startBoardCoordinator } from "../lib/api.ts";
import { useT } from "../lib/i18n.ts";
import { MachineSessionsProvider } from "../lib/machineSessionContext.tsx";
import { usePhoneSheetBack } from "../lib/sheetHistory.ts";
import { useFocusTrap } from "../lib/useFocusTrap.ts";
import { PaneTerminal, type PaneTerminalProps } from "./PaneTerminal.tsx";

export type CoordinatorTerminalSettings = Pick<PaneTerminalProps, "mirrored" | "terminalFontSize" | "terminalWheelSpeed" | "terminalFontFamily" | "colors">;

const START_CHECK_DELAY_MS = 1_000;
const START_CHECK_LIMIT = 8;

interface Props {
  machineId: string;
  roster: SessionSnapshot | null;
  watching: boolean;
  narrow: boolean;
  terminal: CoordinatorTerminalSettings;
  onClose(): void;
}

export function MissionCoordinator({ machineId, roster, watching, narrow, terminal, onClose }: Props) {
  const t = useT();
  const heading = useId();
  const close = useRef<HTMLButtonElement>(null);
  const chatClose = useCallback((button: HTMLButtonElement | null) => {
    if (button && (document.activeElement === document.body || document.activeElement === close.current)) button.focus({ preventScroll: true });
  }, []);
  const panel = useFocusTrap<HTMLElement>(narrow, { initialFocus: close });
  usePhoneSheetBack(onClose, narrow);
  const [lookup, setLookup] = useState(0);
  const [state, setState] = useState<BoardCoordinator | "loading" | "unavailable" | "timeout">("loading");
  const pane = typeof state === "object" && state.state === "running" && roster && state.herdrLifetime === (roster.herdr_lifetime ?? null)
    ? roster.panes.find(item => item.pane_id === state.paneId && item.workspace_id === state.workspaceId
      && item.terminal_id === state.terminalId && !item.restore_error)
    : undefined;
  const trying = state === "loading" || (typeof state === "object" && state.state === "starting");
  const startable = typeof state === "object" && state.state === "stopped";

  useEffect(() => { close.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check(remaining: number) {
      try {
        const result = await fetchBoardCoordinator({ machineId, signal: abort.signal });
        if (abort.signal.aborted) return;
        if (result.state !== "starting") { setState(result); return; }
        if (remaining === 0) { setState("timeout"); return; }
        setState(result);
        timer = setTimeout(() => void check(remaining - 1), START_CHECK_DELAY_MS);
      } catch {
        if (!abort.signal.aborted) setState("unavailable");
      }
    }
    void check(START_CHECK_LIMIT);
    return () => { abort.abort(); clearTimeout(timer); };
  }, [machineId, lookup]);

  async function start() {
    setState({ state: "starting" });
    try {
      const result = await startBoardCoordinator(machineId);
      if (result.state === "starting") setLookup(value => value + 1);
      else setState(result);
    } catch {
      setState("unavailable");
    }
  }

  let message = t("Coordinator chat is unavailable on this PC.");
  if (state === "loading") message = t("Loading…");
  else if (trying) message = t("Starting Coordinator…");
  else if (startable) message = t("The Coordinator is stopped.");
  else if (state === "timeout") message = t("The Coordinator is taking longer to start.");
  const dismiss = (ref: typeof close | typeof chatClose) => <button className="icon-button" type="button"
    ref={ref} aria-label={t("Close Coordinator chat")} onClick={onClose}><X aria-hidden="true" /></button>;
  return (
    <section className="mission-coordinator" ref={panel} aria-labelledby={heading}
      role={narrow ? "dialog" : undefined} aria-modal={narrow || undefined} tabIndex={-1}>
      <header className="mission-coordinator-header">
        <MessageCircle aria-hidden="true" />
        <h2 id={heading}>{t("Coordinator")}</h2>
        {dismiss(close)}
      </header>
      {pane ? <MachineSessionsProvider machineIds={[machineId]}>
        <PaneTerminal {...terminal} key={pane.terminal_id}
        paneId={pane.pane_id} terminalId={pane.terminal_id} workspaceId={pane.workspace_id}
        title={t("Coordinator")} agent={pane.agent} agentStatus={pane.agent_status} agentSession={paneSessionKey(pane)}
        cwd={pane.cwd ?? null} view="chat" role={watching ? "observe" : "interact"} deviceWatching={watching}
        chatHeader={{ title: <span className="mission-coordinator-chat-title"><MessageCircle aria-hidden="true" />{t("Coordinator")}</span>, action: dismiss(chatClose) }} />
        </MachineSessionsProvider>
        : <div className="mission-coordinator-empty">
          <p role="status">{message}</p>
          {startable && !watching && <button type="button" className="btn mission-primary" onClick={() => void start()}>{t("Start Coordinator")}</button>}
          {!trying && !startable && <button type="button" className="btn" onClick={() => { setState("loading"); setLookup(value => value + 1); }}>{t("Try again")}</button>}
        </div>}
    </section>
  );
}
