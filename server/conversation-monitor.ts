import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { SessionSnapshot } from "../shared/protocol.ts";
import { ConversationNotStarted, ConversationUnavailable, paneTranscript, type NativeTranscript } from "./conversation.ts";
import { agyDatabasePath } from "./agy.ts";
import { servedStatus } from "./approvals/codex.ts";
import { rolloutThread } from "./codex.ts";
import { coreAcp } from "./herdr-core/runtime.ts";
import { sessionSnapshot } from "./herdr/client.ts";

const STAT_INTERVAL_MS = 250;
const LIVE_CHAT_RESOLVE_INTERVAL_MS = 500;
const RESOLVE_INTERVAL_MS = 5000;
const MISSING_RESOLVE_INTERVAL_MS = 2000;

interface WatchedConversation {
  transcript: NativeTranscript | null;
  unavailable?: string;
  observed?: string;
  nextResolve: number;
  resolving: boolean;
  liveChat: boolean;
}

function fileIdentity(path: string): string {
  try {
    const stat = statSync(path);
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  } catch { return "missing"; }
}

export class ConversationMonitor {
  private readonly panes = new Map<string, WatchedConversation>();
  private readonly salt = randomUUID();
  private timer?: ReturnType<typeof setInterval>;
  private snapshot: Promise<SessionSnapshot> | null = null;
  private stopped = false;

  constructor(
    private readonly changed: (paneId: string, signature: string) => void,
    private readonly codexHome?: string,
    private readonly devinDbPath?: string,
    private readonly opencodeDb?: string,
    private readonly hermesHome?: string,
    private readonly grokHome?: string,
    private readonly museData?: string,
  ) {}

  get size(): number { return this.panes.size; }

  watch(paneId: string, options?: { liveChat: boolean }): void {
    if (this.stopped) return;
    if (this.panes.has(paneId)) {
      if (options) this.setLiveChat({ paneId, liveChat: options.liveChat });
      return;
    }
    this.panes.set(paneId, { transcript: null, nextResolve: 0, resolving: false, liveChat: options?.liveChat ?? false });
    if (!this.timer) {
      this.timer = setInterval(() => this.poll(), STAT_INTERVAL_MS);
      this.timer.unref();
    }
    this.poll();
  }

  setLiveChat({ paneId, liveChat }: { paneId: string; liveChat: boolean }): void {
    const state = this.panes.get(paneId);
    if (!state || state.liveChat === liveChat) return;
    state.liveChat = liveChat;
    if (liveChat) state.nextResolve = 0;
  }

  unwatch(paneId: string): void {
    this.panes.delete(paneId);
    if (this.panes.size === 0) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  stop(): void {
    this.stopped = true;
    this.panes.clear();
    clearInterval(this.timer);
    this.timer = undefined;
  }

  private publish(paneId: string, state: WatchedConversation, observed: string): void {
    if (this.panes.get(paneId) !== state || observed === state.observed) return;
    state.observed = observed;
    const signature = createHash("sha256").update(`${this.salt}\0${paneId}\0${observed}`).digest("base64url").slice(0, 22);
    this.changed(paneId, signature);
  }

  private read(paneId: string, state: WatchedConversation): boolean {
    const transcript = state.transcript;
    if (transcript === null) {
      // Codex can switch modes while its chat still shows the greeting, before it writes a rollout.
      if (state.unavailable !== undefined) {
        const settings = servedStatus(paneId)?.settings;
        this.publish(paneId, state, settings === undefined ? state.unavailable : `${state.unavailable}\0${JSON.stringify(settings)}`);
      }
      return false;
    }
    if (transcript.source === "acp") {
      const history = coreAcp()?.forPane(paneId)?.client.history;
      if (!history || history.path !== transcript.path) { state.nextResolve = 0; return false; }
      this.publish(paneId, state, `${history.path}:${history.signature}`);
      return true;
    }
    const identity = fileIdentity(transcript.path);
    const database = transcript.source === "devin-transcript" || transcript.source === "opencode-transcript" || transcript.source === "hermes-transcript";
    const wal = database ? fileIdentity(`${transcript.path}-wal`) : "";
    const session = transcript.source === "hermes-transcript" ? transcript.sessionId : database ? transcript.session : "";
    const cwd = transcript.source === "devin-transcript" ? transcript.cwd : "";
    const catalog = transcript.source === "agy-transcript" ? agyDatabasePath(transcript.path) : null;
    const catalogIdentity = catalog === null ? "" : `${fileIdentity(catalog)}:${fileIdentity(`${catalog}-wal`)}`;
    // Settings-only changes do not touch the file. They still need to wake a chat using push
    // updates, but only for the thread this chat reads and not for every token-usage notification.
    const served = transcript.source === "codex-transcript" ? servedStatus(paneId) : null;
    const settings = served?.settings !== undefined && rolloutThread(transcript.path) === served.threadId.toLowerCase()
      ? JSON.stringify(served.settings) : "";
    const observed = `${transcript.source}\0${transcript.path}\0${session}\0${cwd}\0${identity}\0${wal}\0${catalogIdentity}\0${settings}`;
    if (identity === "missing" && observed !== state.observed) state.nextResolve = 0;
    this.publish(paneId, state, observed);
    return identity !== "missing";
  }

  private poll(): void {
    const now = Date.now();
    for (const [paneId, state] of this.panes) {
      this.read(paneId, state);
      if (!state.resolving && state.nextResolve <= now) void this.resolve(paneId, state);
    }
  }

  private async resolve(paneId: string, state: WatchedConversation): Promise<void> {
    state.resolving = true;
    let present = false;
    try {
      this.snapshot ??= sessionSnapshot().finally(() => { this.snapshot = null; });
      const snapshot = await this.snapshot;
      if (this.panes.get(paneId) !== state) return;
      const transcript = await paneTranscript(paneId, this.codexHome, snapshot, this.devinDbPath, this.opencodeDb, this.hermesHome, this.grokHome, this.museData);
      if (this.panes.get(paneId) !== state) return;
      state.transcript = transcript;
      delete state.unavailable;
      present = this.read(paneId, state);
    } catch (error) {
      if (this.panes.get(paneId) !== state) return;
      if (error instanceof ConversationUnavailable) {
        state.transcript = null;
        const pending = error instanceof ConversationNotStarted ? `:${error.sessionId}` : "";
        state.unavailable = `unavailable:${error.message}${pending}`;
        this.read(paneId, state);
      } else {
        // A transient herdr failure must not replace a known native file with scrollback.
        present = state.transcript !== null;
      }
    } finally {
      state.resolving = false;
      const source = state.transcript?.source;
      const followsLiveChat = state.liveChat && (!source || source === "claude-transcript" || source === "codex-transcript");
      const idleInterval = present ? RESOLVE_INTERVAL_MS : MISSING_RESOLVE_INTERVAL_MS;
      const interval = followsLiveChat ? LIVE_CHAT_RESOLVE_INTERVAL_MS : idleInterval;
      state.nextResolve = Date.now() + interval;
    }
  }
}
