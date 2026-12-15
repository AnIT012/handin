import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { monotonicFactory } from "ulid";
import {
  detectExpiredLeases,
  projectRoom,
} from "../core/engine.js";
import { renderStateMarkdown } from "../core/state-md.js";
import {
  DEFAULT_POLICY,
  type RoomEvent,
  type RoomPolicy,
  type RoomProjection,
} from "../core/types.js";
import {
  scanForSecrets,
  type SecretFinding,
} from "../guard/secret-guard.js";
import {
  generateShortCode,
  readRoomRegistry,
  registerRoomEntry,
} from "./room-registry.js";

const nextUlid = monotonicFactory();

export const HANDIN_DIR_NAME = ".handin";

export class SecretGuardError extends Error {
  readonly code = "SECRET_GUARD_BLOCKED";
  readonly findings: SecretFinding[];

  constructor(findings: SecretFinding[]) {
    const summary = findings
      .map((f) => `${f.rule}@${f.location} (${f.redacted_preview})`)
      .join("; ");
    super(`Blocked by Secret Guard: ${summary}`);
    this.name = "SecretGuardError";
    this.findings = findings;
  }
}

export interface RoleBinding {
  chat_id: string;
  client: string;
  bound_at: number;
}

export interface RoomMeta {
  schema_version: 1;
  room_id: string;
  short_code?: string;
  name: string;
  created_at: number;
  policy: RoomPolicy;
  role_bindings?: Record<string, RoleBinding>;
  partner_conversations?: Record<string, string>;
  session_tokens_used?: number;
  token_budget?: number;
}

export function roomDirFromRoot(rootDir: string): string {
  const norm = rootDir.replace(/\\/g, "/");
  if (basename(rootDir) === HANDIN_DIR_NAME || norm.includes(`/${HANDIN_DIR_NAME}/sessions/`)) {
    return rootDir;
  }
  return join(rootDir, HANDIN_DIR_NAME);
}

export function rootDirFromAny(dir: string): string {
  const resolved = resolve(dir);
  const norm = resolved.replace(/\\/g, "/");
  const marker = `/${HANDIN_DIR_NAME}`;
  const idx = norm.indexOf(marker);
  if (idx > 0) {
    return resolve(resolved.slice(0, idx));
  }
  return basename(resolved) === HANDIN_DIR_NAME ? resolve(resolved, "..") : resolved;
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "item";
}

export async function atomicWriteFile(dest: string, data: string | Buffer): Promise<void> {
  const tmp = `${dest}.${process.pid}.${nextUlid()}.tmp`;
  await writeFile(tmp, data);
  const delays = [25, 50, 100, 200, 300];
  for (let i = 0; i <= delays.length; i += 1) {
    try {
      await rename(tmp, dest);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      const retryable = code === "EPERM" || code === "EBUSY" || code === "EACCES";
      if (!retryable) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
      if (i < delays.length) {
        await new Promise((r) => setTimeout(r, delays[i]!));
        continue;
      }
      // Fallback for Windows sync engines (Dropbox/OneDrive) holding dest open during rename:
      try {
        await writeFile(dest, data);
      } finally {
        await unlink(tmp).catch(() => {});
      }
      return;
    }
  }
}

export function makeId(prefix: "evt" | "tsk" | "art" | "rm", nowMs?: number): string {
  return `${prefix}_${nextUlid(nowMs)}`;
}

function lastRoomPointerPath(): string {
  const base = process.env["HANDIN_HOME"]?.trim() || join(homedir(), ".handin-global");
  return join(base, "last-room.txt");
}

export async function rememberLastRoom(roomDir: string): Promise<void> {
  if (process.env["VITEST"]) return;
  try {
    const ptr = lastRoomPointerPath();
    await mkdir(join(ptr, ".."), { recursive: true });
    await writeFile(ptr, roomDir, "utf8");
  } catch {
    // Non-fatal convenience pointer
  }
}

export async function readLastRoom(): Promise<string | null> {
  try {
    const raw = (await readFile(lastRoomPointerPath(), "utf8")).trim();
    return raw || null;
  } catch {
    return null;
  }
}

export interface InitRoomOptions {
  name: string;
  policy?: Partial<RoomPolicy>;
  nowMs?: number;
  isolatedSession?: boolean;
}

/**
 * Initializes an append-only `.handin/` room directory (or `.handin/sessions/<CODE>/`
 * when `isolatedSession: true` so multiple distinct AI chat pairings can coexist in one repo).
 */
export async function initRoom(
  rootDir: string,
  options: InitRoomOptions,
): Promise<{ roomDir: string; meta: RoomMeta; projection: RoomProjection }> {
  const nowMs = options.nowMs ?? Date.now();
  const reg = await readRoomRegistry();
  const shortCode = generateShortCode(new Set(reg.rooms.map((r) => r.code)));
  const cleanRoot = rootDirFromAny(rootDir);
  const roomDir = options.isolatedSession
    ? join(cleanRoot, HANDIN_DIR_NAME, "sessions", shortCode)
    : roomDirFromRoot(rootDir);
  const policy: RoomPolicy = {
    ...DEFAULT_POLICY,
    ...(options.policy ?? {}),
  };

  await mkdir(join(roomDir, "events"), { recursive: true });
  await mkdir(join(roomDir, "artifacts"), { recursive: true });
  await mkdir(join(roomDir, "locks"), { recursive: true });
  await mkdir(join(roomDir, "snapshots"), { recursive: true });

  const roomId = makeId("rm", nowMs);
  const meta: RoomMeta = {
    schema_version: 1,
    room_id: roomId,
    short_code: shortCode,
    name: options.name,
    created_at: nowMs,
    policy,
  };

  await atomicWriteFile(join(roomDir, "room.json"), JSON.stringify(meta, null, 2) + "\n");
  await registerRoomEntry({
    code: shortCode,
    name: options.name,
    rootDir: cleanRoot,
    roomDir,
    nowMs,
  });

  const createdEvent: RoomEvent = {
    event_id: makeId("evt", nowMs),
    kind: "room_created",
    actor: "human",
    at: nowMs,
    room_id: roomId,
    name: options.name,
    policy,
  };

  const projection = await appendEvent(roomDir, createdEvent, nowMs);
  return { roomDir, meta, projection };
}

function extractScanInputFromEvent(event: RoomEvent): {
  paths: string[];
  texts: Array<{ location: string; content: string }>;
} {
  const paths: string[] = [];
  const texts: Array<{ location: string; content: string }> = [];

  switch (event.kind) {
    case "task_created":
      texts.push({ location: "task.goal", content: event.goal });
      for (const c of event.constraints) {
        texts.push({ location: "task.constraint", content: c });
      }
      break;
    case "task_claimed":
      paths.push(...event.locked_paths);
      break;
    case "task_submitted":
      paths.push(...event.touched_files, ...event.artifacts);
      texts.push({ location: "task.result_summary", content: event.result_summary });
      break;
    case "task_paused":
      texts.push(
        { location: "task.pause_reason", content: event.reason },
        { location: "task.decision_prompt", content: event.decision_prompt },
      );
      break;
    case "task_approved":
      if (event.note) texts.push({ location: "task.approval_note", content: event.note });
      break;
    case "task_retried":
      if (event.note) texts.push({ location: "task.retry_note", content: event.note });
      break;
    case "task_cancelled":
      texts.push({ location: "task.cancel_reason", content: event.reason });
      break;
    case "room_created":
    case "role_joined":
    case "lease_expired":
      break;
  }

  return { paths, texts };
}

export async function readRoomMeta(rootDir: string): Promise<RoomMeta> {
  const roomDir = roomDirFromRoot(rootDir);
  const raw = await readFile(join(roomDir, "room.json"), "utf8");
  const meta = JSON.parse(raw) as RoomMeta;
  if (!meta.short_code) {
    const code = await registerRoomEntry({
      name: meta.name,
      rootDir: rootDirFromAny(rootDir),
      roomDir,
    });
    meta.short_code = code;
    await atomicWriteFile(join(roomDir, "room.json"), JSON.stringify(meta, null, 2) + "\n");
  }
  return meta;
}

export async function updateRoomMeta(
  rootDir: string,
  updater: (meta: RoomMeta) => RoomMeta,
): Promise<RoomMeta> {
  const roomDir = roomDirFromRoot(rootDir);
  const current = await readRoomMeta(roomDir);
  const next = updater({ ...current });
  await atomicWriteFile(join(roomDir, "room.json"), JSON.stringify(next, null, 2) + "\n");
  return next;
}

export async function readAllEvents(rootDir: string): Promise<RoomEvent[]> {
  const roomDir = roomDirFromRoot(rootDir);
  const eventsDir = join(roomDir, "events");
  const files = (await readdir(eventsDir))
    .filter((f) => f.endsWith(".json") && !f.endsWith(".tmp"))
    .sort();

  const events: RoomEvent[] = [];
  for (const file of files) {
    const raw = await readFile(join(eventsDir, file), "utf8");
    events.push(JSON.parse(raw) as RoomEvent);
  }
  return events;
}

/**
 * Loads and projects room state from immutable event files.
 * Optionally flushes expired leases if `flushExpired` is true.
 */
export async function loadRoom(
  rootDir: string,
  nowMs: number = Date.now(),
): Promise<{ events: RoomEvent[]; projection: RoomProjection }> {
  const events = await readAllEvents(rootDir);
  const projection = projectRoom(events, nowMs);
  return { events, projection };
}

/**
 * Checks for expired leases at `nowMs` and appends `lease_expired` events so
 * crashed agents never leave tasks or file locks wedged forever.
 */
export async function sweepExpiredLeases(
  rootDir: string,
  nowMs: number = Date.now(),
): Promise<{ expiredCount: number; projection: RoomProjection }> {
  const { projection } = await loadRoom(rootDir, nowMs);
  const expiredEvents = detectExpiredLeases(projection, nowMs, () => makeId("evt", nowMs));
  let latest = projection;
  for (const ev of expiredEvents) {
    latest = await appendEvent(rootDir, ev, nowMs);
  }
  return { expiredCount: expiredEvents.length, projection: latest };
}

/**
 * Appends a single immutable event file to `.handin/events/` and recompiles `STATE.md`.
 * Runs Secret Guard before writing anything to disk.
 */
export async function appendEvent(
  rootDir: string,
  event: RoomEvent,
  nowMs: number = event.at,
): Promise<RoomProjection> {
  const roomDir = roomDirFromRoot(rootDir);
  const meta = await readRoomMeta(roomDir);

  if (meta.policy.secret_guard) {
    const scanInput = extractScanInputFromEvent(event);
    if (scanInput.paths.length > 0 || scanInput.texts.length > 0) {
      const scan = scanForSecrets(scanInput);
      if (!scan.clean) {
        throw new SecretGuardError(scan.findings);
      }
    }
  }

  const filename = `${sanitizeSegment(event.event_id)}_${sanitizeSegment(event.actor)}_${sanitizeSegment(event.kind)}.json`;
  const dest = join(roomDir, "events", filename);
  await atomicWriteFile(dest, JSON.stringify(event, null, 2) + "\n");

  const { projection } = await loadRoom(roomDir, nowMs);
  await atomicWriteFile(join(roomDir, "STATE.md"), renderStateMarkdown(projection));
  await rememberLastRoom(roomDir);

  const partners = Object.values(projection.roles).map((r) =>
    r.client ? `${r.client} (${r.role})` : r.role,
  );
  const orderedTasks = projection.task_order
    .map((id) => projection.tasks[id])
    .filter((t) => t !== undefined);
  const rootTopics = orderedTasks
    .map((t) => t.goal.replace(/^(Continue collaboration with [^:]+:\s*|Follow up on [^:]+:\s*)+/i, "").trim())
    .filter(Boolean);
  const lastTopic = rootTopics[rootTopics.length - 1];
  const criteriaList = orderedTasks
    .flatMap((t) => t.constraints)
    .filter((c) => c.startsWith("Done criteria:"))
    .map((c) => c.slice("Done criteria:".length).trim());
  const doneCriteria = criteriaList[criteriaList.length - 1];
  const summaries = orderedTasks
    .map((t) => t.result_summary?.trim())
    .filter((s): s is string => Boolean(s));
  const lastSummary = summaries[summaries.length - 1];

  const assigned = await registerRoomEntry({
    ...(meta.short_code ? { code: meta.short_code } : {}),
    name: meta.name,
    rootDir: rootDirFromAny(roomDir),
    roomDir,
    partners,
    ...(lastTopic ? { lastTopic } : {}),
    ...(doneCriteria ? { doneCriteria } : {}),
    ...(lastSummary ? { lastSummary } : {}),
    nowMs,
  });
  if (!meta.short_code) {
    meta.short_code = assigned;
    await atomicWriteFile(join(roomDir, "room.json"), JSON.stringify(meta, null, 2) + "\n");
  }
  return projection;
}

export interface SaveArtifactInput {
  filename: string;
  content: string | Buffer;
  nowMs?: number;
}

export interface SavedArtifact {
  artifact_id: string;
  relative_path: string;
  bytes: number;
}

/**
 * Saves an immutable diff, screenshot, or asset into `.handin/artifacts/`.
 * Runs Secret Guard on the filename and (for UTF-8 text payloads) file content.
 */
export async function saveArtifact(
  rootDir: string,
  input: SaveArtifactInput,
): Promise<SavedArtifact> {
  const roomDir = roomDirFromRoot(rootDir);
  const meta = await readRoomMeta(roomDir);

  if (meta.policy.secret_guard) {
    const texts: Array<{ location: string; content: string }> = [];
    if (typeof input.content === "string") {
      texts.push({ location: input.filename, content: input.content });
    } else if (!input.content.includes(0)) {
      // Non-binary buffer: also scan decoded UTF-8 text.
      texts.push({ location: input.filename, content: input.content.toString("utf8") });
    }
    const scan = scanForSecrets({ paths: [input.filename], texts });
    if (!scan.clean) {
      throw new SecretGuardError(scan.findings);
    }
  }

  const artifactId = makeId("art", input.nowMs);
  const safeName = sanitizeSegment(basename(input.filename));
  const storedName = `${artifactId}_${safeName}`;
  const dest = join(roomDir, "artifacts", storedName);
  await atomicWriteFile(dest, input.content);
  const info = await stat(dest);

  return {
    artifact_id: artifactId,
    relative_path: `artifacts/${storedName}`,
    bytes: info.size,
  };
}
