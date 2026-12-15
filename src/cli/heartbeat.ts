import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { hookConfigPath, type HookClientId } from "./clients.js";

/**
 * Proof that an app runs handin's hooks, without a test message: every prompt hook leaves a
 * heartbeat, and a chat that joins reads it. Kept apart from the seat files, and never more
 * than once a minute, so a normal prompt costs nothing noticeable.
 */
const QUIET_MS = 60_000;
/** A heartbeat older than the hook config by this much, and this stale, means the app has not run the new hooks yet. */
const STALE_MS = 10 * 60_000;

export type HookStatus = "ok" | "not_set_up" | "restart";

function heartbeatPath(client: HookClientId): string {
  const home = process.env["HANDIN_HOME"]?.trim() || join(homedir(), ".handin-global");
  return join(home, "heartbeat", `${client}.json`);
}

/** Best effort: a failure never touches the user's prompt. */
export async function recordHeartbeat(client: HookClientId, nowMs = Date.now()): Promise<void> {
  try {
    const path = heartbeatPath(client);
    try {
      if (nowMs - (await stat(path)).mtimeMs < QUIET_MS) return;
    } catch {
      // none yet
    }
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify({ at: nowMs, cli_entry: process.argv[1] ?? null }) + "\n", "utf8");
  } catch {
    // ignored
  }
}

/** The app a joining chat names, if it is one whose hooks handin sets up. */
export function hookClientOf(client: string | null | undefined): HookClientId | null {
  const c = (client ?? "").trim().toLowerCase();
  if (c === "claude-code" || c === "claude") return "claude-code";
  if (c === "antigravity") return "antigravity";
  if (c === "codex") return "codex";
  return null;
}

export async function hookStatus(client: HookClientId, nowMs = Date.now()): Promise<HookStatus> {
  let config: string;
  let configMs: number;
  try {
    const path = hookConfigPath(client);
    config = await readFile(path, "utf8");
    configMs = (await stat(path)).mtimeMs;
  } catch {
    return "not_set_up";
  }
  if (!new RegExp(`\\bhook-prompt\\b[^"\\n]*--client\\s+${client}\\b`).test(config)) return "not_set_up";
  let at: number;
  try {
    at = Number((JSON.parse(await readFile(heartbeatPath(client), "utf8")) as { at?: unknown }).at);
  } catch {
    return "restart";
  }
  if (!Number.isFinite(at)) return "restart";
  return at < configMs - 5_000 && nowMs - at > STALE_MS ? "restart" : "ok";
}

/** One line for the user, only when something is missing. */
export function hookStatusLine(client: HookClientId, status: HookStatus): string | null {
  if (status === "not_set_up") return "This app is not set up to get room messages by itself yet: run npx handin once, then restart the app.";
  if (status === "restart") {
    return `Restart this app once so room messages reach it by themselves${client === "codex" ? " (in Codex, also trust handin's hooks under /hooks)" : ""}.`;
  }
  return null;
}
