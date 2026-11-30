/**
 * GET /api/pane/omo-tasks: an OmO pane's background tasks and workflows, or a Claude Code or
 * OpenCode pane's subagents, read through the trackers the server core owns. The dispatcher in index.ts runs the
 * access gate first.
 */
import { backgroundAgentDetail, type ClaudeSubagentStatus, within } from "./claude-subagents.ts";
import { scanClaudeTasks } from "./claude-task-scan.ts";
import { paneGet } from "./herdr/client.ts";
import { badRequest, jsonResponse, setRequestRoute } from "./http.ts";
import { processAlive, type OmoStatus } from "./omo-status.ts";
import { omoRuns, omoTasks } from "./omo-tasks.ts";
import type { OpencodeSubagentStatus } from "./opencode-subagents.ts";
import { codexTranscriptPath, paneCodexHome } from "./codex.ts";
import { codexBackgroundTasks, codexSessionOutput, paneCodexBackground } from "./codex-background.ts";
import { readTaskOutput, type OutputSlice } from "./background-output.ts";
import { paneClaudeTempFolder } from "./file-routes.ts";
import { resolveAgent } from "./pane-context.ts";
import type { OmoTask } from "../shared/tasks.ts";

const PREVIEW_BYTES = 2 * 1024;
const PREVIEW_LINES = 5;
const MAX_PREVIEWS = 20;

/** The rollout of the Codex session a pane runs now, null for a pane that runs none. */
export async function codexPaneRollout(paneId: string): Promise<string | null> {
  const pane = await paneGet(paneId);
  const cwd = pane.foreground_cwd ?? pane.cwd;
  if (resolveAgent(pane).agent !== "codex" || !cwd) return null;
  return await codexTranscriptPath(paneId, cwd, await paneCodexHome(paneId));
}

/** GET /api/pane/background-output's read of a Codex pane's exec session. */
export async function codexPaneOutput(paneId: string, taskId: string, from: number | null): Promise<OutputSlice | null> {
  const state = await paneCodexBackground({ paneId, locate: codexPaneRollout });
  return state === null ? null : codexSessionOutput(state, taskId, from);
}

/** The core's own trackers: the route reads them and never makes its own. */
export type TaskTrackers = {
  omo: Pick<OmoStatus, "sessionOf"> & Partial<Pick<OmoStatus, "jobsOf">>;
  claudeAgents: Pick<ClaudeSubagentStatus, "sessionOf" | "ensure">;
  opencodeAgents: Pick<OpencodeSubagentStatus, "sessionOf" | "ensure" | "tasksOf" | "beginRead">;
};

/** The answer for the background tasks route, or null when the path is not it. */
export async function handleTasksRequest(request: Request, url: URL, pathname: string, { omo, claudeAgents, opencodeAgents }: TaskTrackers): Promise<Response | null> {
  if (pathname === "/api/pane/omo-tasks") {
    setRequestRoute(pathname);
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    const paneId = url.searchParams.get("pane_id");
    if (!paneId) return badRequest("missing_pane_id", "pane_id query parameter is required");
    const preview = url.searchParams.get("preview") === "1";
    // server_time: the browser's clock can differ from this PC's, and the list says how long tasks ran
    const server_time = new Date().toISOString();
    // a Claude pane's subagents, read from its session's files; nothing for any other pane.
    // Its transcript is found here if the background lookup has not got to it yet
    // (for a second at most: a slow herdr answers with what is known, and the next ask has the rest)
    // An unknown pane costs a fresh herdr lookup too; the client bounds its discovery retries.
    if (omo.sessionOf(paneId) === null && claudeAgents.sessionOf(paneId) === null && opencodeAgents.sessionOf(paneId) === null) {
      await within(1000, (async () => {
        // numbered as it begins: a snapshot read since is newer than what this lookup answers
        const begun = opencodeAgents.beginRead();
        const pane = await paneGet(paneId);
        opencodeAgents.ensure(pane, begun);
        await claudeAgents.ensure(pane);
      })());
    }
    // A pane's list is read while the event loop goes on, and the pane may come to run another session,
    // OmO or Claude Code meanwhile: what it runs is told again after the read, and a list is given only for that
    for (let tries = 0; tries < 3; tries++) {
      const session = omo.sessionOf(paneId);
      if (session !== null) {
        // OmO's task children first, then the commands, monitors and cells its transcript tells of
        const tasks = [...omoTasks(session.cwd, session.sessionId, processAlive), ...(omo.jobsOf?.(paneId) ?? [])];
        const running = tasks.filter((task) => task.status === "running");
        return jsonResponse({ tasks: [...running, ...tasks.filter((task) => task.status !== "running")], runs: omoRuns(session.cwd, session.sessionId), server_time });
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
      // the session the list is of (the one asked about, when there is no list to give)
      const bound = read?.read ?? opencode;
      const current = opencodeAgents.sessionOf(paneId);
      const same = current !== null && current.path === bound.path && current.session === bound.session && current.live === bound.live;
      if (same && omo.sessionOf(paneId) === null && (current.live || claudeAgents.sessionOf(paneId)?.live !== true)) {
        return jsonResponse({ tasks: read?.tasks ?? [], runs: [], server_time, ...(read !== null && read.unlisted > 0 ? { more_running: read.unlisted } : {}) });
      }
    }
    // a pane that kept moving: nothing is told for sure; the client asks again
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
