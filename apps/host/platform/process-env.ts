import { darwinProcess } from "./darwin-process.ts";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";

/**
 * Read a Linux process's NUL-delimited `/proc/<pid>/environ` entries.
 * Returns null when the file cannot be read (non-Linux, gone process, or another user's process).
 */
export async function readLinuxEnviron(pid: number): Promise<string[] | null> {
  if (process.platform !== "linux") return null;
  try {
    return (await readFile(`/proc/${pid}/environ`, "utf8")).split("\0");
  } catch {
    return null;
  }
}

/** Read the process's actual environment, without launching a subprocess. */
export async function readProcessEnviron(pid: number): Promise<string[] | null> {
  return process.platform === "darwin" ? darwinProcess.environment(pid)?.split("\0") ?? null : readLinuxEnviron(pid);
}

/** A process's environment as it started, where the system tells it (Linux). */
export function processEnviron(pid: number): string[] | null {
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0"); } catch { return null; }
}

/** Look up `NAME=value` in a NUL-split environment array; returns null when absent or empty. */
export function envEntry(entries: readonly string[], name: string): string | null {
  const prefix = `${name}=`;
  return entries.find((entry) => entry.startsWith(prefix))?.slice(prefix.length) || null;
}
