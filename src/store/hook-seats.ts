import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { registryFilePath } from "./room-registry.js";

/**
 * Which room seat belongs to which open chat, for the Stop hook.
 *
 * The hook only sees the app's own id for the chat (Claude Code's session_id, Antigravity's
 * conversationId). The MCP server only sees the member_id. A seat that joined recently is
 * "pending" until the first Stop hook of a chat from the same app picks it up and binds it.
 */
export interface PendingSeat {
  member_id: string;
  client: string;
  cwd: string;
  at: number;
}

export interface SeatBinding {
  member_id: string;
  at: number;
  /** Every seat this chat has used (design room, debug room...), so a long chat keeps watching them all. */
  held?: string[];
}

/** What the hook last did for a chat: the newest message it woke the chat for, and so on. */
export interface WakeRecord {
  member_id: string;
  /** Newest room seq this chat was woken for. Not woken again for the same messages. */
  seq: number;
  /** Seqs a wake-up carried, to check once that the chat showed them to the user. */
  delivered: number[];
  /** The unshown messages the hook already asked about once, so it never asks twice. */
  nag: string | null;
  at: number;
}

interface SeatsDoc {
  pending: PendingSeat[];
  bindings: Record<string, SeatBinding>;
  wakes: Record<string, WakeRecord>;
}

const MAX_PENDING = 50;
const MAX_BINDINGS = 200;

function seatsFilePath(): string {
  return join(dirname(registryFilePath()), "hook-seats.json");
}

async function readSeats(): Promise<SeatsDoc> {
  try {
    const doc = JSON.parse(await readFile(seatsFilePath(), "utf8")) as Partial<SeatsDoc>;
    return {
      pending: Array.isArray(doc.pending) ? doc.pending : [],
      bindings: doc.bindings && typeof doc.bindings === "object" ? doc.bindings : {},
      wakes: doc.wakes && typeof doc.wakes === "object" ? doc.wakes : {},
    };
  } catch {
    return { pending: [], bindings: {}, wakes: {} };
  }
}

async function writeSeats(doc: SeatsDoc): Promise<void> {
  const file = seatsFilePath();
  await mkdir(dirname(file), { recursive: true });
  const bindings = Object.entries(doc.bindings)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_BINDINGS);
  const wakes = Object.entries(doc.wakes)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_BINDINGS);
  const out: SeatsDoc = { pending: doc.pending.slice(-MAX_PENDING), bindings: Object.fromEntries(bindings), wakes: Object.fromEntries(wakes) };
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, JSON.stringify(out, null, 2) + "\n", "utf8");
  await rename(tmp, file);
}

/** Called by handin_join: this seat may soon be claimed by the Stop hook of the same chat. */
export async function recordPendingSeat(seat: PendingSeat): Promise<void> {
  const doc = await readSeats();
  doc.pending = doc.pending.filter((p) => p.member_id !== seat.member_id);
  doc.pending.push(seat);
  await writeSeats(doc);
}

export async function readSeatBinding(chatKey: string): Promise<SeatBinding | null> {
  return (await readSeats()).bindings[chatKey] ?? null;
}

export async function bindSeat(chatKey: string, memberId: string, nowMs: number): Promise<void> {
  const doc = await readSeats();
  const prev = doc.bindings[chatKey];
  doc.bindings[chatKey] = { member_id: memberId, at: nowMs, ...(prev?.held ? { held: prev.held } : {}) };
  await writeSeats(doc);
}

/** Remembers every open seat this chat holds, next to the one it used last. */
export async function rememberHeldSeats(chatKey: string, memberIds: string[], nowMs: number): Promise<void> {
  if (memberIds.length === 0) return;
  const doc = await readSeats();
  const prev = doc.bindings[chatKey];
  doc.bindings[chatKey] = { member_id: prev?.member_id ?? memberIds[0]!, at: nowMs, held: memberIds };
  await writeSeats(doc);
}

export async function forgetSeat(chatKey: string): Promise<void> {
  const doc = await readSeats();
  if (!(chatKey in doc.bindings)) return;
  delete doc.bindings[chatKey];
  await writeSeats(doc);
}

function sameDir(a: string, b: string): boolean {
  const norm = (p: string) => resolve(p).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/**
 * Seats from exactly this app that joined within `maxAgeMs` and that no other chat has claimed
 * yet, newest first. When the hook knows the chat's folder, only seats joined from that folder.
 */
export async function unclaimedPendingSeats(
  client: string,
  nowMs: number,
  maxAgeMs: number,
  cwd?: string | null,
): Promise<PendingSeat[]> {
  const doc = await readSeats();
  const claimed = new Set(Object.values(doc.bindings).map((b) => b.member_id));
  const want = client.trim().toLowerCase();
  return doc.pending
    .filter((p) => p.client.trim().toLowerCase() === want && nowMs - p.at <= maxAgeMs && !claimed.has(p.member_id))
    .filter((p) => !cwd || sameDir(p.cwd, cwd))
    .sort((a, b) => b.at - a.at);
}

/** The hook's record for this chat in this seat, or null. */
/** One record per chat and seat: a chat in two rooms keeps both, whichever room it used last. */
function wakeKey(chatKey: string, memberId: string): string {
  return `${chatKey}|${memberId}`;
}

export async function readWake(chatKey: string, memberId: string): Promise<WakeRecord | null> {
  const doc = await readSeats();
  const w = doc.wakes[wakeKey(chatKey, memberId)] ?? doc.wakes[chatKey]; // the second: records from before
  return w && w.member_id === memberId ? w : null;
}

export async function writeWake(chatKey: string, record: WakeRecord): Promise<void> {
  const doc = await readSeats();
  doc.wakes[wakeKey(chatKey, record.member_id)] = record;
  await writeSeats(doc);
}
