import { spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  activeMembers,
  attachmentDisplayName,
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
}

export interface ViewMessage {
  seq: number;
  from: string;
  via: string | null;
  human: boolean;
  to: string;
  body: string;
  attachments: string[];
  done: boolean;
  at: number;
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

async function memberViews(roomDir: string, proj: ChatProjection, nowMs: number): Promise<ViewMember[]> {
  const out: ViewMember[] = [];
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
    });
  }
  return out;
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

export async function viewRoom(code: string, nowMs = Date.now()): Promise<ViewRoomDetail> {
  const { roomDir, meta } = await openGroupRoom(code);
  const { projection } = await loadChat(roomDir, meta);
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
      done: m.done,
      at: m.at,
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
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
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

    const m = /^\/api\/rooms\/([^/]+)(\/stream|\/wake|\/close)?$/.exec(url.pathname);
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
        watcher = watch(join(roomDir, "events"), () => void push());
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
  var current = null;
  var stream = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function api(path, method, body) {
    var opts = { method: method || "GET", headers: { "x-handin-token": TOKEN } };
    if (body) { opts.headers["content-type"] = "application/json"; opts.body = JSON.stringify(body); }
    return fetch(path, opts).then(function (r) { return r.json(); });
  }

  function timeOf(ms) {
    var d = new Date(ms);
    var h = String(d.getHours()); var m = String(d.getMinutes());
    return (h.length < 2 ? "0" + h : h) + ":" + (m.length < 2 ? "0" + m : m);
  }

  // Theme: Light / Dark / Auto, kept on this device only.
  function applyTheme(mode) {
    var dark = mode === "dark" || (mode === "auto" && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    document.documentElement.setAttribute("data-theme", dark ? "dark" : "light");
    var buttons = $("theme").children;
    for (var i = 0; i < buttons.length; i++) {
      buttons[i].setAttribute("aria-pressed", buttons[i].getAttribute("data-mode") === mode ? "true" : "false");
    }
  }
  var savedMode = "auto";
  try { savedMode = localStorage.getItem("handin-theme") || "auto"; } catch (e) {}
  applyTheme(savedMode);
  $("theme").addEventListener("click", function (ev) {
    var mode = ev.target && ev.target.getAttribute && ev.target.getAttribute("data-mode");
    if (!mode) return;
    try { localStorage.setItem("handin-theme", mode); } catch (e) {}
    applyTheme(mode);
  });
  $("settings-btn").addEventListener("click", function () {
    var sheet = $("settings");
    sheet.hidden = !sheet.hidden;
  });

  function renderRooms(rooms) {
    var list = $("rooms");
    list.replaceChildren();
    if (rooms.length === 0) {
      list.appendChild(el("p", "empty", "No rooms yet. Open one from an AI chat."));
      return;
    }
    rooms.forEach(function (r) {
      var row = el("button", "room" + (current === r.code ? " selected" : "") + (r.closed ? " closed" : ""));
      row.setAttribute("type", "button");
      row.setAttribute("data-code", r.code);
      var top = el("span", "room-top");
      top.appendChild(el("span", "dot" + (r.active ? " on" : "")));
      top.appendChild(el("span", "room-code", r.code));
      top.appendChild(el("span", "room-count", r.closed ? "closed" : r.ai_count + (r.ai_count === 1 ? " AI" : " AIs")));
      row.appendChild(top);
      row.appendChild(el("span", "room-topic", r.topic));
      if (r.who) row.appendChild(el("span", "room-who", r.who));
      row.addEventListener("click", function () { select(r.code); });
      list.appendChild(row);
    });
  }

  function loadRooms() {
    return api("/api/rooms").then(function (j) { if (j && j.ok) renderRooms(j.rooms); });
  }

  function renderMembers(room) {
    var bar = $("members");
    bar.replaceChildren();
    room.members.forEach(function (m) {
      var chip = el("span", "member");
      chip.appendChild(el("span", "dot" + (m.active ? " on" : "")));
      chip.appendChild(el("span", "member-name", m.name));
      var context = [m.project, m.chat_title].filter(function (x) { return x; }).join(" \u00b7 ");
      if (context) chip.appendChild(el("span", "member-context", context));
      chip.appendChild(el("span", "member-state", m.active ? "Active" : "Idle"));
      if (!m.active && !room.closed) {
        var wake = el("button", "link", "Wake");
        wake.setAttribute("type", "button");
        wake.addEventListener("click", function () { wakeMember(room.code, m.name); });
        chip.appendChild(wake);
      }
      bar.appendChild(chip);
    });
    $("close-room").hidden = room.closed;
  }

  function renderTimeline(room) {
    var box = $("timeline");
    var nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.replaceChildren();
    if (room.messages.length === 0) box.appendChild(el("p", "empty", "Nothing has been said in this room yet."));
    room.messages.forEach(function (m) {
      var item = el("article", "msg" + (m.human ? " human" : ""));
      var head = el("header", "msg-head");
      head.appendChild(el("span", "msg-from", m.from + (m.via ? " (in " + m.via + "'s chat)" : "") + " \\u2192 " + m.to));
      if (m.done) head.appendChild(el("span", "tag", "final"));
      head.appendChild(el("time", "msg-time", timeOf(m.at)));
      item.appendChild(head);
      item.appendChild(el("div", "msg-body", m.body));
      if (m.attachments.length) {
        var files = el("div", "files");
        m.attachments.forEach(function (f) { files.appendChild(el("span", "file", f)); });
        item.appendChild(files);
      }
      box.appendChild(item);
    });
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }

  function renderRoom(room) {
    $("room-code").textContent = room.code;
    $("room-topic").textContent = room.topic;
    $("status").textContent = room.status_line;
    $("status").className = "status" + (room.ai_replies_left === 0 && !room.closed ? " waiting" : "");
    $("main").hidden = false;
    $("placeholder").hidden = true;
    renderMembers(room);
    renderTimeline(room);
  }

  function setLive(on) {
    $("live").className = "live" + (on ? " on" : "");
    $("live").textContent = on ? "Live" : "Reconnecting";
  }

  function select(code) {
    current = code;
    if (stream) stream.close();
    $("notice").hidden = true;
    api("/api/rooms/" + encodeURIComponent(code)).then(function (j) { if (j && j.ok) renderRoom(j.room); });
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
      var copy = el("button", "link", "Copy");
      copy.setAttribute("type", "button");
      copy.addEventListener("click", function () {
        if (navigator.clipboard) navigator.clipboard.writeText(copyText).then(function () { copy.textContent = "Copied"; });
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

  $("close-room").addEventListener("click", function () {
    if (!current) return;
    if (!window.confirm("Close " + current + " for everyone? The AIs in it stop waiting.")) return;
    api("/api/rooms/" + encodeURIComponent(current) + "/close", "POST", {}).then(function () { select(current); });
  });

  loadRooms().then(function () {
    var first = document.querySelector(".room");
    if (first && !current) select(first.getAttribute("data-code"));
  });
  setInterval(loadRooms, 5000);
})();
`;

const VIEW_STYLE = `
:root { color-scheme: light; --canvas:#FFFFFF; --drawer:#F5F5F7; --sheet:#F2F2F7; --text:#1D1D1F; --muted:#6E6E73; --line:#E5E5EA; --accent:#FF2D55; --accent-soft:rgba(255,45,85,.08); --green:#34C759; --idle:#C7C7CC; --bubble:#F5F5F7; }
[data-theme="dark"] { color-scheme: dark; --canvas:#000000; --drawer:#1C1C1E; --sheet:#2C2C2E; --text:#F5F5F7; --muted:#98989D; --line:#38383A; --accent:#FF375F; --accent-soft:rgba(255,55,95,.14); --idle:#48484A; --bubble:#1C1C1E; }
* { box-sizing: border-box; }
html, body { margin:0; height:100%; background:var(--canvas); color:var(--text); font:15px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif; }
.app { display:grid; grid-template-columns: 280px 1fr; height:100vh; }
aside { background:var(--drawer); border-right:1px solid var(--line); display:flex; flex-direction:column; min-height:0; }
.brand { display:flex; align-items:center; justify-content:space-between; padding:18px 16px 10px; }
.brand h1 { font-size:17px; font-weight:700; margin:0; letter-spacing:-.01em; }
.icon-btn { border:0; background:transparent; color:var(--muted); font-size:15px; padding:6px 8px; border-radius:8px; cursor:pointer; }
.icon-btn:hover { background:var(--line); color:var(--text); }
.settings { margin:0 12px 10px; padding:10px 12px; background:var(--sheet); border-radius:12px; font-size:13px; color:var(--muted); }
.seg { display:flex; gap:2px; margin-top:6px; background:var(--line); padding:2px; border-radius:9px; }
.seg button { flex:1; border:0; background:transparent; color:var(--text); font:inherit; padding:5px 0; border-radius:7px; cursor:pointer; }
.seg button[aria-pressed="true"] { background:var(--canvas); box-shadow:0 1px 2px rgba(0,0,0,.12); font-weight:600; }
#rooms { overflow:auto; padding:4px 8px 16px; display:flex; flex-direction:column; gap:2px; }
.room { text-align:left; border:0; background:transparent; color:inherit; font:inherit; padding:10px 12px; border-radius:10px; cursor:pointer; display:flex; flex-direction:column; gap:2px; }
.room:hover { background:var(--line); }
.room.selected { background:var(--canvas); box-shadow:0 1px 2px rgba(0,0,0,.06); }
.room.selected .room-code { color:var(--accent); }
.room.closed { opacity:.55; }
.room-top { display:flex; align-items:center; gap:8px; }
.room-code { font-weight:700; font-variant-numeric:tabular-nums; }
.room-count { margin-left:auto; font-size:12px; color:var(--muted); }
.room-who { font-size:12px; color:var(--muted); padding-left:16px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; opacity:.8; }
.member-context { color:var(--muted); max-width:220px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.room-topic { font-size:13px; color:var(--muted); padding-left:16px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.dot { width:8px; height:8px; border-radius:50%; background:var(--idle); flex:none; }
.dot.on { background:var(--green); }
main, .placeholder { display:flex; flex-direction:column; min-height:0; }
.placeholder { align-items:center; justify-content:center; color:var(--muted); }
.room-head { display:flex; align-items:baseline; gap:12px; padding:18px 28px 6px; }
.room-head h2 { margin:0; font-size:22px; font-weight:700; letter-spacing:-.01em; }
.room-head .topic { color:var(--muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.live { margin-left:auto; font-size:12px; color:var(--muted); display:flex; align-items:center; gap:6px; }
.live::before { content:""; width:6px; height:6px; border-radius:50%; background:var(--idle); }
.live.on::before { background:var(--green); }
.bar { display:flex; align-items:center; gap:8px; flex-wrap:wrap; padding:6px 28px 12px; border-bottom:1px solid var(--line); }
.members { display:contents; }
.member { display:inline-flex; align-items:center; gap:6px; padding:5px 10px; border-radius:999px; background:var(--drawer); font-size:13px; }
.member-name { font-weight:600; }
.member-state { color:var(--muted); }
.link { border:0; background:transparent; color:var(--accent); font:inherit; font-weight:600; cursor:pointer; padding:0 2px; }
.danger { margin-left:auto; border:1px solid var(--accent); color:var(--accent); background:transparent; font:inherit; font-size:13px; font-weight:600; padding:5px 12px; border-radius:999px; cursor:pointer; }
.danger:hover { background:var(--accent-soft); }
.notice { margin:12px 28px 0; padding:10px 14px; border-radius:12px; background:var(--accent-soft); font-size:14px; display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
.invite { font:13px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background:var(--canvas); padding:2px 6px; border-radius:6px; }
#timeline { flex:1; overflow:auto; padding:16px 28px 24px; display:flex; flex-direction:column; gap:14px; }
.msg { max-width:760px; }
.msg-head { display:flex; align-items:baseline; gap:8px; font-size:13px; margin-bottom:4px; }
.msg-from { font-weight:700; }
.msg-time { color:var(--muted); font-variant-numeric:tabular-nums; }
.tag { font-size:11px; font-weight:600; color:var(--accent); border:1px solid var(--accent); border-radius:999px; padding:0 6px; }
.msg-body { background:var(--bubble); padding:10px 14px; border-radius:14px; white-space:pre-wrap; overflow-wrap:anywhere; }
.msg.human .msg-body { background:var(--accent-soft); }
.files { display:flex; gap:6px; flex-wrap:wrap; margin-top:6px; }
.file { font-size:12px; padding:2px 8px; border-radius:6px; border:1px solid var(--line); color:var(--muted); }
.status { padding:10px 28px 14px; border-top:1px solid var(--line); font-size:13px; color:var(--muted); }
.status.waiting { color:var(--accent); font-weight:600; }
.empty { color:var(--muted); font-size:14px; padding:8px 12px; }
[hidden] { display:none !important; }
@media (max-width: 720px) { .app { grid-template-columns: 1fr; grid-template-rows: auto 1fr; } aside { max-height:38vh; border-right:0; border-bottom:1px solid var(--line); } }
`;

export function renderViewHtml(token: string, nonce: string): string {
  if (!/^[0-9a-f]+$/.test(token)) throw new Error("token must be hex");
  if (!/^[A-Za-z0-9+/=]+$/.test(nonce)) throw new Error("nonce must be base64");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>handin view</title>
<style nonce="${nonce}">${VIEW_STYLE}</style>
</head>
<body>
<div class="app">
  <aside>
    <div class="brand"><h1>handin</h1><button id="settings-btn" class="icon-btn" type="button" aria-label="Appearance">Aa</button></div>
    <div id="settings" class="settings" hidden>Appearance
      <div id="theme" class="seg" role="group" aria-label="Appearance">
        <button type="button" data-mode="light">Light</button><button type="button" data-mode="dark">Dark</button><button type="button" data-mode="auto">Auto</button>
      </div>
    </div>
    <nav id="rooms" aria-label="Rooms"></nav>
  </aside>
  <div id="placeholder" class="placeholder"><p>Pick a room on the left.</p></div>
  <main id="main" hidden>
    <div class="room-head"><h2 id="room-code"></h2><span id="room-topic" class="topic"></span><span id="live" class="live">Connecting</span></div>
    <div class="bar"><div id="members" class="members"></div><button id="close-room" class="danger" type="button">Close room</button></div>
    <div id="notice" class="notice" hidden></div>
    <div id="timeline" aria-live="polite"></div>
    <div id="status" class="status"></div>
  </main>
</div>
<div id="boot" data-token="${token}" hidden></div>
<script nonce="${nonce}">${VIEW_SCRIPT}</script>
</body>
</html>`;
}
