import { backgroundAgentDetail } from "../agents/claude/claude-subagent-detail.ts";
import { paneClaudeTempFolder } from "./file-routes.ts";
import type { OmoTask } from "../../../packages/protocol/tasks.ts";
const PREVIEW_BYTES = 2 * 1024;
const PREVIEW_LINES = 5;
const MAX_PREVIEWS = 20;

/**
 * GET /api/pane/omo-tasks: the background tasks and workflows of the agent in the pane,
 * through the trackers the server core owns. The dispatcher runs the access gate first.
 */
import type { ClaudeSubagentStatus } from "../agents/claude/claude-subagent-status.ts";
import { within } from "../agents/claude/claude-subagents.ts";
import { scanClaudeTasks } from "../agents/claude/claude-task-scan.ts";
import { paneGet } from "../herdr/client.ts";
import { badRequest, jsonResponse, setRequestRoute } from "../platform/http.ts";
import { processAlive } from "../agents/omo/omo-status.ts";
import type { OmoStatus } from "../agents/common/line-status.ts";
import { omoRuns, omoTasks } from "../agents/omo/omo-tasks.ts";
import type { OpencodeSubagentStatus } from "../agents/opencode/opencode-subagents.ts";
import type { AgentTaskStatus } from "../panes/agent-tasks.ts";
import { isTaskAgent } from "../../../packages/protocol/task-agents.ts";

import { codexTranscriptPath, paneCodexHome } from "../agents/codex/codex.ts";
import { codexBackgroundTasks, codexSessionOutput, paneCodexBackground } from "../codex-background.ts";
import { readTaskOutput, type OutputSlice } from "../background-output.ts";
import { resolveAgent } from "../agents/common/pane-context.ts";

/** The rollout of the Codex session a pane runs now, null for a pane that runs none. */
export async function codexPaneRollout(paneId: string): Promise<string | null> {
  const pane = await paneGet(paneId);
  const cwd = pane.foreground_cwd ?? pane.cwd;
  if (resolveAgent(pane).agent !== "codex" || !cwd) return null;
  return (await codexTranscriptPath(paneId, cwd, await paneCodexHome(paneId)))?.path ?? null;
}

/** GET /api/pane/background-output's read of a Codex pane's exec session. */
export async function codexPaneOutput(paneId: string, taskId: string, from: number | null): Promise<OutputSlice | null> {
  const state = await paneCodexBackground({ paneId, locate: codexPaneRollout });
  return state === null ? null : codexSessionOutput(state, taskId, from);
}

export type TaskTrackers = {
  omo: Pick<OmoStatus, "sessionOf"> & Partial<Pick<OmoStatus, "jobsOf">>;
  claudeAgents: Pick<ClaudeSubagentStatus, "sessionOf" | "ensure">;
  opencodeAgents: Pick<OpencodeSubagentStatus, "sessionOf" | "ensure" | "tasksOf" | "beginRead">;
  taskAgents?: Pick<AgentTaskStatus, "track"> & Partial<Pick<AgentTaskStatus, "tasksOf" | "piTasksOf">>;
  gjc?: Pick<OmoStatus, "runs" | "detachedOf">;
};

export async function handleTasksRequest(request: Request, url: URL, pathname: string, { omo, claudeAgents, opencodeAgents, taskAgents, gjc }: TaskTrackers): Promise<Response | null> {
  if (pathname === "/api/pane/omo-tasks") {
    setRequestRoute(pathname);
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    const paneId = url.searchParams.get("pane_id");
    if (!paneId) return badRequest("missing_pane_id", "pane_id query parameter is required");
    const preview = url.searchParams.get("preview") === "1";
    // server_time: the browser's clock can differ from this PC's, and the list says how long tasks ran
    const server_time = new Date().toISOString();
    // A cached task list can outlive its agent in the pane. Unless a native
    // tracker already knows the live session, ask herdr before consulting it.
    let reported: string | null | undefined;
    if (omo.sessionOf(paneId) === null && claudeAgents.sessionOf(paneId)?.live !== true && opencodeAgents.sessionOf(paneId)?.live !== true) {
      await within(1000, (async () => {
        const begun = opencodeAgents.beginRead();
        const pane = await paneGet(paneId);
        reported = pane.agent;
        opencodeAgents.ensure(pane, begun);
        await claudeAgents.ensure(pane);
        if (isTaskAgent(pane.agent)) await taskAgents?.track(pane);
      })());
    }
    for (let tries = 0; tries < 3; tries++) {
      const session = omo.sessionOf(paneId);
      if (session !== null) {
        const tasks = [...omoTasks(session.cwd, session.sessionId, processAlive), ...(omo.jobsOf?.(paneId) ?? [])];
        const running = tasks.filter((task) => task.status === "running");
        return jsonResponse({ tasks: [...running, ...tasks.filter((task) => task.status !== "running")], runs: omoRuns(session.cwd, session.sessionId), server_time });
      }
      if (claudeAgents.sessionOf(paneId)?.live !== true && opencodeAgents.sessionOf(paneId)?.live !== true) {
        // herdr named no agent in time (slow or failed): what the trackers hold answers, as a slow herdr's always has
        if ((reported === "gjc" || reported === undefined) && gjc?.runs(paneId)) return jsonResponse({ tasks: gjc.detachedOf(paneId), runs: [], server_time });
        const held = reported === undefined ? taskAgents?.tasksOf?.(paneId) ?? null : null;
        if (held !== null) return jsonResponse({ tasks: held, runs: [], server_time });
        if (isTaskAgent(reported)) {
          const tasks = taskAgents?.tasksOf?.(paneId, reported) ?? (reported === "pi" ? taskAgents?.piTasksOf?.(paneId) : null);
          return jsonResponse({ tasks: tasks ?? [], runs: [], server_time });
        }
      }
      // an OpenCode pane's subagents are its child sessions; of a pane that ran both, the one it runs now
      const opencode = opencodeAgents.sessionOf(paneId);
      if (opencode === null || (!opencode.live && claudeAgents.sessionOf(paneId)?.live === true)) {
        const claude = claudeAgents.sessionOf(paneId);
        if (claude === null || (preview && !claude.live)) {
          // a Codex pane's background terminals, from its rollout: it runs only while the pane runs that session
          const codex = await paneCodexBackground({ paneId, locate: codexPaneRollout, fresh: preview });
          const tasks = codex === null ? [] : codexBackgroundTasks(codex, true);
          return jsonResponse({ tasks: preview && codex ? withPreviews({ tasks, read: (task) => codexSessionOutput(codex, task.id, null)?.text }) : tasks, runs: [], server_time });
        }
        const scanned = await scanClaudeTasks(claude, request.signal);
        const tasks = preview ? await claudePreviews({ paneId, tasks: scanned, session: claude }) : scanned;
        const current = claudeAgents.sessionOf(paneId);
        const codeNow = opencodeAgents.sessionOf(paneId);
        const same = current !== null && current.path === claude.path && current.live === claude.live
          && current.startedAt === claude.startedAt && current.read === claude.read;
        if (same && omo.sessionOf(paneId) === null && (codeNow === null || (!codeNow.live && current.live))) {
          return jsonResponse({ tasks, runs: [], server_time });
        }
        continue;
      }
      const read = await opencodeAgents.tasksOf(paneId);
      const bound = read?.read ?? opencode;
      const current = opencodeAgents.sessionOf(paneId);
      const same = current !== null && current.path === bound.path && current.session === bound.session && current.live === bound.live;
      if (same && omo.sessionOf(paneId) === null && (current.live || claudeAgents.sessionOf(paneId)?.live !== true)) {
        return jsonResponse({ tasks: read?.tasks ?? [], runs: [], server_time, ...(read !== null && read.unlisted > 0 ? { more_running: read.unlisted } : {}) });
      }
    }
    return jsonResponse({ tasks: [], runs: [], server_time });
  }
  return null;
}

async function claudePreviews({ paneId, tasks, session }: {
  paneId: string; tasks: OmoTask[]; session: { path: string; startedAt: number | null };
}): Promise<OmoTask[]> {
  const hasOutput = tasks.slice(0, MAX_PREVIEWS).some((task) => task.detail_kind === "output");
  const folder = hasOutput ? await paneClaudeTempFolder({ paneId, expected: session }) : null;
  return withPreviews({ tasks, read: (task) => {
    if (task.detail_kind === "output" && folder !== null) return readTaskOutput(folder, task.id, null, PREVIEW_BYTES).text;
    if (task.detail_kind !== "claude-subagent") return undefined;
    const result = backgroundAgentDetail(session.path, task.id);
    if ("detail" in result) return result.detail.events.filter((event) => event.kind === "text").map((event) => event.text).join("\n");
    return undefined;
  } });
}

function withPreviews({ tasks, read }: { tasks: OmoTask[]; read: (task: OmoTask) => string | undefined }): OmoTask[] {
  return tasks.map((task, index) => {
    if (index >= MAX_PREVIEWS) return task;
    const text = read(task)?.trimEnd();
    if (!text) return task;
    const bytes = Buffer.from(text, "utf8");
    let start = Math.max(0, bytes.length - PREVIEW_BYTES);
    while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
    return { ...task, output_tail: bytes.toString("utf8", start).split(/\r?\n/).slice(-PREVIEW_LINES).join("\n") };
  });
}
