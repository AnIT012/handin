import { randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";

const CROCKFORD = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface RegisteredRoom {
  code: string;
  name: string;
  root_dir: string;
  room_dir: string;
  partners?: string[];
  last_topic?: string;
  done_criteria?: string;
  last_summary?: string;
  updated_at: number;
}

export interface RoomRegistryDoc {
  last_root_dir: string | null;
  last_room_dir?: string | null;
  rooms: RegisteredRoom[];
}

function globalHomeDir(): string {
  return process.env["HANDIN_HOME"]?.trim() || join(homedir(), ".handin-global");
}

export function registryFilePath(): string {
  return join(globalHomeDir(), "rooms.json");
}

export function normalizeShortCode(raw: string): string {
  return raw
    .trim()
    .replace(/^#/, "")
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1")
    .replace(/[^0-9A-Z]/g, "");
}

export function generateShortCode(existingCodes: Set<string> = new Set()): string {
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const bytes = randomBytes(4);
    let code = "";
    for (let i = 0; i < 4; i += 1) {
      code += CROCKFORD[bytes[i]! % CROCKFORD.length];
    }
    if (!existingCodes.has(code)) return code;
  }
  return "HNDN";
}

export async function readRoomRegistry(): Promise<RoomRegistryDoc> {
  if (process.env["VITEST"] && !process.env["HANDIN_HOME"]) {
    return { last_root_dir: null, last_room_dir: null, rooms: [] };
  }
  try {
    const raw = await readFile(registryFilePath(), "utf8");
    const parsed = JSON.parse(raw) as Partial<RoomRegistryDoc>;
    return {
      last_root_dir: typeof parsed.last_root_dir === "string" ? parsed.last_root_dir : null,
      last_room_dir: typeof parsed.last_room_dir === "string" ? parsed.last_room_dir : null,
      rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
    };
  } catch {
    return { last_root_dir: null, last_room_dir: null, rooms: [] };
  }
}

async function writeRoomRegistry(doc: RoomRegistryDoc): Promise<void> {
  if (process.env["VITEST"] && !process.env["HANDIN_HOME"]) {
    return;
  }
  const file = registryFilePath();
  const payload = JSON.stringify(doc, null, 2) + "\n";
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(tmp, payload, "utf8");
    const delays = [25, 50, 100, 200];
    for (let i = 0; i <= delays.length; i += 1) {
      try {
        await rename(tmp, file);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
        if (!retryable) break;
        if (i < delays.length) {
          await new Promise((r) => setTimeout(r, delays[i]!));
          continue;
        }
        await writeFile(file, payload, "utf8");
      }
    }
  } catch {
    // Non-fatal convenience registry
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

export async function registerRoomEntry(entry: {
  code?: string;
  name: string;
  rootDir: string;
  roomDir: string;
  partners?: string[];
  lastTopic?: string;
  doneCriteria?: string;
  lastSummary?: string;
  nowMs?: number;
}): Promise<string> {
  const doc = await readRoomRegistry();
  const normRoot = resolve(entry.rootDir);
  const normRoom = resolve(entry.roomDir);
  const nowMs = entry.nowMs ?? Date.now();

  const existingIdx = doc.rooms.findIndex((r) => resolve(r.room_dir) === normRoom);
  const prev = existingIdx >= 0 ? doc.rooms[existingIdx] : undefined;
  const usedCodes = new Set(doc.rooms.map((r) => r.code));
  const code =
    entry.code?.trim() ||
    prev?.code ||
    generateShortCode(usedCodes);

  const partners = entry.partners && entry.partners.length > 0 ? entry.partners : prev?.partners;
  const lastTopic = entry.lastTopic?.trim() || prev?.last_topic;
  const doneCriteria = entry.doneCriteria?.trim() || prev?.done_criteria;
  const lastSummary = entry.lastSummary?.trim() || prev?.last_summary;

  const nextEntry: RegisteredRoom = {
    code,
    name: entry.name,
    root_dir: normRoot,
    room_dir: normRoom,
    ...(partners ? { partners } : {}),
    ...(lastTopic ? { last_topic: lastTopic } : {}),
    ...(doneCriteria ? { done_criteria: doneCriteria } : {}),
    ...(lastSummary ? { last_summary: lastSummary } : {}),
    updated_at: nowMs,
  };

  if (existingIdx >= 0) {
    doc.rooms[existingIdx] = nextEntry;
  } else {
    doc.rooms.push(nextEntry);
  }
  doc.last_root_dir = normRoot;
  doc.last_room_dir = normRoom;
  await writeRoomRegistry(doc);
  return code;
}

async function hasRoomJson(dir: string): Promise<boolean> {
  const direct = join(dir, "room.json");
  const nested = join(dir, ".handin", "room.json");
  try {
    await access(direct);
    return true;
  } catch {
    try {
      await access(nested);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Resolves a human-friendly session reference to its exact `room_dir`
 * (supports `<repo>/.handin` AND isolated multi-sessions `<repo>/.handin/sessions/<CODE>`).
 */
export async function resolveSessionRoomDir(
  query: string | undefined,
  fallbackDir: string = process.cwd(),
): Promise<string> {
  const trimmed = query?.trim();
  const doc = await readRoomRegistry();

  if (!trimmed) {
    const envDir = process.env["HANDIN_DIR"]?.trim();
    if (envDir) return resolve(envDir);
    const fb = resolve(fallbackDir);
    // Prefer the most recently updated session belonging to fallbackDir if any exist
    const matchingWorkspace = [...doc.rooms]
      .filter((r) => resolve(r.root_dir) === fb)
      .sort((a, b) => b.updated_at - a.updated_at);
    for (const m of matchingWorkspace) {
      if (await hasRoomJson(m.room_dir)) return resolve(m.room_dir);
    }
    if (await hasRoomJson(fb)) return fb;
    if (doc.last_room_dir && (await hasRoomJson(doc.last_room_dir))) {
      return resolve(doc.last_room_dir);
    }
    if (doc.last_root_dir && (await hasRoomJson(doc.last_root_dir))) {
      return resolve(doc.last_root_dir);
    }
    return fb;
  }

  // 1. Short code match (#A7K2, A7K2, or embedded phrase like "handin #A7K2")
  const embeddedHash = /#([0-9A-Za-z]{4})(?![0-9A-Za-z])/.exec(trimmed);
  if (embeddedHash?.[1]) {
    const targetCode = normalizeShortCode(embeddedHash[1]);
    const byEmbedded = doc.rooms.find((r) => normalizeShortCode(r.code) === targetCode);
    if (byEmbedded) return byEmbedded.room_dir;
  }
  const normCode = normalizeShortCode(trimmed);
  if (trimmed.startsWith("#") || /^[0-9A-Z]{4}$/i.test(trimmed)) {
    const byCode = doc.rooms.find((r) => normalizeShortCode(r.code) === normCode);
    if (byCode) return byCode.room_dir;
  }

  // 2. Session/room name match
  const looksLikePath =
    isAbsolute(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.startsWith(".");
  if (!looksLikePath) {
    const lower = trimmed.toLowerCase();
    const byName = [...doc.rooms]
      .sort((a, b) => b.updated_at - a.updated_at)
      .find((r) => r.name.toLowerCase() === lower);
    if (byName) return byName.room_dir;
  }

  return resolve(trimmed);
}

/**
 * Resolves to the project `root_dir` for backward-compatible callers.
 */
export async function resolveRoomTarget(
  query: string | undefined,
  fallbackDir: string = process.cwd(),
): Promise<string> {
  const dir = await resolveSessionRoomDir(query, fallbackDir);
  const normalized = dir.replace(/\\/g, "/");
  const idx = normalized.indexOf("/.handin");
  return idx > 0 ? resolve(dir.slice(0, idx)) : dir;
}

/**
 * Lists live (existing on disk) collaboration sessions, prioritizing sessions
 * inside `workspaceDir` first, followed by other recent sessions on this machine.
 */
export async function listSavedSessions(workspaceDir: string = process.cwd()): Promise<{
  workspace_sessions: RegisteredRoom[];
  other_recent_sessions: RegisteredRoom[];
}> {
  const doc = await readRoomRegistry();
  const ws = resolve(workspaceDir);
  const alive: RegisteredRoom[] = [];
  for (const r of [...doc.rooms].sort((a, b) => b.updated_at - a.updated_at)) {
    if (await hasRoomJson(r.room_dir)) {
      alive.push(r);
    }
  }
  return {
    workspace_sessions: alive.filter((r) => resolve(r.root_dir) === ws),
    other_recent_sessions: alive.filter((r) => resolve(r.root_dir) !== ws).slice(0, 10),
  };
}
