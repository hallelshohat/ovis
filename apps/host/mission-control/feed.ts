import { existsSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { MissionControlSnapshot } from "../../../packages/protocol/mission-control.ts";
import { badRequest, jsonResponse } from "../platform/http.ts";
import { readStateDocument, writeStateDocument } from "../platform/state-document.ts";
import { missionHistorySchema, updateMissionHistory } from "./history.ts";
import { createMissionSource } from "./source.ts";
import { createMissionUsageReader } from "./usage.ts";

const COALESCE_MS = 150;
const HEARTBEAT_MS = 20_000;
const MAX_CLIENTS = 32;
const MAX_SNAPSHOT_BYTES = 512 * 1024;
const MAIN_TASK_LIMIT = 500;
const headers = { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no", "x-content-type-options": "nosniff" };
type EndAccess = (end: () => void) => () => void;

export interface MissionControlFeed {
  respond(request: Request, endAccess?: EndAccess): Response;
  close(): void;
}

export function createMissionControlFeed({ dataDir, configDir, historyPath, codexHome, source = createMissionSource({ dataDir, configDir }), maxSnapshotBytes = MAX_SNAPSHOT_BYTES }: {
  dataDir: string; configDir: string; historyPath: string; codexHome?: string | undefined; source?: ReturnType<typeof createMissionSource>; maxSnapshotBytes?: number;
}): MissionControlFeed {
  const tasksDir = join(dataDir, "tasks");
  const subscribers = new Set<{ notify(): void; close(): void }>();
  const watchers: FSWatcher[] = [];
  const encoder = new TextEncoder();
  let installed = false;
  let history: ReturnType<typeof recoverHistory> = null;
  const readUsage = createMissionUsageReader(codexHome === undefined ? {} : { codexHome });
  let serialized = "";
  let current: Uint8Array | undefined;
  let pending: ReturnType<typeof setTimeout> | undefined;
  let reading = false;
  let usageScan: AbortController | undefined;
  let dirty = false;
  let closed = false;

  function changed() {
    if (closed) return;
    dirty = true;
    if (pending || reading) return;
    pending = setTimeout(() => { pending = undefined; void refresh(); }, COALESCE_MS);
  }

  async function refresh() {
    if (closed || reading) return;
    reading = true;
    dirty = false;
    const abort = new AbortController();
    try {
      const { tasks, slotsTotal } = await source();
      if (closed) return;
      const now = Date.now();
      const latest = updateMissionHistory({ previous: history, tasks, now });
      const historyJson = JSON.stringify(latest);
      if (JSON.stringify(history) !== historyJson) {
        history = latest;
        try { writeStateDocument(historyPath, historyJson, false); }
        catch (error) { console.warn("mission control: could not save history:", error); }
      }
      if (subscribers.size === 0) return;
      const recent = now - 48 * 60 * 60 * 1_000;
      const visible = tasks.filter(task => !task.attempt && (!task.archived && task.lane !== "done" || Math.max(task.entered, task.merged ?? 0) >= recent))
        .sort((a, b) => b.entered - a.entered).slice(0, MAIN_TASK_LIMIT);
      const ids = new Set(visible.map(task => task.id));
      usageScan = abort;
      const { usage, partialRepos, hasMore } = await readUsage({ tasks, now, signal: abort.signal });
      if (closed || subscribers.size === 0) return;
      if (hasMore) changed();
      const snapshot: MissionControlSnapshot = {
        tasks: visible.map(({ transcripts: _transcripts, occupiesSlot: _occupiesSlot, attempt: _attempt, pane: _pane, description: _description, ...task }) => task),
        events: latest.events.filter(event => ids.has(event.id)),
        usage, usagePartialRepos: partialRepos, slotsTotal,
        slotsUsed: tasks.filter(task => task.occupiesSlot).length, coverageFrom: latest.coverageFrom,
      };
      const next = JSON.stringify(snapshot);
      const bytes = encoder.encode(`data: ${next}\n\n`);
      if (bytes.byteLength > maxSnapshotBytes) {
        publish({ message: JSON.stringify({ unavailable: "snapshot-too-large" }) });
      } else if (next !== serialized) {
        publish({ message: next, bytes });
      }
    } catch (error) {
      if (!closed && !abort.signal.aborted) console.warn("mission control: board refresh failed:", error);
    } finally {
      usageScan = undefined;
      reading = false;
      if (dirty) changed();
    }
  }

  function watchPath({ path, recursive, relevant }: { path: string; recursive: boolean; relevant: (name: string) => boolean }) {
    try {
      const watcher = watch(path, { recursive, persistent: false }, (_event, name) => {
        if (name === null || relevant(name.replaceAll("\\", "/"))) changed();
      });
      watchers.push(watcher);
      watcher.on("error", error => { watcher.close(); if (!closed) console.warn("mission control: watch ended:", error); });
    } catch (error) {
      if (existsSync(path)) console.warn("mission control: could not watch the board:", error);
    }
  }

  function publish({ message, bytes }: { message: string; bytes?: Uint8Array }) {
    if (message === serialized) return;
    serialized = message;
    current = bytes ?? encoder.encode(`data: ${message}\n\n`);
    for (const client of subscribers) client.notify();
  }

  function start() {
    if (closed) return false;
    if (installed) return true;
    if (!existsSync(tasksDir)) return false;
    installed = true;
    history = recoverHistory(historyPath);
    watchPath({ path: tasksDir, recursive: true, relevant: name => /^[^/]+(?:\/\d+[a-e]?(?:\/task\.json)?)?$/.test(name) });
    watchPath({ path: dataDir, recursive: false, relevant: name => name === "repo-keys.json" });
    watchPath({ path: configDir, recursive: false, relevant: name => name === "config.json" });
    void refresh();
    return true;
  }
  start();

  return {
    respond(request, endAccess) {
      if (request.method !== "GET") return badRequest("method_not_allowed", "use GET");
      if (!start()) return jsonResponse({ error: { code: "board_unavailable", message: "the board is unavailable on this PC" } }, 404);
      if (subscribers.size >= MAX_CLIENTS) return jsonResponse({ error: { code: "board_busy", message: "too many Mission Control viewers" } }, 503);
      const heartbeat = encoder.encode(": heartbeat\n\n");
      let stop = () => {};
      let notify = () => {};
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          let last: Uint8Array | undefined;
          let ended = false;
          let unbind: (() => void) | undefined;
          const send = (message?: Uint8Array) => {
            if (!message || ended || (controller.desiredSize ?? 0) <= 0) return false;
            controller.enqueue(message);
            return true;
          };
          notify = () => {
            if (!current || last === current || ended || (controller.desiredSize ?? 0) <= 0) return;
            last = current;
            controller.enqueue(current);
          };
          const client = { notify, close: () => { if (!ended) { stop(); controller.close(); } } };
          const timer = setInterval(() => { notify(); send(heartbeat); }, HEARTBEAT_MS);
          stop = () => {
            if (ended) return;
            ended = true;
            subscribers.delete(client);
            if (subscribers.size === 0) {
              usageScan?.abort();
              serialized = "";
              current = undefined;
            }
            clearInterval(timer);
            unbind?.();
            request.signal.removeEventListener("abort", client.close);
          };
          subscribers.add(client);
          unbind = endAccess?.(client.close);
          if (ended) unbind?.();
          if (!ended) request.signal.addEventListener("abort", client.close, { once: true });
          if (request.signal.aborted) client.close();
          if (!ended && !current && !pending) {
            if (usageScan?.signal.aborted) changed();
            else if (!reading) void refresh();
          }
          notify();
        },
        pull() { notify(); },
        cancel() { stop(); },
      }, { highWaterMark: 1 });
      return new Response(stream, { headers });
    },
    close() {
      closed = true;
      if (pending) clearTimeout(pending);
      for (const watcher of watchers) watcher.close();
      for (const client of subscribers) client.close();
    },
  };
}

function recoverHistory(path: string) {
  try {
    const document = readStateDocument(path);
    if (document.kind !== "json") return null;
    const saved = missionHistorySchema.safeParse(document.value);
    return saved.data ?? null;
  } catch (error) {
    console.warn("mission control: could not load history:", error);
    return null;
  }
}
