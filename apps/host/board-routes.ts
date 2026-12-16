/**
 * The herdr-projects work board, acted on from the sidebar: GET /api/board/tasks lists its tasks and
 * POST /api/board/action archives, restores, removes, stops or approves a task through the board's
 * CLI. Archive, restore and remove can include its children, and archive can act on every done
 * task. The board keeps every task's state; this only runs its commands,
 * with an argument list (never a shell) built from a checked request (shared/board-tasks.ts). The
 * dispatcher in index.ts runs the access gate first, and a watching device makes no POST.
 */
import { z } from "zod";
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { boardApproveExpectation, boardArchiveStopsAgent, boardCommand, boardFamilyCommands, boardFamilyRequest, boardTaskRepo, isBoardTaskId, MAX_FAMILY_CHILDREN, parentRef, splitLayers, type BoardActionResult, type BoardFamilyRequest, type BoardMessage, type BoardRemoval, type BoardTask, type BoardTaskList, type SplitLayer } from "../../packages/protocol/board-tasks.ts";
import type { BoardCoordinator } from "../../packages/protocol/mission-control.ts";
import type { SessionSnapshot } from "../../packages/protocol/protocol.ts";
import { badRequest, jsonResponse, readJsonObject, setRequestRoute } from "./platform/http.ts";

export interface BoardRun { code: number; stdout: string; stderr: string; signal?: string | null }
/** runs the board with these arguments; null when the board is not installed here */
export type BoardRunner = (args: string[], options?: { socket?: string; timeoutMs?: number }) => Promise<BoardRun | null>;

/** a clear deletes the task's worktree, which can take minutes for a big checkout */
export const CLEAR_TIMEOUT_MS = 600_000;

/** `$HERDR_PROJECTS_BIN`, the board's own install, or one on PATH */
function boardBinary(): string | null {
  const configured = process.env["HERDR_PROJECTS_BIN"];
  if (configured) return configured;
  const installed = join(homedir(), ".herdr-projects", "data", "bin", "herdr-projects");
  return existsSync(installed) ? installed : Bun.which("herdr-projects");
}

export const runBoard: BoardRunner = async (args, options) => {
  const binary = boardBinary();
  if (binary === null) return null;
  // An approve can merge and cleanup can take a while: give a command most of the request's minute.
  const proc = Bun.spawn([binary, ...args], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: options?.timeoutMs ?? 50_000,
    ...(options?.socket === undefined ? {} : { env: { ...process.env, HERDR_SOCKET_PATH: options.socket } }),
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim(), signal: proc.signalCode === null ? null : String(proc.signalCode) };
};

const unavailable = () => jsonResponse({ error: { code: "board_unavailable", message: "the herdr-projects board is not installed on this PC" } }, 404);
/** the board's refusal in its own words */
const boardRefusal = (message: string) => jsonResponse({ error: { code: "board_refused", message } }, 422);
const boardOutput = ({ stdout, stderr }: BoardRun) => stdout || stderr;
export const boardWords = (run: BoardRun | null) => run === null ? "herdr-projects is unavailable"
  : run.signal ? `herdr-projects was stopped (${run.signal}) before it finished`
  : run.stderr || run.stdout || `herdr-projects exited with ${run.code}`;
const refused = (run: BoardRun) => boardRefusal(boardWords(run));

/**
 * Every task on the board, from the board's own machine answer (`remote list`, what its web Board and
 * other machines read): one read that holds each task's checkout, step, and the pull request and
 * reviewed commit a merge's yes is checked against. A Response when the board cannot answer.
 */
export async function readBoardRows(run: BoardRunner = runBoard): Promise<unknown[] | Response> {
  const answer = await run(["remote", "list"]);
  if (answer === null) return unavailable();
  if (answer.code !== 0) return refused(answer);
  const listed = boardListSchema.safeParse(parseBoardOutput(answer.stdout));
  return listed.success ? listed.data.tasks : jsonResponse({ error: { code: "board_unreadable", message: "herdr-projects printed no task list" } }, 502);
}

const boardListSchema = z.object({ tasks: z.array(z.unknown()).default([]) });
const visibleRow = z.object({
  key: z.string().nullish().catch(null),
  n: z.union([z.number().int(), z.string()]).nullish().catch(null),
  description: z.string().nullish().catch(null),
  plan: z.object({ file: z.string() }).nullish().catch(null),
  afterLeft: z.array(z.string()).nullish().catch(null),
  afterNames: z.record(z.string(), z.string()).nullish().catch(null),
  mergedAt: z.number().nullish().catch(null),
  id: z.string(), title: z.string(), archivedAt: z.unknown().optional(),
  // The board tests presence with JSON truthiness. An approved merge intent is an object.
  autoMerge: z.coerce.boolean().default(false), mergeIntent: z.coerce.boolean().default(false),
  state: z.string().nullish().catch(null), stage: z.string().nullish().catch(null),
  kind: z.unknown().optional(), worktree: z.unknown().optional(), pr: z.unknown().optional(), reviewedHead: z.unknown().optional(),
});

function parseBoardOutput(stdout: string): unknown {
  try { return JSON.parse(stdout); } catch { return null; }
}

const coordinatorStatus = z.object({ state: z.enum(["none", "exited", "starting", "idle", "working", "blocked"]), pane: z.string() });
const coordinatorOpen = z.object({ ok: z.boolean(), pane: z.string().optional(), msg: z.string() });

export async function handleBoardCoordinator({ request, socket, snapshot, run = runBoard }: {
  request: Request;
  socket: string;
  snapshot(): Promise<Pick<SessionSnapshot, "panes" | "herdr_lifetime">>;
  run?: BoardRunner;
}): Promise<Response> {
  setRequestRoute("/api/board/coordinator");
  const method = request.method;
  if (method !== "GET" && method !== "POST") return badRequest("method_not_allowed", "use GET or POST");
  const respond = (state: BoardCoordinator) => jsonResponse(state, 200, { "cache-control": "no-store" });
  const args = method === "GET" ? ["coordinator", "--json"]
    : ["remote", "do", btoa(JSON.stringify({ action: "coordinator-open", focus: false }))];
  const answer = await run(args, { socket });
  if (answer === null) return unavailable();
  if (answer.code !== 0) return refused(answer);
  const output = parseBoardOutput(answer.stdout);
  let paneId: string | undefined;
  if (method === "GET") {
    const status = coordinatorStatus.safeParse(output);
    if (!status.success) return unreadableCoordinator();
    if (status.data.state === "none" || status.data.state === "exited") return respond({ state: "stopped" });
    if (status.data.state === "starting") return respond({ state: "starting" });
    paneId = status.data.pane;
  } else {
    const opened = coordinatorOpen.safeParse(output);
    if (!opened.success) return unreadableCoordinator();
    if (!opened.data.ok && !opened.data.msg.startsWith("Starting the Coordinator:")) {
      return refused({ code: 1, stdout: opened.data.msg, stderr: "" });
    }
    paneId = opened.data.pane;
  }
  if (!paneId) return respond({ state: "starting" });
  const roster = await snapshot();
  const pane = roster.panes.find(item => item.pane_id === paneId);
  if (!pane?.terminal_id || pane.restore_error) return respond({ state: "starting" });
  return respond({ state: "running", paneId, workspaceId: pane.workspace_id, terminalId: pane.terminal_id, herdrLifetime: roster.herdr_lifetime ?? null });
}

function unreadableCoordinator(): Response {
  return jsonResponse({ error: { code: "board_unreadable", message: "herdr-projects gave no Coordinator status" } }, 502);
}

function boardHome(): string {
  return process.env["HERDR_PROJECTS_HOME"] || join(homedir(), ".herdr-projects");
}

type SaidReader = (id: string) => Promise<string>;

const readSaid: SaidReader = async (id) => {
  if (!id.includes("/") || !isBoardTaskId(id)) return "";
  return readFile(join(boardHome(), "data", "tasks", id, "said-by.jsonl"), "utf8").catch(() => "");
};

function boardRowName(row: z.infer<typeof visibleRow>): string {
  return row.key && row.n != null ? `${row.key}-${row.n}` : row.id;
}

async function linkedRows(run: BoardRunner) {
  const rows = await readBoardRows(run);
  if (rows instanceof Response) return rows;
  const parsed = rows.flatMap((row) => {
    const result = visibleRow.safeParse(row);
    return result.success ? [result.data] : [];
  });
  const ids = new Set(parsed.map((row) => row.id));
  const names = new Map(parsed.map((row) => [boardRowName(row).toUpperCase(), row.id]));
  return parsed.map((row) => {
    const ref = parentRef(row.description ?? "");
    const parent = ref && (ids.has(ref) ? ref : names.get(ref.toUpperCase()));
    return { ...row, name: boardRowName(row), parent: parent && parent !== row.id ? parent : null, archived: Boolean(row.archivedAt) };
  });
}

async function listTasks({ run, said }: { run: BoardRunner; said: SaidReader }): Promise<BoardTask[] | Response> {
  const rows = await linkedRows(run);
  if (rows instanceof Response) return rows;
  const active = new Set(rows.filter((row) => !row.archived).map((row) => row.id));
  const text = (value: unknown): string | null => typeof value === "string" && value !== "" ? value : null;
  const tasks: BoardTask[] = rows.filter((row) => !row.archived || (row.parent !== null && active.has(row.parent))).map((row) => ({
    id: row.id, name: row.name, title: row.title, parent: row.parent, merged: Boolean(row.mergedAt), archived: row.archived,
    waitsFor: (row.afterLeft ?? []).map((id) => row.afterNames?.[id] ?? id),
    state: row.state ?? "", stage: row.stage ?? "", kind: String(row.kind ?? ""),
    worktree: text(row.worktree), pr: text(row.pr), reviewedHead: text(row.reviewedHead), messages: [],
  }));
  const childrenByParent = new Map<string, BoardTask[]>();
  for (const task of tasks) {
    if (task.parent === null) continue;
    const children = childrenByParent.get(task.parent) ?? [];
    children.push(task);
    childrenByParent.set(task.parent, children);
  }
  await Promise.all(tasks.map(async (task) => {
    const children = childrenByParent.get(task.id);
    if (!children) return;
    const messages = await Promise.all([
      taskMessages({ to: task, senders: children, said }),
      ...children.map((child) => taskMessages({ to: child, senders: [task], said })),
    ]);
    task.messages = messages.flat().sort((a, b) => a.at - b.at);
  }));
  return tasks;
}

const saidEntry = z.object({ at: z.number(), head: z.string(), typed: z.never().optional() });
const SAID_HEAD_LIMIT = 200;

async function taskMessages({ to, senders, said }: { to: BoardTask; senders: BoardTask[]; said: SaidReader }): Promise<BoardMessage[]> {
  const names = new Map(senders.flatMap((sender) => [[sender.id, sender.name], [sender.name.toUpperCase(), sender.name]] as const));
  return (await said(to.id)).split("\n").flatMap((line) => {
    const entry = saidEntry.safeParse(parseBoardOutput(line));
    if (!entry.success) return [];
    const { at, head } = entry.data;
    const prefix = /^From\s+(\S+?):\s*/.exec(head);
    if (!prefix?.[1]) return [];
    const from = names.get(prefix[1]) ?? names.get(prefix[1].toUpperCase());
    return from ? [{ from, to: to.name, at, text: head.slice(prefix[0].length) + (head.length === SAID_HEAD_LIMIT ? "…" : "") }] : [];
  });
}

let splitting = false;

async function splitTask({ id, layers, run }: { id: string; layers: SplitLayer[]; run: BoardRunner }): Promise<Response> {
  if (splitting) return boardRefusal("The board is already splitting a task. Try again when it finishes.");
  splitting = true;
  try {
    const rows = await linkedRows(run);
    if (rows instanceof Response) return rows;
    const parent = rows.find((row) => row.id === id || row.name.toUpperCase() === id.toUpperCase());
    if (!parent || parent.archived || !parent.id.includes("/") || !isBoardTaskId(parent.id)) {
      return boardRefusal(`${id} is missing or archived.`);
    }
    if (rows.some((row) => row.parent === parent.id)) return boardRefusal(`${parent.name} already has child tasks.`);
    return await createStack({ parent, layers, run });
  } finally {
    splitting = false;
  }
}

type LinkedRow = Exclude<Awaited<ReturnType<typeof linkedRows>>, Response>[number];

async function createStack({ parent, layers, run }: { parent: LinkedRow; layers: SplitLayer[]; run: BoardRunner }): Promise<Response> {
  const repo = boardTaskRepo(parent);
  const bin = boardBinary() ?? "herdr-projects";
  const plan = await splitPlan(parent);
  const order = layers.map((layer, index) => `${index + 1}/${layers.length} ${layer.title}`);
  const children: string[] = [];
  const command = (args: string[]) => run(args).catch(() => null);
  for (const [index, layer] of layers.entries()) {
    const desc = [
      `Parent: ${parent.name}`,
      `Layer ${index + 1}/${layers.length} of a stack split from ${parent.name} ("${parent.title}"); the layers merge in order: ${order.join("; ")}`,
      ...(plan ? [`Plan: ${plan} (written by ${parent.name}).`] : []),
      "Ship only this layer, in its own PR. It starts once the layer before it is merged.",
      `Talk through the parent: send your questions and your closing summary to ${parent.name} with`,
      `${bin} tell ${parent.name} "From <your task id>: <text>"`,
      `(as well as in your closing note). ${parent.name} answers you the same way.`,
      "", "## This layer", layer.scope,
    ].join("\n");
    const previous = children.at(-1);
    const answer = await command(["add", layer.title, "--repo", repo, "--desc", desc, "--delegate", ...(previous ? ["--after", previous] : [])]);
    const child = answer?.code === 0 ? /^(\S+\/\d+): added\b/.exec(answer.stdout)?.[1] : undefined;
    if (!child || !isBoardTaskId(child) || boardTaskRepo({ id: child }) !== repo) {
      const created = children.length ? `Created ${children.join(", ")} before the board refused` : "The board refused";
      return boardRefusal(`${created} layer ${index + 1}: ${boardWords(answer)}`);
    }
    children.push(child);
  }

  const original = parent.description ?? "";
  const heading = "## Decisions by the human";
  const description = original.split(/\r?\n/).includes(heading) ? `${original.trimEnd()}\n` : `${original}\n\n${heading}\n`;
  const decision = `- ${new Date().toISOString().slice(0, 10)}: split into stacked PRs: ${children.map((id, index) => `${id} ${order[index]}`).join(", ")}`;
  const message = `Decision by the human: this task is split into stacked PRs, one task each, started in order as each merges: ${children.map((id, index) => `${id} (${order[index]})`).join(", ")}. Do not implement them here. Their agents send questions and closing summaries to you starting with "From <child>:"; answer each with ${bin} tell <child> "From ${parent.name}: <text>".`;
  for (const args of [["describe", parent.id, description + decision], ["tell", parent.id, message]]) {
    const answer = await command(args);
    if (answer?.code !== 0) return boardRefusal(`Created ${children.join(", ")}, but the board could not ${args[0]} ${parent.name}: ${boardWords(answer)}`);
  }
  return jsonResponse({ message: `${parent.name} split into ${children.join(", ")}` } satisfies BoardActionResult);
}

async function splitPlan(parent: LinkedRow): Promise<string | null> {
  const file = parent.plan?.file;
  if (!file || file === "." || file === ".." || /[/\\]/.test(file)) return null;
  const path = join(boardHome(), "data", "tasks", parent.id, "artifacts", "plan", file);
  const info = await stat(path).catch(() => null);
  return info?.isFile() ? path : null;
}

/** The answer for a board route, or null when the path is not one. */
export async function handleBoardRequest(request: Request, pathname: string, run: BoardRunner = runBoard, said: SaidReader = readSaid): Promise<Response | null> {
  if (pathname === "/api/board/tasks") {
    setRequestRoute(pathname);
    if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
    const tasks = await listTasks({ run, said });
    if (tasks instanceof Response) return tasks;
    const listed: BoardTaskList = { tasks, removals: [...removals.values()].map(({ job: _job, ...removal }) => removal) };
    return jsonResponse(listed, 200, { "cache-control": "no-store" });
  }
  if (pathname === "/api/board/action") {
    setRequestRoute(pathname);
    if (request.method !== "POST") return badRequest("method_not_allowed", "use POST");
    const payload = await readJsonObject(request);
    if (payload instanceof Response) return payload;
    if (payload["children"] !== undefined) {
      const family = boardFamilyRequest(payload);
      if (family === null) return badRequest("invalid_board_action", `children goes only with archive, restore or clear: 1–${MAX_FAMILY_CHILDREN} distinct child task ids`);
      return familyAction({ family, run });
    }
    if (payload["action"] === "clear" && payload["children"] === undefined) {
      const id = payload["id"];
      if (typeof id !== "string" || !isBoardTaskId(id)) return badRequest("invalid_board_action", "clear needs a task id (OVS-5 or repo/5)");
      const rows = await linkedRows(run);
      if (rows instanceof Response) return rows;
      const row = rows.find((candidate) => candidate.id === id || candidate.name.toUpperCase() === id.toUpperCase());
      return jsonResponse({ message: startRemoval({ id: row?.id ?? id, children: [], rows, run }) } satisfies BoardActionResult, 202);
    }
    if (payload["action"] === "split") {
      const id = payload["id"];
      const layers = splitLayers(payload);
      if (typeof id !== "string" || layers === null) {
        return badRequest("invalid_board_action", "split needs a task id and 2–10 layers with a title and scope");
      }
      return splitTask({ id, layers, run });
    }
    const args = boardCommand(payload);
    if (args === null) return badRequest("invalid_board_action", "action must be archive, restore, clear or stop with a task id (OVS-5 or repo/5), approve with a task id and the stage and kind it was offered for, or archive-done with an optional repo");
    // approve does what the task's step asks when the board acts (a yes to a plan, a permission, or a
    // merge). The guard that holds is the board's own: its approve merges only what `seen` names
    // (shared/board-tasks.ts). This early look only says sooner, in words, that the task moved on.
    const expected = boardApproveExpectation(payload);
    if (expected !== null) {
      const tasks = await linkedRows(run);
      if (tasks instanceof Response) return tasks;
      const id = String((payload as { id?: unknown }).id);
      const now = tasks.find((task) => task.id === id && !task.archived);
      if (!now || String(now.stage ?? "") !== expected.stage || String(now.kind ?? "") !== expected.kind) {
        return jsonResponse({ error: { code: "board_task_moved", message: `${id} is no longer where it was shown (now: ${now ? [now.stage, now.kind].filter(Boolean).join(", ") : "not on the board"}). Look at it again before approving.` } }, 409);
      }
    }
    const answer = await run(args);
    if (answer === null) return unavailable();
    if (answer.code !== 0) return refused(answer);
    // an approve goes through the board's machine request, which answers {ok, msg} on one line
    if (args[0] === "remote") {
      let said: { ok?: unknown; msg?: unknown };
      try { said = JSON.parse(answer.stdout) as { ok?: unknown; msg?: unknown }; } catch { return jsonResponse({ error: { code: "board_unreadable", message: "herdr-projects gave no answer" } }, 502); }
      if (said.ok !== true) return refused({ code: 1, stdout: "", stderr: typeof said.msg === "string" ? said.msg : "the board refused" });
      return jsonResponse({ message: typeof said.msg === "string" ? said.msg : "" } satisfies BoardActionResult);
    }
    return jsonResponse({ message: boardOutput(answer) } satisfies BoardActionResult);
  }
  return null;
}

const familyVerbs = { archive: "Archived", restore: "Restored", clear: "Removed" } satisfies Record<BoardFamilyRequest["action"], string>;
const familyStepReply = z.object({
  ok: z.boolean(), msg: z.string(), code: z.string().optional(), stopped: z.string().optional(),
});
type FamilyStepReply = z.infer<typeof familyStepReply>;
let familyBusy = false;

async function familyAction({ family, run }: { family: BoardFamilyRequest; run: BoardRunner }): Promise<Response> {
  if (family.action === "clear") {
    const rows = await linkedRows(run);
    if (rows instanceof Response) return rows;
    const changed = changedFamilyTasks({ family, rows, completed: new Set() });
    if (changed.length) {
      const name = (id: string) => rows.find((row) => row.id === id)?.name ?? id;
      return jsonResponse({ error: { code: "board_task_moved", message: `Nothing was removed. ${changed.map(name).join(", ")} changed since you were asked. Check the children of ${name(family.id)} and their archive status.` } }, 409);
    }
    return jsonResponse({ message: startRemoval({ id: family.id, children: family.children, rows, run }) } satisfies BoardActionResult, 202);
  }
  if (familyBusy) return boardRefusal("The board is already acting on a task with its children. Try again when it finishes.");
  familyBusy = true;
  try {
    return await runFamilyCommands({ family, run });
  } finally {
    familyBusy = false;
  }
}

async function runFamilyCommands({ family, run }: { family: BoardFamilyRequest; run: BoardRunner }): Promise<Response> {
  const verb = familyVerbs[family.action];
  const names = new Map<string, string>();
  const completed = new Set<string>();
  const notices: string[] = [];
  const name = (id: string) => names.get(id) ?? id;
  const done = () => `${verb} ${[...completed].map(name).join(", ")}`;
  const nothing = `Nothing was ${verb.toLowerCase()}.`;
  const progress = () => completed.size ? `${done()}.` : nothing;
  const withNotices = (message: string) => [message, ...notices].join("\n");
  const moved = (message: string) => jsonResponse({
    error: { code: "board_task_moved", message: withNotices(`${progress()} ${message}`) },
  }, 409);
  const checkedRows = async () => {
    const rows = await linkedRows(run).catch(() => unavailable());
    if (rows instanceof Response) {
      if (!completed.size && !notices.length) return rows;
      return boardRefusal(withNotices(`${progress()} The board could not be checked again.`));
    }
    for (const row of rows) names.set(row.id, row.name);
    const changed = changedFamilyTasks({ family, rows, completed });
    if (!changed.length) return rows;
    return moved(`${changed.map(name).join(", ")} changed since you were asked. Check the children of ${name(family.id)} and their archive status.`);
  };
  const refusal = ({ target, answer }: { target: string; answer: FamilyStepReply | null }) => {
    if (answer === null && !completed.size && !notices.length) return unavailable();
    const reason = `${target}: ${answer?.msg ?? boardWords(null)}`;
    const sentence = /[.!?]$/.test(reason) ? reason : `${reason}.`;
    return boardRefusal(withNotices(completed.size
      ? `${done()} before the board refused ${reason}`
      : `The board refused ${sentence} ${nothing}`));
  };

  for (const args of boardFamilyCommands(family)) {
    const [action, id] = args;
    const rows = await checkedRows();
    if (rows instanceof Response) return rows;
    const row = rows.find((row) => row.id === id);
    const parent = id === family.id ? null : family.id;
    // The guarded archive sends this stop flag; the guarded clear stops by itself and only the plain fallback reads it.
    const stop = row !== undefined && (action === "clear" ? row.state === "working" : needsStopForArchive(row));
    const answer = await runFamilyStep({ args, parent, stop, run });
    if (answer?.stopped) notices.push(answer.stopped);
    if (!answer?.ok && answer?.code === "board_task_moved") return moved(answer.msg);
    if (!answer?.ok) return refusal({ target: name(id), answer });
    completed.add(id);
    // the plain clear names the task by its key (MAIN-261: removed), the guarded one by its id
    if (action === "clear" && answer.msg && ![id, name(id)].some((task) => answer.msg === `${task}: removed`)) notices.push(answer.msg);
  }
  const message = `${verb} ${name(family.id)} and its ${family.children.length} child tasks: ${family.children.map(name).join(", ")}`;
  return jsonResponse({ message: withNotices(message) } satisfies BoardActionResult);
}

async function runFamilyStep({ args, parent, stop, run, timeoutMs }: {
  args: ReturnType<typeof boardFamilyCommands>[number]; parent: string | null; stop: boolean; run: BoardRunner; timeoutMs?: number;
}): Promise<FamilyStepReply | null> {
  const [action, id] = args;
  const guarded = action !== "restore";
  const command = guarded
    ? ["remote", "do", btoa(JSON.stringify({ action: `guarded-${action}`, id, parent, ...(action === "archive" ? { stop } : {}) }))]
    : args;
  const answer = await run(command, timeoutMs === undefined ? undefined : { timeoutMs }).catch(() => null);
  if (answer === null) return null;
  if (answer.code !== 0) return { ok: false, msg: boardWords(answer) };
  if (!guarded) return { ok: true, msg: boardOutput(answer) };
  const result = familyStepReply.safeParse(parseBoardOutput(answer.stdout));
  if (!result.success) return { ok: false, msg: "The board returned no guarded action result." };
  if (!result.data.ok && result.data.msg === `Unknown action guarded-${action}`) {
    return plainFamilyStep({ action, id, stop, run, timeoutMs });
  }
  return result.data;
}

// The board has no guarded family actions (herdr-projects up to v1.2.26 / v3.2.33): the remote list
// just before this step is the only check that the task is still in the family.
async function plainFamilyStep({ action, id, stop, run, timeoutMs }: {
  action: "clear" | "archive"; id: string; stop: boolean; run: BoardRunner; timeoutMs?: number | undefined;
}): Promise<FamilyStepReply | null> {
  let stopped: string | undefined;
  if (stop) {
    const halted = await run(["stop", id]).catch(() => null);
    if (halted === null) return null;
    if (halted.code !== 0) return { ok: false, msg: boardWords(halted) };
    stopped = boardOutput(halted) || undefined;
  }
  const answer = await run([action, id], timeoutMs === undefined ? undefined : { timeoutMs }).catch(() => null);
  if (answer === null) return stopped ? { ok: false, msg: boardWords(null), stopped } : null;
  if (answer.code !== 0) return { ok: false, msg: boardWords(answer), stopped };
  return { ok: true, msg: boardOutput(answer), stopped };
}

function needsStopForArchive(row: LinkedRow): boolean {
  // Leave active merges to the board's own archive guard.
  return boardArchiveStopsAgent({ state: row.state ?? null, stage: row.stage ?? null }) && !row.autoMerge && !row.mergeIntent;
}

function changedFamilyTasks({ family, rows, completed }: { family: BoardFamilyRequest; rows: LinkedRow[]; completed: ReadonlySet<string> }): string[] {
  const { action, id, children } = family;
  const eligible = (row: LinkedRow) => action === "clear" || row.archived === (action === "restore");
  // a task the board no longer has is already removed, not changed
  const gone = (task: string) => action === "clear" && !rows.some((row) => row.id === task);
  const current = new Set(rows.filter((row) => row.parent === id && eligible(row) && !completed.has(row.id)).map((row) => row.id));
  const changed = children.filter((child) => !completed.has(child) && !current.has(child) && !gone(child));
  if (!gone(id) && !rows.some((row) => row.id === id && (completed.has(id) || eligible(row)))) changed.unshift(id);
  // Undo restores only the tasks this archive moved, leaving earlier archives in place.
  if (action !== "restore") {
    for (const child of current) if (!children.includes(child)) changed.push(child);
  }
  return changed;
}

/** how long a finished removal stays in the list, for every device to see how it ended */
const REMOVAL_KEEP_MS = 600_000;
// one entry per task id: a removal under way, or how one ended within REMOVAL_KEEP_MS
const removals = new Map<string, BoardRemoval & { job?: Promise<void> }>();

/** resolves when no removal runs (for tests) */
export async function waitForRemovals(): Promise<void> {
  await Promise.all([...removals.values()].flatMap((removal) => removal.job ? [removal.job] : []));
}

/**
 * Removes a task and its children in the background, the children together and then the parent, and
 * answers at once: the board's clear deletes each worktree, which can take a minute. GET
 * /api/board/tasks says how each removal ends. A task the board no longer has is already removed.
 */
function startRemoval({ id, children, rows, run }: { id: string; children: string[]; rows: LinkedRow[]; run: BoardRunner }): string {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const name = (task: string) => byId.get(task)?.name ?? task;
  const said: string[] = [];
  const waves = [children, [id]].map((wave) => wave.filter((task) => {
    if (removals.get(task)?.state === "removing") {
      said.push(`${name(task)} is already being removed`);
      return false;
    }
    if (!byId.has(task)) {
      finishRemoval({ id: task, name: task, state: "removed", message: `${task} was already removed` });
      said.push(`${task} was already removed`);
      return false;
    }
    removals.set(task, { id: task, name: name(task), state: "removing", message: "", at: Date.now() });
    return true;
  }));
  const started = waves.flat();
  if (started.length) {
    const job = removeWaves({ waves, parent: id, byId, run });
    for (const task of started) removals.get(task)!.job = job;
    said.unshift(`Removing ${started.map(name).join(", ")}…`);
  }
  return said.join(". ");
}

async function removeWaves({ waves, parent, byId, run }: {
  waves: string[][]; parent: string; byId: Map<string, LinkedRow>; run: BoardRunner;
}): Promise<void> {
  const [children = [], last = []] = waves;
  await Promise.all(children.map((task) => removeTask({ row: byId.get(task)!, parent, run })));
  const kept = children.filter((task) => removals.get(task)?.state === "failed").map((task) => byId.get(task)!.name);
  for (const task of last) {
    const row = byId.get(task)!;
    if (kept.length) finishRemoval({ id: task, name: row.name, state: "failed", message: `${row.name} could not be removed: ${kept.join(", ")} ${kept.length > 1 ? "are" : "is"} still on the board` });
    else await removeTask({ row, parent: null, run });
  }
}

async function removeTask({ row, parent, run }: { row: LinkedRow; parent: string | null; run: BoardRunner }): Promise<void> {
  // the guarded clear stops a working agent by itself; only the plain fallback reads this
  const answer = await runFamilyStep({ args: ["clear", row.id], parent, stop: row.state === "working", run, timeoutMs: CLEAR_TIMEOUT_MS }).catch(() => null);
  const notices = answer?.stopped ? [answer.stopped] : [];
  if (answer?.ok) {
    finishRemoval({ id: row.id, name: row.name, state: "removed", message: [...notices, answer.msg || `${row.name}: removed`].join("\n") });
    return;
  }
  // another client may have removed it meanwhile
  const now = await linkedRows(run).catch(() => null);
  if (Array.isArray(now) && !now.some((task) => task.id === row.id)) {
    finishRemoval({ id: row.id, name: row.name, state: "removed", message: `${row.name} was already removed` });
    return;
  }
  const reason = answer?.msg ?? boardWords(null);
  finishRemoval({ id: row.id, name: row.name, state: "failed", message: [...notices, `${row.name} could not be removed: ${reason}`].join("\n") });
}

function finishRemoval(removal: Omit<BoardRemoval, "at">): void {
  const entry = { ...removal, at: Date.now() };
  removals.set(removal.id, entry);
  setTimeout(() => { if (removals.get(removal.id) === entry) removals.delete(removal.id); }, REMOVAL_KEEP_MS).unref();
}
