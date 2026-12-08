import { describe, expect, test } from "bun:test";
import type { SessionSnapshot } from "../../packages/protocol/protocol.ts";
import { resolveChatSpace } from "./chat-space.ts";

const workspaces: SessionSnapshot["workspaces"] = [{
  workspace_id: "w", number: 1, label: "Workspace", focused: true, active_tab_id: "t", agent_status: "working", tab_count: 1, pane_count: 2,
  tokens: { board: "Working", progress: "Testing" },
}];
const panes: SessionSnapshot["panes"] = [
  { pane_id: "p1", workspace_id: "w", tab_id: "t", terminal_id: "t1", focused: true, revision: 1, agent_status: "idle", agent: "claude" },
  { pane_id: "p2", workspace_id: "w", tab_id: "t", terminal_id: "t2", focused: false, revision: 1, agent_status: "working", agent: "codex" },
];
const snapshot = { workspaces, panes, agents: [] };
const link = { taskId: "repo/12", workspaceId: "w", paneId: "p2", terminalId: "t2", session: "session-a", activeAt: 10 };

describe("resolveChatSpace", () => {
  test("uses the board link even when another pane has focus", () => {
    expect(resolveChatSpace({ workspaceId: "w", snapshot, boardLinks: [link] })).toMatchObject({
      status: "bound", paneId: "p2", agent: "codex", board: "Working", progress: "Testing",
    });
  });

  test("retires the binding when the board resumes in the same pane", () => {
    const first = resolveChatSpace({ workspaceId: "w", snapshot, boardLinks: [link] });
    const resumed = resolveChatSpace({ workspaceId: "w", snapshot, boardLinks: [{ ...link, session: "session-b" }] });
    expect(first.status).toBe("bound");
    expect(resumed.status).toBe("bound");
    expect(resumed).not.toEqual(first);
  });

  test("refuses ambiguous or stale links rather than picking the focused sibling", () => {
    expect(resolveChatSpace({ workspaceId: "w", snapshot, boardLinks: [link, { ...link, taskId: "repo/13" }] })).toMatchObject({ status: "link_changed" });
    expect(resolveChatSpace({ workspaceId: "w", snapshot, boardLinks: [{ ...link, terminalId: "stale" }] })).toMatchObject({ status: "link_changed" });
    expect(resolveChatSpace({ workspaceId: "w", snapshot, boardLinks: [] })).toMatchObject({ status: "link_changed" });
  });

  test("validates an explicitly opened pane against the workspace", () => {
    expect(resolveChatSpace({ workspaceId: "w", paneId: "foreign", snapshot, boardLinks: [link] })).toMatchObject({ status: "link_changed" });
    expect(resolveChatSpace({ workspaceId: "w", paneId: "p1", snapshot, boardLinks: [link] })).toMatchObject({ status: "bound", paneId: "p1" });
  });
});
