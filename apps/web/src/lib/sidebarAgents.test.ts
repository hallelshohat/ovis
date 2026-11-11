import { describe, expect, it } from "bun:test";
import type { AgentInfo, HerdrPane, SessionSnapshot, TabInfo, WorkspaceInfo } from "../../../../packages/protocol/protocol.ts";
import { rollupAgentStatus, sidebarAgents } from "./sidebarAgents.ts";
import { shownStatus } from "./sidebarOrder.ts";

function workspace(id: string): WorkspaceInfo {
  return { workspace_id: id, active_tab_id: `${id}:t1`, label: id, number: 1, tab_count: 1, pane_count: 1, focused: false, agent_status: "idle" };
}

function tab(id: string, workspaceId: string): TabInfo {
  return { tab_id: id, workspace_id: workspaceId, label: id, number: 1, pane_count: 1, focused: false, agent_status: "idle" };
}

function pane(id: string, overrides: Partial<HerdrPane> = {}): HerdrPane {
  return { pane_id: id, workspace_id: "w1", tab_id: "w1:t1", terminal_id: `${id}:term`, revision: 1, focused: false, agent_status: "idle", ...overrides };
}

function agent(pane: HerdrPane, overrides: Partial<AgentInfo> = {}): AgentInfo {
  return { ...pane, ...overrides };
}

function snapshot(panes: HerdrPane[], agents: AgentInfo[] = []): SessionSnapshot {
  return { protocol: 22, version: "test", workspaces: [workspace("w1")], tabs: [tab("w1:t1", "w1")], layouts: [], panes, agents };
}

describe("rollupAgentStatus", () => {
  it("counts every agent pane but ignores ordinary shells when agents are present", () => {
    const codex = pane("codex", { agent: "codex", agent_status: "working" });
    const claude = pane("claude", { agent: "claude", agent_status: "done" });
    const shell = pane("shell");
    const current = snapshot([codex, claude, shell]);
    const agentRows = sidebarAgents(current);
    expect(rollupAgentStatus({ panes: current.panes, agentRows })).toBe("working");
    codex.agent_status = "done";
    expect(rollupAgentStatus({ panes: current.panes, agentRows })).toBe("done");
    shell.agent_status = "working";
    expect(rollupAgentStatus({ panes: current.panes, agentRows })).toBe("done");
  });

  it("uses current pane states, including agents identified only by the roster", () => {
    const named = pane("named", { agent_status: "working" });
    const completed = pane("completed", { agent: "claude", agent_status: "done" });
    const current = snapshot([named, completed], [agent(named, { name: "reviewer", agent_status: "done" })]);
    const agentRows = sidebarAgents(current);
    expect(rollupAgentStatus({ panes: current.panes, agentRows })).toBe("working");
    expect(rollupAgentStatus({ panes: [completed], agentRows })).toBe("done");
  });

  it("keeps background waits and acknowledged finishes from showing done", () => {
    const waiting = pane("waiting", { agent: "codex", agent_status: "done", background_wait: true });
    const completed = pane("completed", { agent: "claude", agent_status: "done", finish_id: 5 });
    const current = snapshot([waiting, completed]);
    const agentRows = sidebarAgents(current);
    expect(rollupAgentStatus({ panes: current.panes, agentRows })).toBe("waiting");
    expect(rollupAgentStatus({ panes: [completed], agentRows, statusOf: (pane) => shownStatus(pane, { completed: 5 }) })).toBe("idle");
  });

  it("keeps an unread sibling's finish until every completed agent has been acknowledged", () => {
    const claude = pane("claude", { agent: "claude", agent_status: "done", finish_id: 201 });
    const codex = pane("codex", { agent: "codex", agent_status: "done", finish_id: 202 });
    const current = snapshot([claude, codex]);
    const agentRows = sidebarAgents(current);
    const seen = { claude: 201, codex: 0 };
    const statusOf = (pane: HerdrPane) => shownStatus(pane, seen);
    expect(statusOf(claude)).toBe("idle");
    expect(statusOf(codex)).toBe("done");
    expect(rollupAgentStatus({ panes: current.panes, agentRows, statusOf })).toBe("done");
    expect(rollupAgentStatus({ panes: [codex, claude], agentRows, statusOf })).toBe("done");
    seen.codex = 202;
    expect(rollupAgentStatus({ panes: current.panes, agentRows, statusOf })).toBe("idle");
    codex.finish_id = 203;
    expect(rollupAgentStatus({ panes: current.panes, agentRows, statusOf })).toBe("done");
    claude.agent_status = "idle";
    expect(rollupAgentStatus({ panes: current.panes, agentRows, statusOf })).toBe("idle");
    claude.agent_status = "working";
    expect(rollupAgentStatus({ panes: current.panes, agentRows, statusOf })).toBe("working");
  });

  it("falls back to pane status for shell-only groups and unknown for an empty group", () => {
    expect(rollupAgentStatus({ panes: [pane("shell")], agentRows: [] })).toBe("idle");
    expect(rollupAgentStatus({ panes: [pane("shell", { agent_status: "working" })], agentRows: [] })).toBe("working");
    expect(rollupAgentStatus({ panes: [], agentRows: [] })).toBe("unknown");
  });
});
