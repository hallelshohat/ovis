import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as herdr from "./herdr/client.ts";
import { HerdrError } from "./herdr/client.ts";
import { createServer } from "./index.ts";
import * as files from "./file-routes.ts";
import * as codex from "./codex.ts";
import type { HerdrPane } from "../shared/protocol.ts";
import { handleTasksRequest, type TaskTrackers } from "./tasks-routes.ts";
import { file } from "./session-plan.fixture.ts";

describe("GET /api/pane/omo-tasks", () => {
  let server: ReturnType<typeof createServer>;
  let stateDir: string;
  const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
  const error = async (response: Response) => [response.status, ((await response.json()) as { error: { code: string } }).error.code];

  beforeAll(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ovis-tasks-route-"));
    server = createServer({ port: 0, hostname: "127.0.0.1", stateDir, token: "", machines: false, sidecar: false });
  });
  afterAll(() => {
    server.stop();
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("wants GET and a pane", async () => {
    expect(await error(await fetch(url("/api/pane/omo-tasks?pane_id=w1:p1"), { method: "POST", headers: { origin: url("") } }))).toEqual([400, "method_not_allowed"]);
    expect(await error(await fetch(url("/api/pane/omo-tasks")))).toEqual([400, "missing_pane_id"]);
  });

  it("answers no tasks and no runs, on this PC's clock, for a pane that runs neither OmO nor Claude Code", async () => {
    const get = spyOn(herdr, "paneGet").mockImplementation(async (paneId) => { throw new HerdrError("pane_not_found", `pane ${paneId} not found`); });
    try {
      const response = await fetch(url("/api/pane/omo-tasks?pane_id=w9:p9"));
      expect(response.status).toBe(200);
      const body = await response.json() as { tasks: unknown[]; runs: unknown[]; server_time: string };
      expect(body.tasks).toEqual([]);
      expect(body.runs).toEqual([]);
      expect(Number.isFinite(Date.parse(body.server_time))).toBe(true);
      expect(get).toHaveBeenCalledWith("w9:p9");
    } finally {
      get.mockRestore();
    }
  });

  it("answers what is known when herdr does not answer the pane lookup", async () => {
    let answer: () => void = () => undefined;
    const get = spyOn(herdr, "paneGet").mockImplementation(() => new Promise((_resolve, reject) => { answer = () => reject(new HerdrError("timeout", "herdr did not answer")); }));
    try {
      const response = await fetch(url("/api/pane/omo-tasks?pane_id=w9:p8"));
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ tasks: [], runs: [] });
    } finally {
      answer();
      get.mockRestore();
    }
  });
});

describe("handleTasksRequest with an OmO session", () => {
  it("answers the session's tasks and workflows from its records on this PC's clock, and asks the subagent trackers nothing", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "ovis-tasks-omo-"));
    try {
      const dir = join(cwd, ".omo", "senpi-task", "tasks");
      mkdirSync(dir, { recursive: true });
      const started = new Date(Date.now() - 60_000).toISOString();
      writeFileSync(join(dir, "st_1.json"), JSON.stringify({ task_id: "st_1", parent_session_id: "session-1", host_pid: process.pid, status: "running", task_summary: "index the repo", started_at: started }));
      const runs = join(cwd, ".omo", "senpi-task", "dag", "runs");
      mkdirSync(runs, { recursive: true });
      writeFileSync(join(runs, "dag_1.json"), JSON.stringify({ runId: "dag_1", parentSessionId: "session-1", name: "Bug-fix round", status: "running", nodes: [] }));
      const claudeAgents = { sessionOf: () => { throw new Error("not asked"); }, ensure: async () => { throw new Error("not asked"); } };
      const opencodeAgents = { sessionOf: () => { throw new Error("not asked"); }, ensure: () => { throw new Error("not asked"); }, tasksOf: () => { throw new Error("not asked"); }, beginRead: () => { throw new Error("not asked"); } };
      const response = await handleTasksRequest(new Request("http://localhost/api/pane/omo-tasks?pane_id=w1:p1"), new URL("http://localhost/api/pane/omo-tasks?pane_id=w1:p1"), "/api/pane/omo-tasks", { omo: { sessionOf: (paneId) => paneId === "w1:p1" ? { cwd, sessionId: "session-1" } : null }, claudeAgents, opencodeAgents });
      expect(response?.status).toBe(200);
      const body = await response!.json() as { tasks: { id: string; title: string; status: string }[]; runs: { id: string; name: string; status: string }[]; server_time: string };
      expect(body.tasks.map((task) => [task.id, task.title, task.status])).toEqual([["st_1", "index the repo", "running"]]);
      expect(body.runs.map((run) => [run.id, run.name, run.status])).toEqual([["dag_1", "Bug-fix round", "running"]]);
      expect(Number.isFinite(Date.parse(body.server_time))).toBe(true);
      expect(await handleTasksRequest(new Request("http://localhost/api/pane/plan"), new URL("http://localhost/api/pane/plan"), "/api/pane/plan", { omo: { sessionOf: () => null }, claudeAgents, opencodeAgents })).toBeNull();
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("background job previews", () => {
  it("returns the Codex terminal output and resolves its active rollout again for a preview", async () => {
    const rollout = file("codex-jobs.jsonl");
    const stamp = new Date().toISOString();
    rollout.add({ timestamp: stamp, type: "response_item", payload: { type: "function_call", name: "exec_command", call_id: "run", arguments: JSON.stringify({ cmd: "bun run check" }) } });
    rollout.add({ timestamp: stamp, type: "response_item", payload: { type: "function_call_output", call_id: "run", output: "Process running with session ID 42\nOutput:\nStarted\n" } });
    const pane: HerdrPane = { pane_id: "codex-preview", workspace_id: "w1", tab_id: "t1", terminal_id: "term1", agent: "codex", agent_status: "idle", cwd: tmpdir(), focused: false, revision: 0 };
    const get = spyOn(herdr, "paneGet").mockResolvedValue(pane);
    const home = spyOn(codex, "paneCodexHome").mockResolvedValue(tmpdir());
    const locate = spyOn(codex, "codexTranscriptPath").mockResolvedValue(rollout.path);
    const trackers: TaskTrackers = {
      omo: { sessionOf: () => null },
      claudeAgents: { sessionOf: () => null, ensure: async () => {} },
      opencodeAgents: { sessionOf: () => null, ensure: () => false, tasksOf: async () => null, beginRead: () => 0 },
    };
    const request = new URL("http://localhost/api/pane/omo-tasks?pane_id=codex-preview&preview=1");
    const list = async () => (await handleTasksRequest(new Request(request), request, request.pathname, trackers))?.json();
    try {
      expect(await list()).toMatchObject({ tasks: [{ title: "bun run check", status: "running", output_tail: "Started" }] });
      locate.mockResolvedValue(null);
      expect(await list()).toMatchObject({ tasks: [] });
    } finally {
      locate.mockRestore();
      home.mockRestore();
      get.mockRestore();
    }
  });

  it("returns bounded Claude output only on request and drops it when the session changes", async () => {
    const transcript = file("claude-jobs.jsonl");
    const now = new Date().toISOString();
    for (const id of ["shell1", "shell2"]) {
      transcript.add({ type: "assistant", timestamp: now, message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", id, input: { command: "echo build", run_in_background: true } }] } });
      transcript.add({ type: "user", timestamp: now, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "started" }] }, toolUseResult: { backgroundTaskId: id } });
    }
    const folder = mkdtempSync(join(tmpdir(), "ovis-job-preview-"));
    mkdirSync(join(folder, "tasks"));
    writeFileSync(join(folder, "tasks", "shell1.output"), `${"a".repeat(4096)}\nold\none\ntwo\nthree\nfour\nfive\n`);
    let session: ReturnType<TaskTrackers["claudeAgents"]["sessionOf"]> = { path: transcript.path, live: true, startedAt: null };
    const output = spyOn(files, "paneClaudeTempFolder").mockResolvedValue(folder);
    const trackers: TaskTrackers = {
      omo: { sessionOf: () => null },
      claudeAgents: { sessionOf: () => session, ensure: async () => {} },
      opencodeAgents: { sessionOf: () => null, ensure: () => false, tasksOf: async () => null, beginRead: () => 0 },
    };
    const list = async (preview: boolean) => {
      const url = new URL(`http://localhost/api/pane/omo-tasks?pane_id=test&preview=${Number(preview)}`);
      return (await handleTasksRequest(new Request(url), url, url.pathname, trackers))?.json();
    };
    try {
      expect(await list(false)).toMatchObject({ tasks: expect.arrayContaining([expect.objectContaining({ id: "shell1", status: "running" })]) });
      expect(output).not.toHaveBeenCalled();
      const preview = await list(true);
      expect(preview.tasks.find((task: { id: string }) => task.id === "shell1").output_tail).toBe("one\ntwo\nthree\nfour\nfive");
      expect(preview.tasks.find((task: { id: string }) => task.id === "shell2")).not.toHaveProperty("output_tail");
      output.mockImplementation(async () => {
        session = { path: file("other.jsonl").path, live: true, startedAt: null };
        return folder;
      });
      expect(await list(true)).toMatchObject({ tasks: [] });
    } finally {
      output.mockRestore();
      rmSync(folder, { recursive: true, force: true });
    }
  });
});
