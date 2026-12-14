import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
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
}

interface SeatsDoc {
  pending: PendingSeat[];
  bindings: Record<string, SeatBinding>;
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
    };
  } catch {
    return { pending: [], bindings: {} };
  }
}

async function writeSeats(doc: SeatsDoc): Promise<void> {
  const file = seatsFilePath();
  await mkdir(dirname(file), { recursive: true });
  const bindings = Object.entries(doc.bindings)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_BINDINGS);
  const out: SeatsDoc = { pending: doc.pending.slice(-MAX_PENDING), bindings: Object.fromEntries(bindings) };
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
  doc.bindings[chatKey] = { member_id: memberId, at: nowMs };
  await writeSeats(doc);
}

export async function forgetSeat(chatKey: string): Promise<void> {
  const doc = await readSeats();
  if (!(chatKey in doc.bindings)) return;
  delete doc.bindings[chatKey];
  await writeSeats(doc);
}

/**
 * Seats from this app that joined within `maxAgeMs` and that no other chat has claimed yet,
 * newest first.
 */
export async function unclaimedPendingSeats(client: string, nowMs: number, maxAgeMs: number): Promise<PendingSeat[]> {
  const doc = await readSeats();
  const claimed = new Set(Object.values(doc.bindings).map((b) => b.member_id));
  const want = client.toLowerCase();
  return doc.pending
    .filter((p) => p.client.toLowerCase().includes(want) && nowMs - p.at <= maxAgeMs && !claimed.has(p.member_id))
    .sort((a, b) => b.at - a.at);
}
