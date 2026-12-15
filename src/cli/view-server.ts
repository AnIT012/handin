import { memberReach, type MemberReach } from "./presence.js";
import { readDelegate } from "./delegate.js";
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type FSWatcher } from "node:fs";
import { safeWatch } from "../store/safe-watch.js";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { open as openFile, realpath } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import {
  activeMembers,
  attachmentDisplayName,
  ONE_TASK_HELPER_CLIENTS,
  remainingAiTurns,
  type ChatProjection,
} from "../core/chat.js";
import {
  appendChatEvent,
  countChatEvents,
  formatCode,
  listRooms,
  loadChat,
  openGroupRoom,
  readLastSeen,
  type GroupRoomMeta,
} from "../store/chat-store.js";
import { makeId } from "../store/folder-store.js";

/** A member counts as active when its chat did something in the room this recently. */
export const ACTIVE_WINDOW_MS = 10 * 60 * 1000;

const CODE_RE = /^#?([0-9A-Z]{4})$/i;

export interface ViewMember {
  name: string;
  client: string;
  project: string | null;
  chat_title: string | null;
  active: boolean;
  last_activity: number;
  /** How a message reaches it now; the last activity time is only a footnote to this. */
  reach: MemberReach;
  /** A background AI handin runs (helper, partner, HQ): drawn with a dashed circle. */
  helper: boolean;
}

export type FileKind = "image" | "text" | "pdf" | "other";
export interface ViewFile {
  id: string;
  name: string;
  kind: FileKind;
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
// Shown as text, never run or drawn: .svg and .html are here on purpose (an SVG drawn as an image could carry script).
const TEXT_EXTS = new Set(
  ".md .markdown .txt .log .csv .tsv .json .jsonl .yaml .yml .toml .ini .env.example .xml .svg .html .htm .css .scss .js .mjs .cjs .ts .tsx .jsx .py .rb .go .rs .java .kt .swift .c .h .cpp .hpp .cs .php .sh .bash .zsh .ps1 .bat .sql .diff .patch .lua .r .dart .vue .svelte".split(" "),
);
/** Text previews stop here; the page says the rest was left out. */
export const TEXT_PREVIEW_BYTES = 256 * 1024;

export function fileKind(id: string): FileKind {
  const ext = extname(id).toLowerCase();
  if (IMAGE_TYPES[ext]) return "image";
  if (ext === ".pdf") return "pdf";
  if (TEXT_EXTS.has(ext) || !ext) return "text";
  return "other";
}

export interface ViewMessage {
  seq: number;
  from: string;
  via: string | null;
  human: boolean;
  to: string;
  body: string;
  attachments: string[];
  /** The same attachments, for preview: `id` is the stored file name, served by /api/rooms/<code>/files/<id>. */
  files: ViewFile[];
  done: boolean;
  at: number;
  /** Posted by a background AI handin runs. */
  helper: boolean;
}

export interface ViewRoomSummary {
  code: string;
  topic: string;
  ai_count: number;
  active: boolean;
  closed: boolean;
  updated_at: number;
  /** "Claude · my-app, Antigravity · web" */
  who: string;
  /** Member names, in join order. */
  names: string[];
  /** Those of `names` that are background AIs handin runs. */
  helpers: string[];
  /** The AIs have used up their turns and are waiting for the human. */
  waiting_for_you: boolean;
  /** The project the room belongs to (older rooms: the one most members are in); rooms are grouped by it. */
  project: string | null;
}

export interface ViewRoomDetail {
  code: string;
  topic: string;
  closed: boolean;
  members: ViewMember[];
  messages: ViewMessage[];
  ai_replies_left: number;
  status_line: string;
}

/**
 * Members that are background AIs handin runs, from what handin itself wrote (their client, or
 * their runner's record), never from the name: a helper is called just "Codex".
 */
async function backgroundIds(roomDir: string, proj: ChatProjection): Promise<Set<string>> {
  const out = new Set<string>();
  for (const m of Object.values(proj.members)) {
    if (ONE_TASK_HELPER_CLIENTS.has(m.client) || (await readDelegate(roomDir, m.member_id))) out.add(m.member_id);
  }
  return out;
}

async function memberViews(roomDir: string, proj: ChatProjection, nowMs: number): Promise<ViewMember[]> {
  const out: ViewMember[] = [];
  const bg = await backgroundIds(roomDir, proj);
  for (const m of activeMembers(proj)) {
    const posts = proj.messages.filter((x) => x.member_id === m.member_id).map((x) => x.at);
    const seen = await readLastSeen(roomDir, m.member_id);
    const last = Math.max(m.joined_at, seen ?? 0, ...posts);
    out.push({
      name: m.name,
      client: m.client,
      project: m.project,
      chat_title: m.chat_title,
      active: nowMs - last < ACTIVE_WINDOW_MS,
      last_activity: last,
      reach: await memberReach(roomDir, m.member_id, nowMs, m.client),
      helper: bg.has(m.member_id),
    });
  }
  return out;
}

function mostCommon(values: Array<string | null>): string | null {
  const counts = new Map<string, number>();
  for (const v of values) if (v) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function topicOf(meta: GroupRoomMeta): string {
  return meta.topic ?? meta.name;
}

export async function viewRooms(nowMs = Date.now()): Promise<ViewRoomSummary[]> {
  const out: ViewRoomSummary[] = [];
  for (const r of (await listRooms()).filter((x) => x.kind === "group")) {
    try {
      const { roomDir, meta } = await openGroupRoom(r.code);
      const { projection } = await loadChat(roomDir, meta);
      const members = await memberViews(roomDir, projection, nowMs);
      const closed = projection.closed !== null;
      out.push({
        code: formatCode(meta.short_code),
        topic: topicOf(meta),
        ai_count: members.length,
        active: !closed && members.some((m) => m.active),
        closed,
        updated_at: r.updated_at,
        who: members.map((m) => (m.project ? `${m.name} · ${m.project}` : m.name)).join(", "),
        names: members.map((m) => m.name),
        helpers: members.filter((m) => m.helper).map((m) => m.name),
        waiting_for_you: !closed && remainingAiTurns(projection, meta.policy) === 0,
        project: meta.project ?? mostCommon(members.map((m) => m.project)),
      });
    } catch {
      // A room that cannot be read is left out of the list.
    }
  }
  return out;
}

function statusLine(proj: ChatProjection, meta: GroupRoomMeta): string {
  if (proj.closed) return "This room is closed.";
  const left = remainingAiTurns(proj, meta.policy);
  if (left === 0) return "The AIs are waiting for you to say something.";
  return `${left} more AI ${left === 1 ? "reply" : "replies"} before they wait for you.`;
}

/**
 * Sends one attachment of a room. Only a file that a message in the room carries, only from that
 * room's artifacts/ folder (checked again after resolving links), never drawn or run by the browser:
 * images as images, text (SVG and HTML included) as plain text, the rest as a download, all with
 * nosniff and a sandboxing CSP.
 */
export async function sendRoomFile(res: ServerResponse, code: string, id: string): Promise<void> {
  const notFound = () => sendJson(res, 404, { ok: false, message: "Not found" });
  let roomDir: string;
  try {
    const opened = await openGroupRoom(code);
    roomDir = opened.roomDir;
    const { projection } = await loadChat(roomDir, opened.meta);
    const carried = projection.messages.some((m) => m.attachments.some((p) => (p.split(/[/\\]/).pop() ?? p) === id));
    if (!carried) return notFound();
  } catch {
    return notFound();
  }
  let full: string;
  try {
    const dir = await realpath(join(roomDir, "artifacts"));
    full = await realpath(join(dir, id));
    if (!full.startsWith(dir + sep)) return notFound();
  } catch {
    return notFound();
  }
  const kind = fileKind(id);
  const handle = await openFile(full, "r");
  try {
    const size = (await handle.stat()).size;
    const limit = kind === "text" ? Math.min(size, TEXT_PREVIEW_BYTES) : size;
    const buf = Buffer.alloc(limit);
    await handle.read(buf, 0, limit, 0);
    const headers: Record<string, string> = {
      ...SECURITY_HEADERS,
      "Content-Security-Policy": "default-src 'none'; sandbox",
      "Content-Length": String(limit),
    };
    if (kind === "image") headers["Content-Type"] = IMAGE_TYPES[extname(id).toLowerCase()]!;
    else if (kind === "text") {
      headers["Content-Type"] = "text/plain; charset=utf-8";
      if (limit < size) headers["X-Handin-Truncated"] = String(size);
    } else {
      headers["Content-Type"] = kind === "pdf" ? "application/pdf" : "application/octet-stream";
      headers["Content-Disposition"] = `attachment; filename="${attachmentDisplayName(id).replace(/[^A-Za-z0-9._-]/g, "_")}"`;
    }
    res.writeHead(200, headers);
    res.end(buf);
  } finally {
    await handle.close();
  }
}

export async function viewRoom(code: string, nowMs = Date.now()): Promise<ViewRoomDetail> {
  const { roomDir, meta } = await openGroupRoom(code);
  const { projection } = await loadChat(roomDir, meta);
  const bg = await backgroundIds(roomDir, projection);
  return {
    code: formatCode(meta.short_code),
    topic: topicOf(meta),
    closed: projection.closed !== null,
    members: await memberViews(roomDir, projection, nowMs),
    messages: projection.messages.map((m) => ({
      seq: m.seq,
      from: m.from,
      via: m.via,
      human: m.author === "human",
      to: m.to.includes("all") ? "everyone" : m.to.join(", "),
      body: m.body,
      attachments: m.attachments.map(attachmentDisplayName),
      files: m.attachments.map((p) => {
        const id = p.split(/[/\\]/).pop() ?? p;
        return { id, name: attachmentDisplayName(p), kind: fileKind(id) };
      }),
      done: m.done,
      at: m.at,
      helper: m.member_id !== null && bg.has(m.member_id),
    })),
    ai_replies_left: remainingAiTurns(projection, meta.policy),
    status_line: statusLine(projection, meta),
  };
}

// ---------------------------------------------------------------------------
// Waking a member: open a terminal with Claude Code, or hand back an invite.
// ---------------------------------------------------------------------------

export function inviteText(code: string, name: string): string {
  return `${code} — rejoin this handin room as ${name} and read the new messages.`;
}

/**
 * How to open a new terminal running `handin claude "<prompt>"`. Every value is
 * passed as its own argument or environment variable; none is pasted into a shell line.
 */
export function buildWakeLaunch(
  platform: NodeJS.Platform,
  nodePath: string,
  cliPath: string,
  prompt: string,
): { command: string; args: string[]; env: Record<string, string> } | null {
  if (platform === "win32") {
    // detached:true gives the child its own console window on Windows.
    return { command: nodePath, args: [cliPath, "claude", prompt], env: {} };
  }
  if (platform === "darwin") {
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    return {
      command: "osascript",
      args: ["-e", 'tell application "Terminal" to do script (system attribute "HANDIN_WAKE_CMD")', "-e", 'tell application "Terminal" to activate'],
      env: { HANDIN_WAKE_CMD: [nodePath, cliPath, "claude", prompt].map(q).join(" ") },
    };
  }
  if (platform === "linux") {
    return { command: "x-terminal-emulator", args: ["-e", nodePath, cliPath, "claude", prompt], env: {} };
  }
  return null;
}

function hasClaudeCli(): boolean {
  const finder = process.platform === "win32" ? "where" : "which";
  try {
    return spawnSync(finder, ["claude"], { stdio: "ignore", windowsHide: true }).status === 0;
  } catch {
    return false;
  }
}

export interface WakeResult {
  ok: boolean;
  launched: boolean;
  invite: string;
  message: string;
}

async function wakeMember(code: string, name: string, cliPath: string, allowLaunch: boolean): Promise<WakeResult> {
  const room = await viewRoom(code);
  const member = room.members.find((m) => m.name.toLowerCase() === name.toLowerCase());
  if (!member) return { ok: false, launched: false, invite: "", message: `${name} is not in ${room.code}.` };
  const invite = inviteText(room.code, member.name);
  const isClaude = /claude/i.test(member.client) || /claude/i.test(member.name);
  // Only a request from this computer may open a window on it; a phone gets the line to paste.
  if (allowLaunch && isClaude && hasClaudeCli()) {
    const launch = buildWakeLaunch(process.platform, process.execPath, cliPath, invite);
    if (launch) {
      try {
        const child = spawn(launch.command, launch.args, {
          detached: true,
          stdio: "ignore",
          env: { ...process.env, ...launch.env },
        });
        child.on("error", () => {
          // Falls back to the invite shown in the page.
        });
        child.unref();
        return { ok: true, launched: true, invite, message: `Opened a new Claude Code window for ${member.name}.` };
      } catch {
        // fall through to the invite
      }
    }
  }
  return {
    ok: true,
    launched: false,
    invite,
    message: `Paste this into the ${member.name} chat to bring it back.`,
  };
}

async function reopenRoom(code: string): Promise<void> {
  const { roomDir, meta } = await openGroupRoom(code);
  const nowMs = Date.now();
  await appendChatEvent(roomDir, meta, {
    kind: "room_reopened",
    event_id: makeId("evt", nowMs),
    at: nowMs,
    member_id: null,
    reason: "Reopened from handin view",
  });
}

async function closeRoom(code: string): Promise<void> {
  const { roomDir, meta } = await openGroupRoom(code);
  const nowMs = Date.now();
  await appendChatEvent(roomDir, meta, {
    kind: "room_closed",
    event_id: makeId("evt", nowMs),
    at: nowMs,
    member_id: null,
    reason: "Closed from handin view",
  });
}

// ---------------------------------------------------------------------------
// HTTP server
// ---------------------------------------------------------------------------

export interface ViewServerOptions {
  port?: number;
  lan?: boolean;
  /** Path of the handin CLI entry, used to open `handin claude` windows. */
  cliPath: string;
  token?: string;
  /** Overrides the address to listen on (tests use 127.0.0.1 with lan:true). */
  bindHost?: string;
}

export interface ViewServer {
  server: Server;
  url: string;
  token: string;
  close(): Promise<void>;
}

function sameToken(given: string | null | undefined, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  // Escaping <, > and & keeps JSON inert even if something renders it as HTML.
  const body = JSON.stringify(data).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
  res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
  res.end(body);
}

async function readBody(req: IncomingMessage, limit = 4096): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
}

export async function startViewServer(options: ViewServerOptions): Promise<ViewServer> {
  const token = options.token ?? randomBytes(24).toString("hex");
  const lan = options.lan === true;
  const host = options.bindHost ?? (lan ? "0.0.0.0" : "127.0.0.1");
  let port = 0;
  const streams = new Set<() => void>();

  const server = createServer((req, res) => {
    void handle(req, res).catch((e: unknown) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, message: e instanceof Error ? e.message : String(e) });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    // DNS-rebinding guard: on loopback, only answer requests addressed to loopback.
    if (!lan) {
      const h = (req.headers.host ?? "").toLowerCase();
      if (h !== `127.0.0.1:${port}` && h !== `localhost:${port}`) {
        sendJson(res, 403, { ok: false, message: "Forbidden host" });
        return;
      }
    }

    if (req.method === "GET" && url.pathname === "/") {
      // The page carries the token, so the page itself needs the key: other local programs
      // or users on this computer cannot fetch it just by knowing the port.
      if (!sameToken(url.searchParams.get("t"), token)) {
        res.writeHead(403, { ...SECURITY_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
        res.end("Open the full link printed by `handin view` (it includes the access key).");
        return;
      }
      const nonce = randomBytes(16).toString("base64");
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data: blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      });
      res.end(renderViewHtml(token, nonce));
      return;
    }

    if (!url.pathname.startsWith("/api/")) {
      sendJson(res, 404, { ok: false, message: "Not found" });
      return;
    }

    // Every API call carries the session token. A page on another site cannot read it,
    // and a custom header forces a CORS preflight that this server never approves.
    const given = (req.headers["x-handin-token"] as string | undefined) ?? (url.pathname.endsWith("/stream") ? url.searchParams.get("token") : null);
    if (!sameToken(given, token)) {
      sendJson(res, 401, { ok: false, message: "Missing or wrong token" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/rooms") {
      sendJson(res, 200, { ok: true, rooms: await viewRooms() });
      return;
    }

    // An attachment of this room, only one that a message in it carries, read from its artifacts/ folder.
    const f = /^\/api\/rooms\/([^/]+)\/files\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && f) {
      const fc = CODE_RE.exec(decodeURIComponent(f[1]!));
      const id = decodeURIComponent(f[2]!);
      if (!fc || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/.test(id)) {
        sendJson(res, 404, { ok: false, message: "Not found" });
        return;
      }
      await sendRoomFile(res, `#${fc[1]!.toUpperCase()}`, id);
      return;
    }

    const m = /^\/api\/rooms\/([^/]+)(\/stream|\/wake|\/close|\/reopen)?$/.exec(url.pathname);
    const codeMatch = m ? CODE_RE.exec(decodeURIComponent(m[1]!)) : null;
    if (!m || !codeMatch) {
      sendJson(res, 404, { ok: false, message: "Not found" });
      return;
    }
    const code = `#${codeMatch[1]!.toUpperCase()}`;
    const action = m[2] ?? "";

    if (req.method === "GET" && action === "") {
      sendJson(res, 200, { ok: true, room: await viewRoom(code) });
      return;
    }

    if (req.method === "GET" && action === "/stream") {
      const { roomDir } = await openGroupRoom(code);
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        Connection: "keep-alive",
      });
      let last = -1;
      let busy = false;
      const push = async () => {
        if (busy) return;
        busy = true;
        try {
          const count = await countChatEvents(roomDir);
          if (count !== last) {
            last = count;
            const data = JSON.stringify(await viewRoom(code)).replace(/</g, "\\u003c");
            res.write(`event: room\ndata: ${data}\n\n`);
          }
        } catch {
          // try again on the next tick
        } finally {
          busy = false;
        }
      };
      let watcher: FSWatcher | null = null;
      try {
        watcher = safeWatch(join(roomDir, "events"), () => void push());
      } catch {
        watcher = null;
      }
      const poll = setInterval(() => void push(), 1500);
      const ping = setInterval(() => res.write(": ping\n\n"), 15000);
      const stop = () => {
        clearInterval(poll);
        clearInterval(ping);
        watcher?.close();
        streams.delete(stop);
        res.end();
      };
      streams.add(stop);
      req.on("close", stop);
      await push();
      return;
    }

    if (req.method === "POST" && action === "/wake") {
      const body = await readBody(req);
      const name = typeof body["member"] === "string" ? body["member"] : "";
      const remote = req.socket.remoteAddress ?? "";
      const local = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      sendJson(res, 200, await wakeMember(code, name, options.cliPath, local));
      return;
    }

    if (req.method === "POST" && action === "/reopen") {
      await reopenRoom(code);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && action === "/close") {
      await closeRoom(code);
      sendJson(res, 200, { ok: true });
      return;
    }

    sendJson(res, 405, { ok: false, message: "Method not allowed" });
  }

  const wanted = options.port ?? 4321;
  for (let attempt = 0; ; attempt += 1) {
    const tryPort = wanted === 0 ? 0 : wanted + attempt;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(tryPort, host, () => {
          server.off("error", reject);
          resolve();
        });
      });
      break;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EADDRINUSE" || wanted === 0 || attempt >= 10) throw e;
    }
  }
  port = (server.address() as AddressInfo).port;
  const url = lan ? `http://<this-computer's-address>:${port}/?t=${token}` : `http://127.0.0.1:${port}/?t=${token}`;
  return {
    server,
    url,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        for (const stop of [...streams]) stop();
        server.close(() => resolve());
      }),
  };
}

export function openInBrowser(url: string): void {
  const cmd =
    process.platform === "win32"
      ? { command: "cmd.exe", args: ["/c", "start", "", url] }
      : process.platform === "darwin"
        ? { command: "open", args: [url] }
        : { command: "xdg-open", args: [url] };
  try {
    const child = spawn(cmd.command, cmd.args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", () => {
      // The URL is printed in the terminal as well.
    });
    child.unref();
  } catch {
    // ignore
  }
}

// ---------------------------------------------------------------------------
// The page: watch-only. There is deliberately no message input.
// Everything from the room is inserted with textContent, never as HTML.
// ---------------------------------------------------------------------------

export const VIEW_SCRIPT = `
(function () {
  "use strict";
  var TOKEN = document.getElementById("boot").getAttribute("data-token");
  var $ = function (id) { return document.getElementById(id); };
  var on = function (id, type, fn) { var n = $(id); if (n) n.addEventListener(type, fn); };
  var current = null;
  var stream = null;

  // Words on the page. Japanese when the browser asks for it, English otherwise.
  var lang = (navigator && navigator.language ? String(navigator.language) : "").toLowerCase();
  var JA = lang.indexOf("ja") === 0;
  var T = JA ? {
    active: "\\u52d5\\u3044\\u3066\\u3044\\u308b\\u30eb\\u30fc\\u30e0",
    earlier: "\\u524d\\u306e\\u30eb\\u30fc\\u30e0",
    noProject: "\\u305d\\u306e\\u4ed6",
    empty: "\\u307e\\u3060\\u30eb\\u30fc\\u30e0\\u304c\\u3042\\u308a\\u307e\\u305b\\u3093\\u3002AI \\u306e\\u30c1\\u30e3\\u30c3\\u30c8\\u304b\\u3089\\u958b\\u3051\\u307e\\u3059\\u3002",
    pick: "\\u5de6\\u306e\\u4e00\\u89a7\\u304b\\u3089\\u30eb\\u30fc\\u30e0\\u3092\\u9078\\u3093\\u3067\\u304f\\u3060\\u3055\\u3044\\u3002",
    closeView: "\\u9589\\u3058\\u308b", loading: "\\u8aad\\u307f\\u8fbc\\u307f\\u4e2d\\u2026", fileFailed: "\\u3053\\u306e\\u30d5\\u30a1\\u30a4\\u30eb\\u3092\\u958b\\u3051\\u307e\\u305b\\u3093\\u3067\\u3057\\u305f", cut: "\\u9577\\u3044\\u306e\\u3067\\u3001\\u5148\\u982d\\u306e 256KB \\u3060\\u3051\\u8868\\u793a\\u3057\\u3066\\u3044\\u307e\\u3059",
    rooms: "\\u30eb\\u30fc\\u30e0\\u306e\\u4e00\\u89a7", closeList: "\\u4e00\\u89a7\\u3092\\u9589\\u3058\\u308b",
    nothing: "\\u3053\\u306e\\u30eb\\u30fc\\u30e0\\u3067\\u306f\\u3001\\u307e\\u3060\\u8ab0\\u3082\\u8a71\\u3057\\u3066\\u3044\\u307e\\u305b\\u3093\\u3002",
    you: "\\u3042\\u306a\\u305f",
    everyone: "\\u5168\\u54e1",
    fromChat: function (n) { return n + " \\u306e\\u30c1\\u30e3\\u30c3\\u30c8\\u304b\\u3089"; },
    here: function (names) { return names.join("\\u30fb") + " \\u304c\\u53c2\\u52a0\\u4e2d"; },
    yourTurn: "\\u3042\\u306a\\u305f\\u306e\\u756a\\u3067\\u3059",
    left: function (n) { return ["\\u3042\\u3068 " + n + " \\u56de", "\\u3067\\u3042\\u306a\\u305f\\u306e\\u756a\\u3067\\u3059"]; },
    closedRoom: "\\u3053\\u306e\\u30eb\\u30fc\\u30e0\\u306f\\u9589\\u3058\\u3066\\u3044\\u307e\\u3059",
    closedAgo: function (a) { return a + "\\u306b\\u9589\\u3058\\u307e\\u3057\\u305f"; },
    live: "\\u81ea\\u52d5\\u3067\\u66f4\\u65b0\\u4e2d",
    reconnecting: "\\u3064\\u306a\\u304e\\u76f4\\u3057\\u3066\\u3044\\u307e\\u3059",
    connecting: "\\u3064\\u306a\\u3044\\u3067\\u3044\\u307e\\u3059",
    reach: { listening: "\\u3059\\u3050\\u8aad\\u307f\\u307e\\u3059", thinking: "\\u8003\\u3048\\u4e2d", dropbox: "Dropbox \\u7d4c\\u7531\\u3067\\u5c4a\\u304d\\u307e\\u3059", background: "\\u88cf\\u3067\\u5f85\\u6a5f\\u4e2d", next_input: "\\u6b21\\u306b\\u8a71\\u3057\\u304b\\u3051\\u305f\\u6642\\u306b\\u5c4a\\u304d\\u307e\\u3059" },
    seen: function (a) { return "\\u6700\\u7d42\\u78ba\\u8a8d " + a; },
    activeNow: "\\u3044\\u307e\\u52d5\\u3044\\u3066\\u3044\\u307e\\u3059",
    idle: "\\u6b62\\u307e\\u3063\\u3066\\u3044\\u307e\\u3059",
    wake: "\\u547c\\u3073\\u623b\\u3059",
    close: "\\u3053\\u306e\\u30eb\\u30fc\\u30e0\\u3092\\u7d42\\u4e86",
    reopen: "\\u3053\\u306e\\u30eb\\u30fc\\u30e0\\u3092\\u518d\\u958b",
    closeAsk: function (c) { return c + " \\u3092\\u5168\\u54e1\\u5206\\u7d42\\u4e86\\u3057\\u307e\\u3059\\u304b\\uff1f\\u4e2d\\u306e AI \\u306f\\u5f85\\u3064\\u306e\\u3092\\u3084\\u3081\\u307e\\u3059\\u3002\\u4f1a\\u8a71\\u306f\\u6b8b\\u308a\\u3001\\u3042\\u3068\\u304b\\u3089\\u300c\\u3053\\u306e\\u30eb\\u30fc\\u30e0\\u3092\\u518d\\u958b\\u300d\\u3067\\u623b\\u305b\\u307e\\u3059\\u3002"; },
    copy: "\\u30b3\\u30d4\\u30fc", copied: "\\u30b3\\u30d4\\u30fc\\u3057\\u307e\\u3057\\u305f",
    final: "\\u307e\\u3068\\u3081",
    look: "\\u898b\\u305f\\u76ee",
    light: "\\u30e9\\u30a4\\u30c8", dark: "\\u30c0\\u30fc\\u30af", auto: "\\u81ea\\u52d5",
    ago: function (ms) {
      var m = Math.floor(ms / 60000);
      if (m < 1) return "1\\u5206\\u524d";
      if (m < 60) return m + "\\u5206\\u524d";
      var h = Math.floor(m / 60); if (h < 24) return h + "\\u6642\\u9593\\u524d";
      var d = Math.floor(h / 24); if (d < 14) return d + "\\u65e5\\u524d";
      return Math.floor(d / 7) + "\\u9031\\u9593\\u524d";
    }
  } : {
    active: "Active rooms", earlier: "Earlier", noProject: "Other",
    empty: "No rooms yet. Open one from an AI chat.",
    pick: "Pick a room on the left.",
    closeView: "Close", loading: "Loading\\u2026", fileFailed: "Couldn't open this file", cut: "This file is long; showing the first 256 KB",
    rooms: "Rooms", closeList: "Close the list",
    nothing: "Nothing has been said in this room yet.",
    you: "You", everyone: "everyone",
    fromChat: function (n) { return "from " + n + "'s chat"; },
    here: function (names) { return names.join(", ") + " here"; },
    yourTurn: "Your turn",
    left: function (n) { return [n + " more " + (n === 1 ? "reply" : "replies"), " before your turn"]; },
    closedRoom: "This room is closed",
    closedAgo: function (a) { return "Closed " + a; },
    live: "Updating live", reconnecting: "Reconnecting", connecting: "Connecting",
    reach: { listening: "Reads right away", thinking: "Thinking", dropbox: "Gets it through Dropbox", background: "Standing by in the background", next_input: "Gets it when you next type in its chat" },
    seen: function (a) { return "last seen " + a; },
    activeNow: "Active", idle: "Idle", wake: "Wake",
    close: "End this room",
    reopen: "Reopen this room",
    closeAsk: function (c) { return "End " + c + " for everyone? The AIs in it stop waiting. The conversation stays, and you can reopen it from here."; },
    copy: "Copy", copied: "Copied", final: "final",
    look: "Appearance", light: "Light", dark: "Dark", auto: "Auto",
    ago: function (ms) {
      var m = Math.floor(ms / 60000);
      if (m < 1) return "1 min ago";
      if (m < 60) return m + " min ago";
      var h = Math.floor(m / 60); if (h < 24) return h + " h ago";
      var d = Math.floor(h / 24); if (d < 14) return d + " days ago";
      return Math.floor(d / 7) + " weeks ago";
    }
  };
  if (JA && document.documentElement.setAttribute) document.documentElement.setAttribute("lang", "ja");

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text; }
  // Light formatting for message bodies, built from DOM nodes and textContent only: no HTML is ever
  // parsed, so a message cannot inject markup. Headings, **bold**, inline code, code blocks, lists, paragraphs.
  var BT = String.fromCharCode(96);
  function inlineMd(parent, text) {
    var re = new RegExp("(" + BT + "[^" + BT + "]+" + BT + ")|([*][*][^*]+[*][*])", "g");
    var last = 0, m;
    while ((m = re.exec(text))) {
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) parent.appendChild(el("code", "md-code", m[1].slice(1, -1)));
      else parent.appendChild(el("strong", "", m[2].slice(2, -2)));
      last = re.lastIndex;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }
  function renderBody(text) {
    var box = el("div", "msg-body md");
    var lines = String(text).split(/\\r?\\n/);
    var i = 0, para = null, list = null;
    while (i < lines.length) {
      var line = lines[i];
      if (line.trim().indexOf(BT + BT + BT) === 0) {
        para = null; list = null;
        var code = [];
        i++;
        while (i < lines.length && lines[i].trim().indexOf(BT + BT + BT) !== 0) { code.push(lines[i]); i++; }
        i++;
        var pre = el("pre", "md-pre");
        pre.appendChild(el("code", "", code.join("\\n")));
        box.appendChild(pre);
        continue;
      }
      var h = /^(#{1,6})\\s+(.*)$/.exec(line);
      var li = /^\\s*(?:[-*・]|\\d+[.)])\\s+(.*)$/.exec(line);
      if (h) {
        para = null; list = null;
        var hd = el("div", "md-h md-h" + Math.min(h[1].length, 3));
        inlineMd(hd, h[2]);
        box.appendChild(hd);
      } else if (li) {
        para = null;
        var tag = /^\\s*\\d/.test(line) ? "OL" : "UL";
        if (!list || list.tagName !== tag) { list = el(tag.toLowerCase(), "md-list"); box.appendChild(list); }
        var item = el("li", "");
        inlineMd(item, li[1]);
        list.appendChild(item);
      } else if (!line.trim()) {
        para = null; list = null;
      } else {
        list = null;
        if (!para) { para = el("p", "md-p"); box.appendChild(para); } else para.appendChild(document.createElement("br"));
        inlineMd(para, line);
      }
      i++;
    }
    return box;
  }


  function api(path, method, body) {
    var opts = { method: method || "GET", headers: { "x-handin-token": TOKEN } };
    if (body) { opts.headers["content-type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (r) { return r.json(); });
  }

  // Attachments: pictures show as thumbnails, text and code open in a viewer on this page, anything
  // else downloads. Files come from the token-guarded /files route as blobs, never as page markup.
  var thumbs = {};
  var viewer = null;
  function fileUrl(f) { return "/api/rooms/" + encodeURIComponent(current) + "/files/" + encodeURIComponent(f.id); }
  function getFile(f) {
    return fetch(fileUrl(f), { headers: { "x-handin-token": TOKEN } }).then(function (r) {
      if (!r.ok) throw new Error("status " + r.status);
      return r;
    });
  }
  function blobUrl(f) {
    var key = current + "/" + f.id;
    if (!thumbs[key]) thumbs[key] = getFile(f).then(function (r) { return r.blob(); }).then(function (b) { return URL.createObjectURL(b); });
    return thumbs[key];
  }
  function closeViewer() {
    if (!viewer) return;
    if (viewer.parentNode) viewer.parentNode.removeChild(viewer);
    viewer = null;
  }
  function openViewer(title, fill) {
    closeViewer();
    var box = el("div", "viewer");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-modal", "true");
    box.setAttribute("aria-label", title);
    var panel = el("div", "viewer-panel");
    var head = el("div", "viewer-head");
    head.appendChild(el("span", "viewer-title", title));
    var x = el("button", "viewer-close", "×");
    x.setAttribute("aria-label", T.closeView);
    x.addEventListener("click", closeViewer);
    head.appendChild(x);
    panel.appendChild(head);
    var body = el("div", "viewer-body");
    panel.appendChild(body);
    box.appendChild(panel);
    box.addEventListener("click", function (ev) { if (ev.target === box) closeViewer(); });
    document.body.appendChild(box);
    viewer = box;
    x.focus();
    fill(body);
  }
  function failed(body) { body.replaceChildren(el("p", "viewer-note", T.fileFailed)); }
  function showText(f) {
    openViewer(f.name, function (body) {
      body.appendChild(el("p", "viewer-note", T.loading));
      getFile(f).then(function (r) {
        var cut = r.headers.get("x-handin-truncated");
        return r.text().then(function (text) {
          body.replaceChildren();
          if (cut) body.appendChild(el("p", "viewer-note", T.cut));
          if (/[.](md|markdown)$/i.test(f.name)) body.appendChild(renderBody(text));
          else { var pre = el("pre", "md-pre viewer-code"); pre.appendChild(el("code", "", text)); body.appendChild(pre); }
        });
      }).catch(function () { failed(body); });
    });
  }
  function showImage(f) {
    openViewer(f.name, function (body) {
      blobUrl(f).then(function (u) {
        var img = el("img", "viewer-img");
        img.setAttribute("alt", f.name);
        img.src = u;
        body.appendChild(img);
      }).catch(function () { failed(body); });
    });
  }
  function download(f) {
    blobUrl(f).then(function (u) {
      var a = el("a", "");
      a.href = u;
      a.download = f.name;
      document.body.appendChild(a);
      a.click();
      a.parentNode.removeChild(a);
    }).catch(function () { setText("notice", T.fileFailed); });
  }
  function fileChip(f) {
    var b = el("button", "file kind-" + f.kind);
    b.setAttribute("type", "button");
    if (f.kind === "image") {
      b.setAttribute("aria-label", f.name);
      var img = el("img", "thumb");
      img.setAttribute("alt", "");
      blobUrl(f).then(function (u) { img.src = u; }).catch(function () { img.hidden = true; });
      b.appendChild(img);
    }
    b.appendChild(el("span", "file-name", f.name));
    b.addEventListener("click", function () {
      if (f.kind === "image") showImage(f);
      else if (f.kind === "text") showText(f);
      else download(f);
    });
    return b;
  }

  function timeOf(ms) {
    var d = new Date(ms);
    var h = String(d.getHours()); var m = String(d.getMinutes());
    return (h.length < 2 ? "0" + h : h) + ":" + (m.length < 2 ? "0" + m : m);
  }

  // Each member keeps one colour: known apps get their own, others a stable pick.
  var KNOWN = { claude: 0, antigravity: 1, codex: 2, cursor: 3, gemini: 4 };
  function hue(name) {
    var key = String(name).toLowerCase().split(" ")[0];
    if (Object.prototype.hasOwnProperty.call(KNOWN, key)) return KNOWN[key];
    var h = 0;
    for (var i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) % 997;
    return h % 5;
  }
  function initial(name) { var s = String(name).trim(); return s ? s.charAt(0).toUpperCase() : "?"; }
  // A chat and a background AI of the same app share a name, a letter and a colour; the
  // background one's circle is dashed. Older rooms named it "Codex background".
  function face(name, extra, isHelper) {
    var helper = isHelper || / background( \\d+)?$/.test(name) ? " helper" : "";
    return el("span", "face c" + hue(name.replace(/ background( \\d+)?$/, "")) + helper + (extra ? " " + extra : ""), initial(name));
  }
  function faces(names, extra, helpers) {
    var box = el("span", "faces" + (extra ? " " + extra : ""));
    names.slice(0, 4).forEach(function (n) { box.appendChild(face(n, "", (helpers || []).indexOf(n) >= 0)); });
    return box;
  }

  // Appearance: Light / Dark / Auto, kept on this device only.
  function applyTheme(mode) {
    var dark = mode === "dark" || (mode === "auto" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    var theme = $("theme");
    if (!theme) return;
    for (var i = 0; i < theme.children.length; i++) {
      var b = theme.children[i];
      b.setAttribute("aria-pressed", b.getAttribute("data-mode") === mode ? "true" : "false");
      var key = b.getAttribute("data-mode");
      if (key && T[key]) b.textContent = T[key];
    }
  }
  // White by default, even when the OS is dark. Dark or Auto only when picked.
  var savedMode = "light";
  try { savedMode = localStorage.getItem("handin-theme") || "light"; } catch (e) {}
  applyTheme(savedMode);
  on("theme", "click", function (ev) {
    var mode = ev.target && ev.target.getAttribute && ev.target.getAttribute("data-mode");
    if (!mode) return;
    try { localStorage.setItem("handin-theme", mode); } catch (e) {}
    applyTheme(mode);
  });
  on("settings-btn", "click", function () { var s = $("settings"); if (s) s.hidden = !s.hidden; });
  // Narrow screens: the room list slides over the conversation. It closes from its own button, a tap
  // on the dimmed conversation, Esc, or picking a room; with no room picked it stays open (else
  // nothing on screen could open it).
  function setDrawer(open) {
    var a = $("drawer"); if (a) a.setAttribute("data-open", open ? "1" : "0");
    var s = $("scrim"); if (s) s.hidden = !open;
    var m = $("menu-btn"); if (m) m.setAttribute("aria-expanded", open ? "true" : "false");
  }
  on("menu-btn", "click", function () { var a = $("drawer"); setDrawer(!(a && a.getAttribute("data-open") === "1")); });
  on("drawer-close", "click", function () { setDrawer(false); });
  on("scrim", "click", function () { setDrawer(false); });
  document.addEventListener("keydown", function (ev) {
    if (ev.key !== "Escape") return;
    if (viewer) closeViewer();
    else if (current) setDrawer(false);
  });
  on("placeholder-open", "click", function () { setDrawer(true); });
  on("people-btn", "click", function () { var p = $("people"); if (p) p.hidden = !p.hidden; });
  setText("settings-label", T.look);
  setText("placeholder-text", T.pick);
  setText("placeholder-open", T.rooms);
  var dc = $("drawer-close"); if (dc) dc.setAttribute("aria-label", T.closeList);
  var mb = $("menu-btn"); if (mb) mb.setAttribute("aria-label", T.rooms);
  setText("close-room", T.close);
  setText("reopen-room", T.reopen);
  setText("live", T.connecting);

  function roomRow(r) {
    var row = el("button", "room" + (current === r.code ? " selected" : "") + (r.closed ? " closed" : "") + (r.waiting_for_you ? " wait" : ""));
    row.setAttribute("type", "button");
    row.setAttribute("data-code", r.code);
    row.appendChild(faces(r.names && r.names.length ? r.names : ["?"], r.closed ? "muted" : "", r.helpers));
    var text = el("span", "room-text");
    text.appendChild(el("span", "room-topic", r.topic));
    var sub;
    if (r.closed) sub = T.closedAgo(T.ago(Date.now() - r.updated_at));
    else if (r.waiting_for_you) sub = T.yourTurn;
    else sub = r.names && r.names.length ? T.here(r.names) : r.code;
    text.appendChild(el("span", "room-sub", sub));
    row.appendChild(text);
    row.addEventListener("click", function () {
      select(r.code);
      setDrawer(false);
    });
    return row;
  }

  function renderRooms(rooms) {
    var list = $("rooms");
    list.replaceChildren();
    if (rooms.length === 0) {
      list.appendChild(el("p", "empty", T.empty));
      return;
    }
    var open = rooms.filter(function (r) { return !r.closed; });
    var shut = rooms.filter(function (r) { return r.closed; });
    // Rooms of one project together, each project under its name (only when there is more than one).
    var many = rooms.some(function (r) { return (r.project || "") !== (rooms[0].project || ""); });
    function byProject(group) {
      var order = [];
      group.forEach(function (r) { var p = r.project || ""; if (order.indexOf(p) < 0) order.push(p); });
      order.forEach(function (p) {
        if (many) list.appendChild(el("p", "proj", p || T.noProject));
        group.filter(function (r) { return (r.project || "") === p; }).forEach(function (r) { list.appendChild(roomRow(r)); });
      });
    }
    if (open.length) {
      list.appendChild(el("p", "sec", T.active));
      byProject(open);
    }
    if (shut.length) {
      list.appendChild(el("p", "sec", T.earlier));
      byProject(shut);
    }
  }

  function loadRooms() {
    return api("/api/rooms").then(function (j) { if (j && j.ok) renderRooms(j.rooms); });
  }

  function renderMembers(room) {
    var head = $("faces");
    if (head) {
      head.replaceChildren();
      head.appendChild(faces(room.members.map(function (m) { return m.name; }), "big", room.members.filter(function (m) { return m.helper; }).map(function (m) { return m.name; })));
    }
    var list = $("members");
    list.replaceChildren();
    room.members.forEach(function (m) {
      var row = el("div", "member");
      row.appendChild(face(m.name, "", m.helper));
      var text = el("span", "member-text");
      text.appendChild(el("span", "member-name", m.name));
      var context = [m.project, m.chat_title].filter(function (x) { return x; }).join(" \\u00b7 ");
      if (context) text.appendChild(el("span", "member-context", context));
      row.appendChild(text);
      var stateBox = el("span", "member-state" + (m.reach === "listening" || m.reach === "thinking" || m.reach === "background" ? " on" : ""));
      stateBox.appendChild(el("span", "reach", T.reach[m.reach] || T.reach.next_input));
      stateBox.appendChild(el("span", "seen", T.seen(T.ago(Date.now() - m.last_activity))));
      row.appendChild(stateBox);
      if (!m.active && !room.closed) {
        var wake = el("button", "wake", T.wake);
        wake.setAttribute("type", "button");
        wake.addEventListener("click", function () { wakeMember(room.code, m.name); });
        row.appendChild(wake);
      }
      list.appendChild(row);
    });
    var close = $("close-room");
    if (close) close.hidden = room.closed;
    var reopen = $("reopen-room");
    if (reopen) reopen.hidden = !room.closed;
  }

  function renderTimeline(room) {
    var box = $("timeline");
    var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.replaceChildren();
    if (room.messages.length === 0) box.appendChild(el("p", "empty", T.nothing));
    room.messages.forEach(function (m) {
      var item = el("article", "msg" + (m.human ? " human" : ""));
      item.appendChild(m.human ? el("span", "node me", JA ? "\\u3042" : "Y") : el("span", "node c" + hue(m.from.replace(/ background( \\d+)?$/, "")) + (m.helper ? " helper" : ""), initial(m.from)));
      var head = el("header", "msg-head");
      head.appendChild(el("span", "msg-from", m.human ? T.you : m.from));
      if (m.human && m.via) head.appendChild(el("span", "msg-via", T.fromChat(m.via)));
      if (!m.human || m.to !== "everyone") {
        head.appendChild(el("span", "msg-arrow", "\\u2192"));
        head.appendChild(el("span", "msg-to", m.to === "everyone" ? T.everyone : m.to));
      }
      if (m.done) head.appendChild(el("span", "tag", T.final));
      head.appendChild(el("time", "msg-time", timeOf(m.at)));
      item.appendChild(head);
      var card = el("div", "msg-card");
      card.appendChild(renderBody(m.body));
      if (m.files && m.files.length) {
        var files = el("div", "files");
        m.files.forEach(function (f) { files.appendChild(fileChip(f)); });
        card.appendChild(files);
      }
      item.appendChild(card);
      box.appendChild(item);
    });
    box.appendChild(turnBox(room));
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  // The last line of the log says when it comes back to you.
  function turnBox(room) {
    var t = el("div", "turn" + (room.closed ? " closed" : room.ai_replies_left === 0 ? " now" : ""));
    t.appendChild(el("span", "node ghost"));
    var line = el("span", "turn-text");
    if (room.closed) line.appendChild(el("span", "", T.closedRoom));
    else if (room.ai_replies_left === 0) line.appendChild(el("b", "", T.yourTurn));
    else { var p = T.left(room.ai_replies_left); line.appendChild(el("b", "", p[0])); line.appendChild(el("span", "", p[1])); }
    t.appendChild(line);
    return t;
  }

  function renderRoom(room) {
    setText("room-code", room.code);
    setText("room-topic", room.topic);
    var status = $("status");
    if (status) {
      status.textContent = room.status_line;
      status.className = "status" + (room.ai_replies_left === 0 && !room.closed ? " waiting" : "");
    }
    $("main").hidden = false;
    $("placeholder").hidden = true;
    renderMembers(room);
    renderTimeline(room);
  }

  function setLive(ok) {
    var n = $("live");
    if (!n) return;
    n.className = "live" + (ok ? " on" : "");
    n.textContent = ok ? T.live : T.reconnecting;
  }

  function select(code) {
    current = code;
    if (stream) stream.close();
    $("notice").hidden = true;
    var people = $("people"); if (people) people.hidden = true;
    api("/api/rooms/" + encodeURIComponent(code)).then(function (j) { if (j && j.ok) { renderRoom(j.room); setLive(true); } });
    stream = new EventSource("/api/rooms/" + encodeURIComponent(code) + "/stream?token=" + encodeURIComponent(TOKEN));
    stream.addEventListener("room", function (ev) {
      try { renderRoom(JSON.parse(ev.data)); setLive(true); } catch (e) {}
    });
    stream.onerror = function () { setLive(false); };
    loadRooms();
  }

  function showNotice(text, copyText) {
    var n = $("notice");
    n.replaceChildren();
    n.appendChild(el("span", "", text));
    if (copyText) {
      n.appendChild(el("code", "invite", copyText));
      var copy = el("button", "link", T.copy);
      copy.setAttribute("type", "button");
      copy.addEventListener("click", function () {
        if (navigator.clipboard) navigator.clipboard.writeText(copyText).then(function () { copy.textContent = T.copied; });
      });
      n.appendChild(copy);
    }
    n.hidden = false;
  }

  function wakeMember(code, name) {
    api("/api/rooms/" + encodeURIComponent(code) + "/wake", "POST", { member: name }).then(function (j) {
      showNotice(j.message, j.launched ? null : j.invite);
    });
  }

  on("close-room", "click", function () {
    if (!current) return;
    if (!window.confirm(T.closeAsk(current))) return;
    api("/api/rooms/" + encodeURIComponent(current) + "/close", "POST", {}).then(function () { select(current); });
  });

  on("reopen-room", "click", function () {
    if (!current) return;
    api("/api/rooms/" + encodeURIComponent(current) + "/reopen", "POST", {}).then(function () { select(current); loadRooms(); });
  });

  loadRooms().then(function () {
    var first = document.querySelector(".room");
    if (first && !current) select(first.getAttribute("data-code"));
  });
  setInterval(loadRooms, 5000);
})();
`;

// Look: calm white and grey, one pink (#FF2D55) for "your turn" only.
const VIEW_STYLE = `
:root { color-scheme: light; --bg:#FFFFFF; --side:#F7F7F8; --raise:#FFFFFF; --text:#1D1D1F; --sub:#6E6E73; --faint:#AEAEB2; --line:#EBEBEF; --chip:#F4F4F6; --me:#1D1D1F; --me-text:#FFFFFF; --pink:#FF2D55; --pink-line:#FFC2CF; --pink-soft:#FFF0F3; --green:#34C759; --c0:#C9764E; --c1:#6E66D8; --c2:#3FA58A; --c3:#4C8FD6; --c4:#B5679E; --mute:#C7C7CC; }
[data-theme="dark"] { color-scheme: dark; --bg:#000000; --side:#111113; --raise:#1C1C1E; --text:#F5F5F7; --sub:#98989D; --faint:#636366; --line:#2C2C2E; --chip:#2C2C2E; --me:#F5F5F7; --me-text:#1D1D1F; --pink:#FF375F; --pink-line:#6B2638; --pink-soft:#2A1218; --mute:#48484A; }
* { box-sizing:border-box; }
html, body { margin:0; height:100%; background:var(--bg); color:var(--text); font:16px/1.6 "LINE Seed JP", -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", "Segoe UI", "Noto Sans JP", sans-serif; font-feature-settings:"palt"; -webkit-font-smoothing:antialiased; }
button { font:inherit; color:inherit; }
.app { display:grid; grid-template-columns:290px 1fr; height:100vh; height:100dvh; }
#drawer { background:var(--side); display:flex; flex-direction:column; min-height:0; padding:20px 14px 14px; }
.brand-row { display:flex; align-items:center; justify-content:space-between; gap:8px; }
.brand-row .close { margin:0 4px 10px 0; }
.scrim, .open-list { display:none; }
.brand { font-size:22px; font-weight:700; margin:2px 10px 10px; letter-spacing:-.01em; }
#rooms { flex:1; overflow:auto; min-height:0; }
.sec { font-size:13px; font-weight:700; color:var(--sub); margin:16px 10px 8px; }
.proj { font-size:12px; font-weight:600; color:var(--sub); margin:10px 12px 4px; opacity:.85; }
.room { width:100%; display:flex; align-items:center; gap:12px; text-align:left; border:0; background:transparent; padding:11px 10px; border-radius:14px; cursor:pointer; margin-bottom:2px; }
.room:hover { background:var(--chip); }
.room.selected { background:var(--raise); box-shadow:0 0 0 1px var(--line); }
.room-text { min-width:0; display:flex; flex-direction:column; }
.room-topic { font-size:15px; font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.room-sub { font-size:13px; color:var(--sub); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; margin-top:2px; }
.room.wait .room-sub { color:var(--pink); font-weight:700; }
.room.closed .room-topic { color:var(--sub); font-weight:400; }
.faces { display:flex; flex:none; }
.face { width:24px; height:24px; border-radius:50%; color:#fff; font-size:11px; font-weight:700; line-height:20px; text-align:center; border:2px solid var(--side); margin-left:-7px; }
.faces .face:first-child { margin-left:0; }
.room.selected .face, .faces.big .face, .member .face { border-color:var(--raise); }
.faces.big .face { width:30px; height:30px; font-size:13px; line-height:26px; margin-left:-9px; border-color:var(--bg); }
.faces.big .face:first-child { margin-left:0; }
.faces.muted .face { background:var(--mute); }
.c0 { background:var(--c0); } .c1 { background:var(--c1); } .c2 { background:var(--c2); } .c3 { background:var(--c3); } .c4 { background:var(--c4); }
.foot { display:flex; align-items:center; justify-content:space-between; padding:10px 6px 0; }
.icon-btn { border:0; background:transparent; color:var(--sub); padding:8px 10px; border-radius:10px; cursor:pointer; font-size:13px; font-weight:700; }
.icon-btn:hover { background:var(--chip); color:var(--text); }
.settings { margin:8px 4px 0; padding:10px 12px; background:var(--raise); border-radius:14px; box-shadow:0 0 0 1px var(--line); font-size:13px; color:var(--sub); }
.seg { display:flex; gap:2px; margin-top:6px; background:var(--chip); padding:3px; border-radius:999px; }
.seg button { flex:1; border:0; background:transparent; padding:6px 0; border-radius:999px; cursor:pointer; font-size:13px; }
.seg button[aria-pressed="true"] { background:var(--raise); box-shadow:0 1px 3px rgba(0,0,0,.12); font-weight:700; }
main, .placeholder { display:flex; flex-direction:column; min-height:0; min-width:0; }
.placeholder { align-items:center; justify-content:center; color:var(--sub); }
header.top-wrap { border-bottom:1px solid var(--line); }
.top { max-width:760px; margin:0 auto; display:flex; align-items:center; gap:12px; padding:14px 20px; }
.round { width:40px; height:40px; border-radius:50%; border:0; background:var(--raise); box-shadow:0 0 0 1px var(--line); display:none; place-items:center; cursor:pointer; flex:none; }
.round svg { width:19px; height:19px; stroke:currentColor; stroke-width:2.2; fill:none; stroke-linecap:round; }
.title { flex:1; min-width:0; }
.title h2 { margin:0; font-size:17px; font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.title-sub { display:flex; align-items:center; gap:6px; font-size:13px; color:var(--sub); margin-top:2px; }
.live::before { content:""; display:inline-block; width:7px; height:7px; border-radius:50%; background:var(--mute); margin-right:6px; vertical-align:1px; }
.live.on::before { background:var(--green); }
.people-btn { border:0; background:transparent; padding:4px; border-radius:999px; cursor:pointer; }
.people-btn:hover { background:var(--chip); }
.people { max-width:760px; width:100%; margin:0 auto; padding:4px 20px 12px; border-bottom:1px solid var(--line); }
.member { display:flex; align-items:center; gap:10px; padding:8px 0; }
.member + .member { border-top:1px solid var(--line); }
.member-state { display:flex; flex-direction:column; align-items:flex-end; gap:2px; text-align:right; flex:none; }
.member-state .seen { font-size:12px; font-weight:400; color:var(--sub); }
.member .face { width:28px; height:28px; line-height:24px; font-size:12px; margin:0; }
.member-text { min-width:0; flex:1; display:flex; flex-direction:column; }
.member-name { font-size:15px; font-weight:700; }
.member-context { font-size:13px; color:var(--sub); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.member-state { font-size:13px; color:var(--sub); }
.member-state.on { color:var(--green); font-weight:700; }
.wake { border:0; background:var(--chip); padding:6px 12px; border-radius:999px; font-size:13px; font-weight:700; cursor:pointer; }
.wake:hover { background:var(--line); }
.notice { max-width:720px; margin:12px auto 0; padding:10px 14px; border-radius:14px; background:var(--chip); font-size:14px; display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.invite { font:13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background:var(--raise); padding:2px 6px; border-radius:6px; }
.link { border:0; background:transparent; color:var(--text); font-weight:700; cursor:pointer; text-decoration:underline; padding:0 2px; }
#timeline { flex:1; overflow:auto; padding:20px 20px 28px; }
#timeline > * { max-width:720px; margin-left:auto; margin-right:auto; }
.msg { position:relative; padding-left:40px; margin-bottom:18px; }
.msg::before, .turn::before { content:""; position:absolute; left:13px; top:-18px; bottom:0; width:2px; background:var(--line); }
.msg:first-child::before { top:12px; }
.node { position:absolute; left:2px; top:2px; width:24px; height:24px; border-radius:50%; color:#fff; font-size:11px; font-weight:700; line-height:24px; text-align:center; box-shadow:0 0 0 4px var(--bg); z-index:1; }
.node.me { background:var(--me); color:var(--me-text); }
.node.helper { background:var(--bg) !important; border:2px dashed currentColor; line-height:20px; width:20px; height:20px; }
.node.helper.c0 { color:var(--c0); } .node.helper.c1 { color:var(--c1); } .node.helper.c2 { color:var(--c2); } .node.helper.c3 { color:var(--c3); } .node.helper.c4 { color:var(--c4); }
.msg-head { display:flex; align-items:baseline; gap:6px; font-size:14px; min-width:0; }
.msg-from { font-weight:700; }
.msg-via, .msg-to { color:var(--sub); font-size:13px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.msg-arrow { color:var(--faint); }
.msg-time { margin-left:auto; font-size:12px; color:var(--faint); font-variant-numeric:tabular-nums; flex:none; }
.tag { font-size:11px; font-weight:700; color:var(--sub); background:var(--chip); border-radius:999px; padding:1px 7px; }
.msg-card { margin-top:7px; background:var(--raise); border-radius:16px; padding:12px 15px; box-shadow:0 0 0 1px var(--line); }
.msg-body { white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.75; }
.msg-body.md { white-space:normal; }
.md > :first-child { margin-top:0; }
.md > :last-child { margin-bottom:0; }
.md-p { margin:0 0 10px; }
.md-h { font-weight:700; margin:14px 0 6px; line-height:1.5; }
.md-h1 { font-size:18px; }
.md-h2 { font-size:17px; }
.md-h3 { font-size:16px; }
.md-list { margin:0 0 10px; padding-left:1.4em; }
.md-list li + li { margin-top:4px; }
.md-code { font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:.88em; background:var(--chip); border-radius:6px; padding:1px 5px; }
.md-pre { margin:0 0 10px; padding:10px 12px; background:var(--chip); border-radius:10px; overflow-x:auto; font-size:13px; line-height:1.55; }
.md-pre code { font-family:ui-monospace, SFMono-Regular, Consolas, monospace; white-space:pre; }
.msg.human .msg-card { background:var(--me); color:var(--me-text); box-shadow:none; }
.files { display:flex; gap:8px; flex-wrap:wrap; margin-top:10px; align-items:flex-end; }
.file { font:inherit; font-size:13px; font-weight:700; padding:5px 10px; border-radius:10px; background:var(--chip); color:inherit; border:0; cursor:pointer; display:inline-flex; flex-direction:column; gap:6px; max-width:100%; text-align:left; }
.file:hover { filter:brightness(.96); }
.file:focus-visible { outline:2px solid var(--text); outline-offset:2px; }
.file-name { overflow-wrap:anywhere; }
.file.kind-image { padding:6px; }
.thumb { display:block; max-width:220px; max-height:160px; border-radius:8px; object-fit:cover; background:rgba(0,0,0,.06); }
.viewer { position:fixed; inset:0; z-index:20; background:rgba(0,0,0,.45); display:flex; align-items:center; justify-content:center; padding:24px; }
.viewer-panel { background:var(--raise); color:var(--text); border-radius:16px; width:min(920px, 100%); max-height:100%; display:flex; flex-direction:column; box-shadow:0 20px 60px rgba(0,0,0,.25); overflow:hidden; }
.viewer-head { display:flex; align-items:center; gap:12px; padding:12px 12px 12px 18px; border-bottom:1px solid var(--line); }
.viewer-title { font-weight:700; font-size:15px; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.viewer-close { font:inherit; font-size:22px; line-height:1; width:36px; height:36px; border-radius:10px; border:0; background:var(--chip); color:inherit; cursor:pointer; }
.viewer-body { padding:16px 18px; overflow:auto; line-height:1.75; }
.viewer-note { color:var(--sub); font-size:13px; margin:0 0 10px; }
.viewer-code { margin:0; }
.viewer-img { display:block; max-width:100%; max-height:75vh; margin:0 auto; border-radius:8px; }
@media (max-width: 720px) { .viewer { padding:10px; } .thumb { max-width:160px; max-height:120px; } }
.msg.human .file { background:rgba(255,255,255,.14); }
.turn { position:relative; padding-left:40px; }
.turn::before { bottom:auto; height:30px; }
.node.ghost { top:12px; background:var(--bg); border:1.5px dashed var(--pink); box-shadow:0 0 0 4px var(--bg); }
.turn-text { display:block; border:1.5px dashed var(--pink-line); border-radius:16px; padding:12px 15px; font-size:14px; color:var(--sub); }
.turn-text b { color:var(--pink); }
.turn.now .turn-text { background:var(--pink-soft); border-style:solid; }
.turn.closed .node.ghost { border-color:var(--faint); }
.turn.closed .turn-text { border-color:var(--line); }
.bottom { max-width:720px; width:100%; margin:0 auto; display:flex; align-items:center; padding:10px 20px 16px; }
.quiet { margin-left:auto; border:0; background:transparent; color:var(--sub); font-size:13px; padding:8px 4px; cursor:pointer; }
.quiet:hover { color:var(--text); text-decoration:underline; }
/* On an ended room, bringing it back is the one thing to do here, so it reads as a button. */
#reopen-room { color:var(--me-text); background:var(--me); font-weight:700; border-radius:10px; padding:8px 14px; }
#reopen-room:hover { text-decoration:none; filter:brightness(1.1); }
.status { display:none; }
.empty { color:var(--sub); font-size:14px; padding:8px 10px; }
[hidden] { display:none !important; }
@media (max-width: 860px) {
  .app { grid-template-columns:1fr; }
  #drawer { position:fixed; inset:0 64px 0 0; z-index:5; transform:translateX(-102%); transition:transform .25s ease; box-shadow:0 0 40px rgba(0,0,0,.12); }
  #drawer[data-open="1"] { transform:none; }
  .scrim:not([hidden]) { display:block; position:fixed; inset:0; z-index:4; background:rgba(0,0,0,.28); }
  .open-list { display:inline-block; margin-top:12px; }
  .round { display:grid; }
  .top { padding:12px 16px; }
  #timeline { padding:16px 16px 24px; }
}
@media (max-width: 600px) {
  .member { flex-wrap:wrap; row-gap:2px; }
  .member-state { order:3; flex-basis:100%; flex-direction:row; justify-content:flex-start; align-items:baseline; gap:10px; text-align:left; padding-left:38px; }
}
.face.helper { background:var(--side) !important; border:2px dashed currentColor !important; line-height:20px; }
.room.selected .face.helper, .faces.big .face.helper, .member .face.helper { background:var(--raise) !important; }
.face.helper.c0 { color:var(--c0); } .face.helper.c1 { color:var(--c1); } .face.helper.c2 { color:var(--c2); } .face.helper.c3 { color:var(--c3); } .face.helper.c4 { color:var(--c4); }
@media (prefers-reduced-motion: reduce) { #drawer { transition:none; } }
`;

export function renderViewHtml(token: string, nonce: string): string {
  if (!/^[0-9a-f]+$/.test(token)) throw new Error("token must be hex");
  if (!/^[A-Za-z0-9+/=]+$/.test(nonce)) throw new Error("nonce must be base64");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>handin view</title>
<style nonce="${nonce}">${VIEW_STYLE}</style>
</head>
<body>
<div class="app">
  <aside id="drawer" data-open="0">
    <div class="brand-row"><div class="brand">handin</div><button id="drawer-close" class="round close" type="button" aria-label="Close the list"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>
    <nav id="rooms" aria-label="Rooms"></nav>
    <div class="foot">
      <button id="settings-btn" class="icon-btn" type="button" aria-label="Appearance">Aa</button>
    </div>
    <div id="settings" class="settings" hidden><span id="settings-label">Appearance</span>
      <div id="theme" class="seg" role="group" aria-label="Appearance">
        <button type="button" data-mode="light">Light</button><button type="button" data-mode="dark">Dark</button><button type="button" data-mode="auto">Auto</button>
      </div>
    </div>
  </aside>
  <div id="scrim" class="scrim" hidden></div>
  <div id="placeholder" class="placeholder"><p id="placeholder-text">Pick a room on the left.</p><button id="placeholder-open" class="quiet open-list" type="button">Rooms</button></div>
  <main id="main" hidden>
    <header class="top-wrap"><div class="top">
      <button id="menu-btn" class="round" type="button" aria-label="Rooms" aria-controls="drawer" aria-expanded="false"><svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></svg></button>
      <div class="title"><h2 id="room-topic"></h2><div class="title-sub"><span id="live" class="live">Connecting</span><span aria-hidden="true">&middot;</span><span id="room-code"></span></div></div>
      <button id="people-btn" class="people-btn" type="button" aria-label="Who is in this room"><span id="faces"></span></button>
    </div></header>
    <div id="people" class="people" hidden><div id="members"></div></div>
    <div id="notice" class="notice" hidden></div>
    <div id="timeline" aria-live="polite"></div>
    <div class="bottom"><span id="status" class="status"></span><button id="close-room" class="quiet" type="button">End this room</button><button id="reopen-room" class="quiet" type="button" hidden>Reopen this room</button></div>
  </main>
</div>
<div id="boot" data-token="${token}" hidden></div>
<script nonce="${nonce}">${VIEW_SCRIPT}</script>
</body>
</html>`;
}
