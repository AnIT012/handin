/**
 * How a room message reaches each member right now, shown instead of a "last seen" time alone:
 * a fresh heartbeat or read does not mean the member will answer now (Codex, 2026-12-15).
 *
 * - listening:  its chat's Stop hook is holding the turn on the room: a message wakes it at once.
 * - background: a handin background runner (helper, partner, HQ) is watching for it.
 * - thinking:   that background runner is in the middle of a turn (an answer is on its way).
 * - dropbox:    Claude (Duet) on the phone, through HQ: it reads the room through Dropbox, when it next looks.
 * - next_input: it reads the room only when the user next types in its chat (or calls a read itself).
 */
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readDelegate } from "./delegate.js";

export type MemberReach = "listening" | "thinking" | "background" | "dropbox" | "next_input";

function listeningFile(roomDir: string, memberId: string): string {
  return join(roomDir, "listening", `${memberId}.json`);
}

export function pidAlive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Called by a Stop hook that is about to hold its turn on this room until `untilMs`. */
export async function markListening(roomDir: string, memberId: string, untilMs: number): Promise<void> {
  try {
    await mkdir(join(roomDir, "listening"), { recursive: true });
    await writeFile(listeningFile(roomDir, memberId), JSON.stringify({ until: untilMs, pid: process.pid }), "utf8");
  } catch {
    // only the display is less exact
  }
}

export async function clearListening(roomDir: string, memberId: string): Promise<void> {
  await rm(listeningFile(roomDir, memberId), { force: true }).catch(() => undefined);
}

function thinkingFile(roomDir: string, memberId: string): string {
  return join(roomDir, "listening", `${memberId}.thinking.json`);
}

/** Called by a background runner around one turn of its app. */
export async function markThinking(roomDir: string, memberId: string): Promise<void> {
  try {
    await mkdir(join(roomDir, "listening"), { recursive: true });
    await writeFile(thinkingFile(roomDir, memberId), JSON.stringify({ since: Date.now(), pid: process.pid }), "utf8");
  } catch {
    // only the display is less exact
  }
}

export async function clearThinking(roomDir: string, memberId: string): Promise<void> {
  await rm(thinkingFile(roomDir, memberId), { force: true }).catch(() => undefined);
}

export async function memberReach(roomDir: string, memberId: string, nowMs: number, client?: string): Promise<MemberReach> {
  if (client === "claude-duet") return "dropbox";
  const rec = await readDelegate(roomDir, memberId).catch(() => null);
  if (rec && pidAlive(rec.pid)) {
    try {
      const t = JSON.parse(await readFile(thinkingFile(roomDir, memberId), "utf8")) as { pid?: unknown };
      if (pidAlive(t.pid)) return "thinking";
    } catch {
      // between turns
    }
    return "background";
  }
  try {
    const j = JSON.parse(await readFile(listeningFile(roomDir, memberId), "utf8")) as { until?: unknown; pid?: unknown };
    if (typeof j.until === "number" && j.until > nowMs && pidAlive(j.pid)) return "listening";
  } catch {
    // not listening
  }
  return "next_input";
}
