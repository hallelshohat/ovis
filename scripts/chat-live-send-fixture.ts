import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { createServer } from "../apps/host/index.ts";
import { herdrAcceptsConnection, herdrRpc, workspaceCreate } from "../apps/host/herdr/client.ts";
import { shellQuote } from "../apps/host/services/access/machine-security.ts";
import { checkLiveSend } from "./chat-live-send.ts";
import { chromePath } from "./chrome-path.ts";
import { testShellEnv } from "./test-shell.ts";

const EARLIER = "The Codex test pane has enough matching transcript text to prove which conversation it is showing.";
const APPEND = { prompt: "Check the active rollout", reply: "The active rollout was appended." };
const ROTATE = { prompt: "Check the new rollout", reply: "The replacement rollout was discovered." };
const READY_MS = 10_000;
const READY_POLL_MS = 50;

export async function checkSendFixture(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "chat-send-"));
  const socket = join(root, "h.sock");
  const previousSocket = process.env["HERDR_SOCKET"];
  const previousBoard = process.env["HERDR_PROJECTS_BIN"];
  let herdr: ReturnType<typeof startHerdr> | undefined;
  let app: ReturnType<typeof createServer> | undefined;
  let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
  try {
    const fixture = await writeFixture(root);
    herdr = startHerdr({ root, socket });
    process.env["HERDR_SOCKET"] = socket;
    process.env["HERDR_PROJECTS_BIN"] = fixture.board;
    await until(() => herdrAcceptsConnection(socket), "The isolated herdr did not start");
    const { root_pane: { pane_id: paneId } } = await workspaceCreate({ cwd: root, label: "Ovis Chat send regression" }, socket);
    await herdrRpc("pane.send_text", { pane_id: paneId, text: `${shellQuote(process.execPath)} ${shellQuote(fixture.codex)}\n` }, socket);
    await until(async () => {
      const { read } = await herdrRpc<{ read: { text: string } }>("pane.read", { pane_id: paneId, source: "visible", format: "text" }, socket);
      return read.text.includes("• The Codex test pane");
    }, "The Codex fixture did not start");
    await herdrRpc("pane.report_agent", { pane_id: paneId, source: "manual", agent: "codex", state: "idle" }, socket);
    app = createServer({ port: 0, hostname: "127.0.0.1", token: "", stateDir: join(root, "state"), codexHome: fixture.home,
      tailscaleOwner: null, registerBridge: false, herdrProfiles: async () => [] });
    browser = await chromium.launch({ executablePath: chromePath() });
    const url = new URL(`http://127.0.0.1:${app.port}`);
    const evidenceDir = process.env["UI_EVIDENCE_DIR"];
    if (evidenceDir) await mkdir(evidenceDir, { recursive: true });
    await checkLiveSend({ browser, url, paneId, messages: [], recover: { width: 390, evidenceDir } });
    await checkLiveSend({ browser, url, paneId, messages: [APPEND, ROTATE], recover: { width: 1440, evidenceDir } });
  } finally {
    try {
      const cleanup = await Promise.allSettled([browser?.close(), app?.stop()]);
      const failed = cleanup.find((result) => result.status === "rejected");
      if (failed) throw failed.reason;
    } finally {
      herdr?.kill();
      await herdr?.exited;
      for (const [name, value] of [["HERDR_SOCKET", previousSocket], ["HERDR_PROJECTS_BIN", previousBoard]] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(root, { recursive: true, force: true });
    }
  }
}

function startHerdr({ root, socket }: { root: string; socket: string }) {
  const bin = process.env["OVIS_HERDR_BIN"] ?? Bun.which("herdr");
  assert.ok(bin, "The Chat send fixture requires herdr");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HERDR|OMO|SENPI|PI)_/.test(name)));
  return Bun.spawn([bin, "server"], { env: { ...env, ...testShellEnv(root), XDG_CONFIG_HOME: root, ZDOTDIR: root, HERDR_SOCKET_PATH: socket },
    stdout: "ignore", stderr: "inherit", stdin: "ignore" });
}

async function writeFixture(root: string) {
  const home = join(root, "codex-store");
  const sessions = join(home, "sessions");
  await mkdir(sessions, { recursive: true });
  const rollout = join(sessions, "rollout.jsonl");
  const replacement = join(sessions, "rollout-new.jsonl");
  const next = join(root, "next.jsonl");
  const append = join(root, "append.jsonl");
  const codex = join(root, "codex");
  const board = join(root, "board");
  const initial = { prompt: "Earlier prompt", reply: EARLIER };
  await writeFile(rollout, rolloutHeader({ root, id: "01a0c7a1-56d9-7e20-9f08-f7a2d973bcbc" }) + turn(initial));
  await writeFile(append, turn(APPEND));
  await writeFile(next, rolloutHeader({ root, id: "01a0c7a1-56d9-7e20-9f08-f7a2d973bcbd" }) + turn(ROTATE));
  const db = new Database(join(home, "state_5.sqlite"));
  try {
    db.exec("CREATE TABLE threads (rollout_path TEXT, cwd TEXT, archived INTEGER, agent_role TEXT, updated_at INTEGER)");
    db.query("INSERT INTO threads VALUES (?, ?, 0, NULL, 1)").run(rollout, root);
  } finally { db.close(); }
  await writeFile(codex, `
import { appendFileSync, closeSync, copyFileSync, openSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const old = ${JSON.stringify(rollout)};
const replacement = ${JSON.stringify(replacement)};
let active = openSync(old, "r");
console.log(${JSON.stringify(`• ${EARLIER}\n\n› \n\n  gpt-5.5 medium · 100% left`)});
for await (const line of createInterface({ input: process.stdin })) {
  if (line.includes(${JSON.stringify(APPEND.prompt)})) {
    appendFileSync(old, readFileSync(${JSON.stringify(append)}));
    console.log(${JSON.stringify(`• ${APPEND.reply}`)});
  }
  if (line.includes(${JSON.stringify(ROTATE.prompt)})) {
    copyFileSync(${JSON.stringify(next)}, replacement);
    closeSync(active);
    active = openSync(replacement, "r");
    console.log(${JSON.stringify(`• ${ROTATE.reply}`)});
  }
}
`);
  await writeFile(join(root, ".zshrc"), "");
  await writeFile(board, "#!/bin/sh\nprintf '%s\\n' '{\"tasks\":[]}'\n", { mode: 0o700 });
  return { home, codex, board };
}

function rolloutHeader({ root, id }: { root: string; id: string }): string {
  return JSON.stringify({ type: "session_meta", payload: { id, cwd: root } }) + "\n";
}

function turn({ prompt, reply }: { prompt: string; reply: string }): string {
  const timestamp = new Date().toISOString();
  return [
    { type: "response_item", timestamp, payload: { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] } },
    { type: "response_item", timestamp, payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: reply }] } },
  ].map((entry) => JSON.stringify(entry)).join("\n") + "\n";
}

async function until(check: () => Promise<boolean>, error: string): Promise<void> {
  const deadline = Date.now() + READY_MS;
  while (!await check()) {
    assert.ok(Date.now() < deadline, error);
    await Bun.sleep(READY_POLL_MS);
  }
}
