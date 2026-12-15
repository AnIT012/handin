import { lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  DEFAULT_CHAT_POLICY,
  DEFAULT_HUMAN_LABEL,
  projectChat,
  renderGroupStateMarkdown,
  type ChatEvent,
  type ChatPolicy,
  type ChatProjection,
} from "../core/chat.js";
import { scanForSecrets } from "../guard/secret-guard.js";
import { atomicWriteFile, HANDIN_DIR_NAME, makeId, SecretGuardError } from "./folder-store.js";
import {
  generateShortCode,
  normalizeShortCode,
  readRoomRegistry,
  registerRoomEntry,
  resolveSessionRoomDir,
  type RegisteredRoom,
} from "./room-registry.js";

export const GROUP_ROOM_KIND = "group";

export interface GroupRoomMeta {
  schema_version: 2;
  kind: typeof GROUP_ROOM_KIND;
  room_id: string;
  short_code: string;
  name: string;
  topic: string | null;
  human_label: string;
  created_at: number;
  policy: ChatPolicy;
  /** The project the room belongs to (the folder it was opened from), so rooms can be grouped by it. */
  project?: string | null;
}

export class ChatStoreError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ChatStoreError";
    this.code = code;
  }
}

function globalHomeDir(): string {
  return process.env["HANDIN_HOME"]?.trim() || join(homedir(), ".handin-global");
}

/** Default room location: outside any synced project folder to avoid sync-engine file locks. */
export function defaultRoomsBaseDir(): string {
  return join(globalHomeDir(), "rooms");
}

/** Room location when a workspace folder is given explicitly. */
export function workspaceRoomsBaseDir(workspaceDir: string): string {
  return join(resolve(workspaceDir), HANDIN_DIR_NAME, "rooms");
}

export function formatCode(code: string): string {
  return `#${normalizeShortCode(code)}`;
}

/** member_id embeds the room code so every call can find its room from the id alone. */
export function makeMemberId(code: string, nowMs?: number): string {
  return `mb_${normalizeShortCode(code)}_${makeId("evt", nowMs).slice(4)}`;
}

export function codeFromMemberId(memberId: string): string | null {
  const m = /^mb_([0-9A-Z]{4})_[0-9A-Z]+$/.exec(memberId.trim());
  return m?.[1] ?? null;
}

export interface CreateGroupRoomOptions {
  name: string;
  topic?: string | null;
  workspaceDir?: string | null;
  policy?: Partial<ChatPolicy>;
  humanLabel?: string | null;
  project?: string | null;
  nowMs?: number;
}

export async function createGroupRoom(
  options: CreateGroupRoomOptions,
): Promise<{ roomDir: string; meta: GroupRoomMeta }> {
  const nowMs = options.nowMs ?? Date.now();
  const reg = await readRoomRegistry();
  const code = generateShortCode(new Set(reg.rooms.map((r) => normalizeShortCode(r.code))));
  const base = options.workspaceDir ? workspaceRoomsBaseDir(options.workspaceDir) : defaultRoomsBaseDir();
  const roomDir = join(base, code);

  await mkdir(join(roomDir, "events"), { recursive: true });
  await mkdir(join(roomDir, "cursors"), { recursive: true });
  await mkdir(join(roomDir, "artifacts"), { recursive: true });

  const meta: GroupRoomMeta = {
    schema_version: 2,
    kind: GROUP_ROOM_KIND,
    room_id: makeId("rm", nowMs),
    short_code: code,
    name: options.name.trim() || "handin room",
    topic: options.topic?.trim() || null,
    human_label: options.humanLabel?.trim() || DEFAULT_HUMAN_LABEL,
    created_at: nowMs,
    policy: { ...DEFAULT_CHAT_POLICY, ...(options.policy ?? {}) },
    project: options.project?.trim() || null,
  };
  await atomicWriteFile(join(roomDir, "room.json"), JSON.stringify(meta, null, 2) + "\n");
  await registerRoomEntry({
    code,
    name: meta.name,
    rootDir: options.workspaceDir ? resolve(options.workspaceDir) : base,
    roomDir,
    ...(meta.topic ? { lastTopic: meta.topic } : {}),
    nowMs,
  });
  await writeGroupState(roomDir, meta, projectChat([], { human_label: meta.human_label }));
  return { roomDir, meta };
}

export async function readGroupMeta(roomDir: string): Promise<GroupRoomMeta> {
  let raw: string;
  try {
    raw = await readFile(join(roomDir, "room.json"), "utf8");
  } catch {
    throw new ChatStoreError("ROOM_NOT_FOUND", "Room not found. Check the #CODE or call handin_join without a code to create one.");
  }
  const meta = JSON.parse(raw) as Partial<GroupRoomMeta>;
  if (meta.kind !== GROUP_ROOM_KIND) {
    throw new ChatStoreError(
      "NOT_A_GROUP_ROOM",
      "This #CODE belongs to a v0.2 baton session, not a group room. Call handin_join without a code to create a new group room.",
    );
  }
  return meta as GroupRoomMeta;
}

/** Resolves a #CODE (or a member_id) to its group room. */
export async function openGroupRoom(codeOrMemberId: string): Promise<{ roomDir: string; meta: GroupRoomMeta }> {
  const fromMember = codeFromMemberId(codeOrMemberId);
  const code = normalizeShortCode(fromMember ?? codeOrMemberId);
  if (!/^[0-9A-Z]{4}$/.test(code)) {
    throw new ChatStoreError("INVALID_CODE", `'${codeOrMemberId}' is not a 4-character #CODE or member_id.`);
  }
  const reg = await readRoomRegistry();
  const hit = reg.rooms.find((r) => normalizeShortCode(r.code) === code);
  const candidates = [
    ...(hit ? [hit.room_dir] : []),
    join(defaultRoomsBaseDir(), code),
  ];
  for (const dir of candidates) {
    try {
      const meta = await readGroupMeta(dir);
      return { roomDir: dir, meta };
    } catch (e) {
      if (e instanceof ChatStoreError && e.code === "NOT_A_GROUP_ROOM") throw e;
    }
  }
  // Fall back to the legacy resolver (handles names/paths) for a clearer error.
  const legacyDir = await resolveSessionRoomDir(`#${code}`);
  const meta = await readGroupMeta(legacyDir);
  return { roomDir: legacyDir, meta };
}

export async function readChatEvents(roomDir: string): Promise<ChatEvent[]> {
  const dir = join(roomDir, "events");
  let files: string[];
  try {
    files = await readdir(dir);
  } catch {
    return [];
  }
  const events: ChatEvent[] = [];
  for (const f of files.filter((n) => n.endsWith(".json")).sort()) {
    try {
      events.push(JSON.parse(await readFile(join(dir, f), "utf8")) as ChatEvent);
    } catch {
      // A half-synced file is skipped and picked up on the next read.
    }
  }
  return events;
}

/** Cheap change detector for waiting loops (no JSON parsing). */
export async function countChatEvents(roomDir: string): Promise<number> {
  try {
    return (await readdir(join(roomDir, "events"))).filter((n) => n.endsWith(".json")).length;
  } catch {
    return 0;
  }
}

export async function loadChat(
  roomDir: string,
  meta?: GroupRoomMeta,
): Promise<{ meta: GroupRoomMeta; events: ChatEvent[]; projection: ChatProjection }> {
  const m = meta ?? (await readGroupMeta(roomDir));
  const events = await readChatEvents(roomDir);
  return { meta: m, events, projection: projectChat(events, { human_label: m.human_label }) };
}

async function writeGroupState(roomDir: string, meta: GroupRoomMeta, proj: ChatProjection): Promise<void> {
  const md = renderGroupStateMarkdown(
    { code: formatCode(meta.short_code), name: meta.name, topic: meta.topic, policy: meta.policy },
    proj,
  );
  await atomicWriteFile(join(roomDir, "STATE.md"), md);
}

export async function readGroupStateMarkdown(roomDir: string): Promise<string> {
  try {
    return await readFile(join(roomDir, "STATE.md"), "utf8");
  } catch {
    const { meta, projection } = await loadChat(roomDir);
    return renderGroupStateMarkdown(
      { code: formatCode(meta.short_code), name: meta.name, topic: meta.topic, policy: meta.policy },
      projection,
    );
  }
}

function scanEventForSecrets(event: ChatEvent): void {
  if (event.kind !== "message_posted") return;
  const scan = scanForSecrets({
    paths: event.attachments,
    texts: [{ location: "message.body", content: event.body }],
  });
  if (!scan.clean) throw new SecretGuardError(scan.findings);
}

/** Appends one immutable event file (Secret Guard first), then recompiles STATE.md. */
export async function appendChatEvent(
  roomDir: string,
  meta: GroupRoomMeta,
  event: ChatEvent,
): Promise<ChatProjection> {
  if (meta.policy.secret_guard) scanEventForSecrets(event);
  const file = `${event.event_id}_${event.kind}.json`;
  await atomicWriteFile(join(roomDir, "events", file), JSON.stringify(event, null, 2) + "\n");
  const { projection } = await loadChat(roomDir, meta);
  await writeGroupState(roomDir, meta, projection);

  const names = Object.values(projection.members)
    .filter((m) => m.left_at === null)
    .map((m) => `${m.name} (${[m.client, m.project, m.chat_title].filter(Boolean).join(" · ")})`);
  const last = projection.messages[projection.messages.length - 1];
  const reg = await readRoomRegistry();
  const prev = reg.rooms.find((r) => normalizeShortCode(r.code) === meta.short_code);
  await registerRoomEntry({
    code: meta.short_code,
    name: meta.name,
    rootDir: prev?.root_dir ?? resolve(roomDir, ".."),
    roomDir,
    partners: names,
    ...(meta.topic ? { lastTopic: meta.topic } : {}),
    ...(last ? { lastSummary: `${last.from}: ${last.body.slice(0, 280)}` } : {}),
    nowMs: event.at,
  });
  return projection;
}

interface CursorDoc {
  last_read_seq: number;
  last_seen_at: number | null;
}

async function readCursorDoc(roomDir: string, memberId: string): Promise<CursorDoc> {
  try {
    const raw = JSON.parse(await readFile(join(roomDir, "cursors", `${memberId}.json`), "utf8")) as Partial<CursorDoc>;
    return {
      last_read_seq: typeof raw.last_read_seq === "number" ? raw.last_read_seq : 0,
      last_seen_at: typeof raw.last_seen_at === "number" ? raw.last_seen_at : null,
    };
  } catch {
    return { last_read_seq: 0, last_seen_at: null };
  }
}

export async function readCursor(roomDir: string, memberId: string): Promise<number> {
  return (await readCursorDoc(roomDir, memberId)).last_read_seq;
}

/** When this member's chat last used the room (read, post or join), or null if never recorded. */
export async function readLastSeen(roomDir: string, memberId: string): Promise<number | null> {
  return (await readCursorDoc(roomDir, memberId)).last_seen_at;
}

/** Moves the read position forward (never back) and records that the member's chat is alive. */
export async function writeCursor(
  roomDir: string,
  memberId: string,
  lastReadSeq: number,
  nowMs: number = Date.now(),
): Promise<void> {
  await mkdir(join(roomDir, "cursors"), { recursive: true });
  const current = await readCursorDoc(roomDir, memberId);
  const next: CursorDoc = { last_read_seq: Math.max(current.last_read_seq, lastReadSeq), last_seen_at: nowMs };
  await atomicWriteFile(join(roomDir, "cursors", `${memberId}.json`), JSON.stringify(next) + "\n");
}

/**
 * Puts a member's cursor back to exactly this seq. Only for a member that posts without reading
 * (the background partner): posting marks everything up to then as read, including messages its
 * agent never saw.
 */
export async function rewindCursor(roomDir: string, memberId: string, lastReadSeq: number, nowMs: number = Date.now()): Promise<void> {
  await mkdir(join(roomDir, "cursors"), { recursive: true });
  const next: CursorDoc = { last_read_seq: lastReadSeq, last_seen_at: nowMs };
  await atomicWriteFile(join(roomDir, "cursors", `${memberId}.json`), JSON.stringify(next) + "\n");
}

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Binary attachments are only accepted for these (screenshots, PDFs); other binaries cannot be scanned. */
const BINARY_ATTACHMENT_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf"]);

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Folders attachments may be read from: the MCP server's workspace, the OS temp
 * folder, plus any extra roots in HANDIN_ATTACH_ROOTS (path-delimiter separated).
 */
export function defaultAttachmentRoots(workspaceDir: string): string[] {
  const extra = (process.env["HANDIN_ATTACH_ROOTS"] ?? "")
    .split(delimiter)
    .map((p) => p.trim())
    .filter(Boolean);
  return [workspaceDir, tmpdir(), ...extra].map((p) => resolve(p));
}

/**
 * Copies a local file into the room's artifacts/ after Secret Guard checks the
 * full real path and the content. Only files under `allowedRoots` are read;
 * symlinks, oversize files and unscannable binaries are refused.
 * Returns the stored relative path.
 */
export async function saveChatAttachment(
  roomDir: string,
  meta: GroupRoomMeta,
  sourcePath: string,
  allowedRoots: readonly string[],
  nowMs?: number,
): Promise<string> {
  const abs = resolve(sourcePath);
  const name = basename(abs);
  let linkInfo;
  try {
    linkInfo = await lstat(abs);
  } catch {
    throw new ChatStoreError("ATTACHMENT_NOT_FOUND", `Attachment not found: ${name}`);
  }
  if (linkInfo.isSymbolicLink()) {
    throw new ChatStoreError("ATTACHMENT_SYMLINK", `Symbolic links cannot be attached: ${name}`);
  }
  const real = await realpath(abs);
  const roots = await Promise.all(allowedRoots.map((r) => realpath(r).catch(() => resolve(r))));
  if (!roots.some((root) => isInside(real, root))) {
    throw new ChatStoreError(
      "ATTACHMENT_OUTSIDE_WORKSPACE",
      `Attachment '${name}' is outside the allowed folders (this workspace and the temp folder). Copy it into the workspace first, or add its folder to HANDIN_ATTACH_ROOTS.`,
    );
  }
  if (meta.policy.secret_guard) {
    const pathScan = scanForSecrets({ paths: [real] });
    if (!pathScan.clean) throw new SecretGuardError(pathScan.findings);
  }
  const info = await stat(real);
  if (!info.isFile()) throw new ChatStoreError("ATTACHMENT_NOT_FILE", `Attachment is not a file: ${name}`);
  if (info.size > MAX_ATTACHMENT_BYTES) {
    throw new ChatStoreError("ATTACHMENT_TOO_LARGE", `Attachment '${name}' is larger than ${MAX_ATTACHMENT_BYTES} bytes.`);
  }
  const data = await readFile(real);
  if (data.includes(0)) {
    if (!BINARY_ATTACHMENT_EXTENSIONS.has(extname(name).toLowerCase())) {
      throw new ChatStoreError(
        "ATTACHMENT_BINARY_REFUSED",
        `Binary file '${name}' cannot be checked by Secret Guard. Only images and PDFs may be attached as binaries.`,
      );
    }
  } else if (meta.policy.secret_guard) {
    const scan = scanForSecrets({ texts: [{ location: name, content: data.toString("utf8") }] });
    if (!scan.clean) throw new SecretGuardError(scan.findings);
  }
  const safe = name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64) || "file";
  const stored = `${makeId("art", nowMs)}_${safe}`;
  await mkdir(join(roomDir, "artifacts"), { recursive: true });
  await atomicWriteFile(join(roomDir, "artifacts", stored), data);
  return `artifacts/${stored}`;
}

export interface GroupRoomSummary {
  code: string;
  name: string;
  topic: string | null;
  members: string[];
  last_message: string | null;
  updated_at: number;
  kind: "group" | "legacy";
  /** The room's project (null for rooms opened before it was kept). */
  project: string | null;
}

/** Lists rooms known to this machine (newest first); legacy v0.2 sessions are flagged. */
export async function listRooms(query?: string): Promise<GroupRoomSummary[]> {
  const reg = await readRoomRegistry();
  const q = query?.trim().toLowerCase() ?? "";
  const out: GroupRoomSummary[] = [];
  for (const r of [...reg.rooms].sort((a, b) => b.updated_at - a.updated_at)) {
    const found = await roomKind(r);
    if (!found) continue;
    const { kind } = found;
    const summary: GroupRoomSummary = {
      code: formatCode(r.code),
      name: r.name,
      topic: r.last_topic ?? null,
      members: r.partners ?? [],
      last_message: r.last_summary ?? null,
      updated_at: r.updated_at,
      kind,
      project: found.project,
    };
    if (q) {
      const haystack = [summary.code, summary.name, summary.project ?? "", summary.topic ?? "", summary.last_message ?? "", ...summary.members]
        .join("\n")
        .toLowerCase();
      let hit = haystack.includes(q);
      if (!hit && kind === "group") {
        const events = await readChatEvents(r.room_dir);
        hit = events.some((e) => e.kind === "message_posted" && e.body.toLowerCase().includes(q));
      }
      if (!hit) continue;
    }
    out.push(summary);
  }
  return out;
}

async function roomKind(r: RegisteredRoom): Promise<{ kind: "group" | "legacy"; project: string | null } | null> {
  try {
    const raw = JSON.parse(await readFile(join(r.room_dir, "room.json"), "utf8")) as { kind?: string; project?: unknown };
    return { kind: raw.kind === GROUP_ROOM_KIND ? "group" : "legacy", project: typeof raw.project === "string" && raw.project ? raw.project : null };
  } catch {
    return null;
  }
}

