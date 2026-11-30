import { useState } from "react";
import { createRoot } from "react-dom/client";
import type { ChatStreamEvent } from "../shared/chat.ts";
import type { ConversationTurn } from "../shared/protocol.ts";
import type { ChatActions } from "../src/chat/Composer.tsx";
import { ChatSurface } from "../src/chat/ChatSurface.tsx";
import { createChatStore } from "../src/chat/store.ts";
import { OpenFileContext } from "../src/lib/filePaths.ts";
import { SettingsProvider } from "../src/lib/settings.ts";
import "../src/styles.css";

const FIRST_PAGE = 24;
const COLD_DELAY = Number(new URLSearchParams(location.search).get("coldDelay") ?? 0);
const turns: ConversationTurn[] = Array.from({ length: 5_000 }, (_, index) => ({
  role: index % 2 === 0 ? "user" : "assistant",
  ts: new Date(Date.UTC(2026, 0, 2, 0, 0, index)).toISOString(),
  parts: index % 13 === 0
    ? [{ kind: "tool", name: "Edit file", input: "config.ts", output: "@@ -1 +1 @@\n-old\n+new", summary: "Update cache settings" }]
    : [{ kind: "text", text: index % 4 === 0 ? `Message ${index}: review the change.\n\n- Check startup\n- Check relinks` : `Message ${index}: the focused checks passed.` }],
}));
const sampleTail: ConversationTurn[] = [
  { role: "user", ts: "2026-01-02T10:42:00Z", parts: [
    { kind: "text", text: "When a task resumes, open the conversation linked to its current agent. Add a regression for the stale link." },
  ] },
  { role: "assistant", ts: "2026-01-02T10:42:01Z", parts: [
    { kind: "tool", name: "Read", summary: "Chat configuration", input: "", output: "" },
    { kind: "text", phase: "commentary", text: "The board had already switched panes while Chat was still using the old session. I’ll verify the pane and terminal before opening the transcript." },
    { kind: "thinking", text: "A pane can outlive the session that originally ran in it." },
    { kind: "tool", name: "Edited", summary: "server/chat-space.ts", input: "", output: "@@ -41 +41,2 @@\n-return openConversation(previousPane);\n+const pane = await verifyBoardLink(task.link);\n+return openConversation(pane);" },
    { kind: "tool", name: "Ran", summary: "bun test server/chat-space.test.ts", input: "bun test server/chat-space.test.ts", output: "Assertion failed", state: "error", duration_ms: 2000 },
    { kind: "tool", name: "Interrupted command", summary: "git status", input: "git status", output: "", state: "pending" },
    { kind: "text", phase: "commentary", text: "Checking the active link again." },
    { kind: "tool", name: "Ran", summary: "Verify board link", input: "", output: "" },
    { kind: "text", text: "The regression passes in [chat-space.ts](server/chat-space.ts:42). I’m checking that the resolver also handles a relink while both panes are open." },
  ] },
  { role: "user", ts: "2026-01-02T10:44:00Z", input_kind: "steering", parts: [
    { kind: "text", text: "Also cover a Codex restart in the same pane." },
  ] },
  { role: "assistant", ts: "2026-01-02T10:44:01Z", parts: [
    { kind: "text", phase: "final_answer", text: "I’ll keep the pane open, restart Codex, and assert that the next read uses the new session." },
  ] },
];
const userNotices: ConversationTurn[] = [
  { role: "user", ts: null, parts: [{ kind: "notice", text: "Stopped" }] },
  { role: "user", ts: null, parts: [{ kind: "notice", text: "Background task completed" }] },
  { role: "user", ts: null, parts: [{ kind: "notice", text: "Peer message received" }] },
  { role: "user", ts: null, parts: [{ kind: "notice", text: "Local command output" }] },
  { role: "user", ts: null, parts: [{ kind: "compact", text: "Earlier work was summarized." }] },
  { role: "user", ts: null, parts: [{ kind: "text", text: "Apply the chat skill" },
    { kind: "skill", skill: { name: "chat-review", path: ".agents/skills/chat-review/SKILL.md", status: "loaded", evidence: "instructions" } }] },
];
turns.splice(-sampleTail.length, sampleTail.length, ...sampleTail);
let broadcast: ((event: ChatStreamEvent) => void) | undefined;
let active = "";
let revision = 0;
let visibleTurns: ConversationTurn[] = [];
const liveStepTs = "2026-01-02T10:45:00Z";
const store = createChatStore({
  connect: ({ key, onEvent }) => {
    broadcast = onEvent;
    active = key.workspaceId;
    revision = 0;
    const timer = setTimeout(() => {
      onEvent({ kind: "binding", space: {
        status: "bound", paneId: active, binding: active, agent: active === "one" ? "codex" : "claude", workspaceId: active,
        title: active === "one" ? "Fix stale session links" : "Refine phone navigation", board: "Working", progress: "Running tests", recentAt: 1, working: true,
      } });
      publish(turns.slice(-FIRST_PAGE));
    }, COLD_DELAY);
    return () => { clearTimeout(timer); broadcast = undefined; };
  },
  read: async () => ({ reason: "unavailable" }),
});

function publish(messages: ConversationTurn[]): void {
  visibleTurns = messages;
  broadcast?.({ kind: "page", binding: active, revision: ++revision,
    page: { source: active === "one" ? "codex-transcript" : "claude-transcript", history_id: active, turns: messages, cursor: null } });
}

function publishLiveStep(state: "starting" | "running" | "finished" | "native"): void {
  const tool = { kind: "tool", name: "Bash", summary: "bun test current", input: "bun test current", call_id: "live-check" } as const;
  const before = visibleTurns.at(-1)?.ts === liveStepTs ? visibleTurns.slice(0, -1) : visibleTurns;
  const finished = state === "finished" || state === "native";
  publish([...before, { role: "assistant", ts: liveStepTs, turn_complete: finished, parts: [
    { kind: "text", text: "First, I’ll check the bindings." },
    { kind: "tool", name: "Read", summary: "Inspect bindings", input: "", output: "", state: "ok" },
    ...(state === "native" ? [] : [{ kind: "tool", name: "Read", summary: "bindings.ts", input: "", output: "", native_wrapper: true } as const]),
    ...(state === "starting" ? [] : [
      { kind: "text", text: "The bindings are ready. I’m running the project checks." } as const,
      { ...tool, output: finished ? "Passed\n" + "A longer final result\n".repeat(16) : "Checking the selected space", state: finished ? "ok" : "pending" } as const,
    ]),
    ...(finished ? [{ kind: "text", phase: "final_answer", text: "The project checks passed." } as const] : []),
  ] }]);
}

const actions: ChatActions = {
  send: async ({ text, steer }) => {
    if (steer && text.startsWith("Held test")) return {
      ok: true, pending: { id: text, request_id: 1, text, state: "held", created_at: new Date().toISOString(),
        error: { code: "pending_wait", message: "The turn ended." } },
    };
    const binding = active;
    const base = visibleTurns;
    const user: ConversationTurn = { role: "user", ts: new Date().toISOString(), parts: [{ kind: "text", text }], input_kind: "steering" };
    const first = "The restart check passes. ";
    const final = first + "The conversation now opens from the current session.";
    const replyAt = new Date().toISOString();
    const assistant = (message: string): ConversationTurn => ({ role: "assistant", ts: replyAt, parts: [{ kind: "text", phase: "final_answer", text: message }] });
    setTimeout(() => {
      if (active === binding) publish([...base, user, assistant(first)]);
    }, 220);
    setTimeout(() => {
      if (active === binding) publish([...base, user, assistant(final)]);
    }, 550);
    return { ok: true };
  },
  resolveHeld: async ({ action, pendingId, generation }) => {
    if (action === "steer") {
      if (generation === 1) return { ok: false, code: "agent_blocked", message: "The agent is busy." };
      publish([...visibleTurns, { role: "user", ts: new Date().toISOString(), parts: [{ kind: "text", text: pendingId }] }]);
    }
    return { ok: true };
  },
  interrupt: () => true,
};

function Fixture() {
  const [workspace, setWorkspace] = useState("one");
  return <SettingsProvider><div style={{ display: "flex", flexDirection: "column", height: "100dvh" }}>
    <nav aria-label="Spaces" style={{ display: "flex", gap: 8, padding: 8 }}>
      <button type="button" onClick={() => setWorkspace("one")}>Space one</button>
      <button type="button" onClick={() => setWorkspace("two")}>Space two</button>
      <button type="button" onClick={() => publish(turns)}>Use 5,000 messages</button>
      <button type="button" onClick={() => publishLiveStep("starting")}>Inspect bindings</button>
      <button type="button" onClick={() => publishLiveStep("running")}>Start check</button>
      <button type="button" onClick={() => publishLiveStep("finished")}>Finish check</button>
      <button type="button" onClick={() => publishLiveStep("native")}>Hide wrapper</button>
      <button type="button" onClick={() => publish(userNotices)}>Show user notices</button>
    </nav>
    <OpenFileContext.Provider value={ignoreFile}>
      <ChatSurface machineId="local" workspaceId={workspace} enabled store={store} actions={actions} />
    </OpenFileContext.Provider>
  </div></SettingsProvider>;
}

function ignoreFile(): void {}

const root = document.getElementById("root");
if (root) createRoot(root).render(<Fixture />);
