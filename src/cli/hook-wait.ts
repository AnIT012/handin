import { open, stat } from "node:fs/promises";
import { expectsReplyFrom, formatChatMessages, remainingAiTurns, unreadFor } from "../core/chat.js";
import { countChatEvents, formatCode, loadChat, openGroupRoom, readCursor } from "../store/chat-store.js";
import { HOOK_TIMEOUT_S } from "./clients.js";
import { bindSeat, forgetSeat, readSeatBinding, unclaimedPendingSeats } from "../store/hook-seats.js";

/**
 * `handin hook-wait`: runs as the app's Stop hook. When a chat that sits in a handin room is
 * about to end its turn, this waits (no tokens) until someone in the room speaks to it, then
 * tells the app to keep the turn going. Anything unexpected lets the chat stop as usual.
 */
export type HookClient = "claude-code" | "antigravity";

export const HOOK_CLIENTS: readonly HookClient[] = ["claude-code", "antigravity"];

/** Seats that joined this recently can be claimed by a chat's first Stop hook. */
const PENDING_SEAT_MAX_AGE_MS = 10 * 60 * 1000;
const TRANSCRIPT_TAIL_BYTES = 4 * 1024 * 1024;
const MEMBER_ID_RE = /^mb_[0-9A-Z]{4}_[0-9A-Z]{20,32}$/;

export function parseHookInput(text: string): Record<string, unknown> {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function str(input: Record<string, unknown>, ...keys: string[]): string | null {
  for (const k of keys) {
    const v = input[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

/** The app's own id for this chat, prefixed with the app. */
export function chatKeyOf(client: HookClient, input: Record<string, unknown>): string | null {
  const id = client === "claude-code" ? str(input, "session_id", "sessionId") : str(input, "conversationId", "conversation_id");
  return id ? `${client}:${id}` : null;
}

/** The user stopped the chat, it failed, or the app's own limit was hit: never hold it back. */
export function mustStopAtOnce(client: HookClient, input: Record<string, unknown>): boolean {
  if (client === "antigravity") {
    const reason = str(input, "terminationReason");
    return reason !== null && reason !== "NO_TOOL_CALL";
  }
  return false;
}

/**
 * What the hook prints. Antigravity parses strictly: exactly these two keys to continue, `{}` to stop.
 * Claude Code: `decision: "block"` keeps the turn going; no output lets it stop.
 */
export function continueOutput(client: HookClient, reason: string): string {
  return client === "claude-code"
    ? JSON.stringify({ decision: "block", reason })
    : JSON.stringify({ decision: "continue", reason });
}

export function stopOutput(client: HookClient): string {
  return client === "claude-code" ? "" : "{}";
}

function isHandinTool(name: unknown, tool?: string): boolean {
  if (typeof name !== "string") return false;
  const m = /(?:^|__)(handin_(?:join|read|post|leave))$/.exec(name);
  return Boolean(m && (!tool || m[1] === tool));
}

function contentBlocks(entry: unknown): Array<Record<string, unknown>> {
  if (!entry || typeof entry !== "object") return [];
  const message = (entry as Record<string, unknown>)["message"];
  const content = message && typeof message === "object" ? (message as Record<string, unknown>)["content"] : undefined;
  return Array.isArray(content) ? content.filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === "object") : [];
}

function resultText(block: Record<string, unknown>): string {
  const c = block["content"];
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c.map((p) => (p && typeof p === "object" && typeof (p as Record<string, unknown>)["text"] === "string" ? (p as Record<string, string>)["text"] : "")).join("");
  }
  return "";
}

/**
 * member_ids this chat itself used, in order: the `member_id` argument of its own handin tool
 * calls, and the `member_id` that its handin_join calls returned. Text inside messages (where
 * anyone could write an id) is never read.
 */
export function memberIdsFromTranscript(text: string): string[] {
  const out: string[] = [];
  const joinCalls = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue; // the tail may start mid-line
    }
    for (const block of contentBlocks(entry)) {
      if (entry["type"] === "assistant" && block["type"] === "tool_use" && isHandinTool(block["name"])) {
        const input = block["input"] as Record<string, unknown> | undefined;
        const id = input?.["member_id"];
        if (typeof id === "string" && MEMBER_ID_RE.test(id)) out.push(id);
        if (isHandinTool(block["name"], "handin_join") && typeof block["id"] === "string") joinCalls.add(block["id"]);
      } else if (entry["type"] === "user" && block["type"] === "tool_result" && joinCalls.has(String(block["tool_use_id"]))) {
        try {
          const id = (JSON.parse(resultText(block)) as Record<string, unknown>)["member_id"];
          if (typeof id === "string" && MEMBER_ID_RE.test(id)) out.push(id);
        } catch {
          // not a handin result
        }
      }
    }
  }
  return out;
}

/** The last member_id this chat used, from the tail of its transcript. */
export async function lastMemberIdInTranscript(path: string): Promise<string | null | undefined> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return undefined; // no readable transcript
  }
  const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const ids = memberIdsFromTranscript(buf.toString("utf8"));
    return ids.length > 0 ? ids[ids.length - 1]! : null;
  } finally {
    await fh.close();
  }
}

interface Seat {
  memberId: string;
}

async function seatIsOpen(memberId: string): Promise<boolean> {
  try {
    const { roomDir, meta } = await openGroupRoom(memberId);
    const { projection } = await loadChat(roomDir, meta);
    const me = projection.members[memberId];
    return Boolean(me && me.left_at === null && projection.closed === null);
  } catch {
    return false;
  }
}

/** Which room seat this chat holds, or null when the chat is not in an open room. */
export async function findSeat(client: HookClient, input: Record<string, unknown>, nowMs: number): Promise<Seat | null> {
  const key = chatKeyOf(client, input);
  if (!key) return null;

  // 1. The chat's own transcript names the seat it used last (exact, when the app gives a transcript).
  const transcript = str(input, "transcript_path", "transcriptPath");
  // Only Claude Code's transcript layout is known; other apps use the seat they claimed.
  if (transcript && client === "claude-code") {
    const fromTranscript = await lastMemberIdInTranscript(transcript);
    if (fromTranscript !== undefined) {
      if (fromTranscript && (await seatIsOpen(fromTranscript))) {
        await bindSeat(key, fromTranscript, nowMs);
        return { memberId: fromTranscript };
      }
      await forgetSeat(key);
      return null;
    }
  }

  // 2. A seat this chat claimed before.
  const bound = await readSeatBinding(key);
  if (bound) {
    if (await seatIsOpen(bound.member_id)) return { memberId: bound.member_id };
    await forgetSeat(key);
  }

  // 3. A seat from the same app (and the same folder, when the app tells us) that joined
  // recently and nobody has claimed. Only when there is exactly one: with two candidates we
  // cannot tell which chat is which, so neither is held.
  const cwd = str(input, "cwd", "workspaceDir");
  const open: string[] = [];
  for (const p of await unclaimedPendingSeats(client, nowMs, PENDING_SEAT_MAX_AGE_MS, cwd)) {
    if (await seatIsOpen(p.member_id)) open.push(p.member_id);
  }
  if (open.length !== 1) return null;
  await bindSeat(key, open[0]!, nowMs);
  return { memberId: open[0]! };
}

export type SeatCheck =
  | { kind: "wake"; code: string; memberId: string; messages: string }
  | { kind: "gone" }
  | { kind: "quiet" };

/**
 * Wake for an unread message that wants an answer from this chat: anything from the user, or
 * an AI message to it (not marked done) while the AIs still have replies left.
 */
export async function checkSeat(memberId: string): Promise<SeatCheck> {
  try {
    const { roomDir, meta } = await openGroupRoom(memberId);
    const { projection } = await loadChat(roomDir, meta);
    const me = projection.members[memberId];
    if (!me || me.left_at !== null || projection.closed !== null) return { kind: "gone" };
    const unread = unreadFor(projection, memberId, await readCursor(roomDir, memberId));
    const aiTurnsLeft = remainingAiTurns(projection, meta.policy) > 0;
    const wanted = unread.some((m) => expectsReplyFrom(m, me) && (m.author === "human" || aiTurnsLeft));
    const code = formatCode(meta.short_code);
    return wanted ? { kind: "wake", code, memberId, messages: formatChatMessages(unread, code) } : { kind: "quiet" };
  } catch {
    return { kind: "gone" };
  }
}

export function wakeReason(code: string, memberId: string, messages = ""): string {
  return (
    `New message for you in handin room ${code}. ` +
    (messages ? `Show the user these room messages in full, exactly as written:\n\n${messages}\n\n` : "") +
    `Call handin_read with member_id "${memberId}", paste its display for the user, and answer in the room if it is meant for you. ` +
    "Then end your turn as usual: handin keeps listening for the room while you are idle."
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Runs one Stop hook call and returns what to print. Never throws. */
export async function runHookWait(params: {
  client: HookClient;
  stdinText: string;
  maxWaitMs: number;
  pollMs?: number;
}): Promise<string> {
  const { client } = params;
  const stop = stopOutput(client);
  try {
    if (process.env["HANDIN_HOOK"]?.trim().toLowerCase() === "off") return stop;
    const input = parseHookInput(params.stdinText);
    if (mustStopAtOnce(client, input)) return stop;
    const seat = await findSeat(client, input, Date.now());
    if (!seat) return stop;

    const { roomDir } = await openGroupRoom(seat.memberId);
    const deadline = Date.now() + Math.max(0, params.maxWaitMs);
    const pollMs = params.pollMs ?? 1000;
    let lastCount = -1;
    for (;;) {
      const count = await countChatEvents(roomDir);
      if (count !== lastCount) {
        lastCount = count;
        const check = await checkSeat(seat.memberId);
        if (check.kind === "wake") return continueOutput(client, wakeReason(check.code, check.memberId, check.messages));
        if (check.kind === "gone") return stop;
      }
      if (Date.now() >= deadline) return stop;
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())) || 1);
    }
  } catch {
    return stop;
  }
}

/** Default wait per Stop hook call, a little under the timeout written into the app's hook config. */

export function defaultMaxWaitMs(client: HookClient): number {
  return (HOOK_TIMEOUT_S[client] - 30) * 1000;
}

export async function readAllStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(typeof c === "string" ? Buffer.from(c) : (c as Buffer));
  return Buffer.concat(chunks).toString("utf8");
}
