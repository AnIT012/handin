import { type FSWatcher } from "node:fs";
import { safeWatch } from "../store/safe-watch.js";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { fileURLToPath } from "node:url";
import { scanForSecrets } from "../guard/secret-guard.js";
import { z } from "zod";
import {
  activeMembers,
  expectsReplyFrom,
  findActiveMemberByChatRef,
  findActiveMemberByName,
  formatChatMessage,
  formatChatMessages,
  formatRoomFooter,
  isAddressedTo,
  planPostMessage,
  remainingAiTurns,
  unreadFor,
  cleanLabel,
  memberContext,
  type ChatMember,
  type ChatMessage,
  type ChatProjection,
} from "../core/chat.js";
import {
  appendChatEvent,
  ChatStoreError,
  codeFromMemberId,
  countChatEvents,
  createGroupRoom,
  defaultAttachmentRoots,
  formatCode,
  listRooms,
  loadChat,
  makeMemberId,
  openGroupRoom,
  readCursor,
  readGroupStateMarkdown,
  readLastSeen,
  saveChatAttachment,
  writeCursor,
  type GroupRoomMeta,
  type GroupRoomSummary,
} from "../store/chat-store.js";
import { makeId, SecretGuardError } from "../store/folder-store.js";
import { recordPendingSeat } from "../store/hook-seats.js";

export const GROUP_TOOL_NAMES = [
  "handin_join",
  "handin_read",
  "handin_post",
  "handin_rooms",
  "handin_leave",
] as const;

/** Shared rule for every tool: what the user may and may not see. */
const USER_FACING_RULES =
  "Talk to the user in their own language and in plain words. " +
  "The user only needs the room code (like #K7M4), who is in the room, and what was said. " +
  "Never show or mention member ids, tool names, parameter or field names, JSON, sequence numbers or file paths of the room.";

export const GROUP_SERVER_INSTRUCTIONS =
  "handin lets the user's open AI chats (and the user) talk in one shared room, like a group chat. " +
  "Each result has `display`, the room's full text. Do not paste it: tell the user in one short line per message who wrote and the gist. The full room stays readable with `handin view`. " +
  "Each result also has `say_to_user`: say that to the user in their language, in your own words. " +
  "Keep the member_id from handin_join to yourself and pass it on every call. " +
  "After posting, tell the user in one short line what you sent. " +
  "When the user says something meant for the room, pass it on with author=\"human\". " +
  "Messages pushed as <channel source=\"handin\"> are new room messages: tell the user the gist in one line, then read the room. " +
  USER_FACING_RULES;

const MAX_WAIT_MS = 120_000;
const DEFAULT_POLL_MS = 200;
/** A same-name chat may take over a member that has been silent this long (weeks-later resume). */
const DEFAULT_MEMBER_IDLE_MS = 30 * 60 * 1000;

function memberIdleMs(): number {
  const raw = Number(process.env["HANDIN_MEMBER_IDLE_MS"]);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_MEMBER_IDLE_MS;
}

interface ToolContext {
  defaultDir: string;
}

function okJson(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] };
}

function errJson(code: string, message: string, extra?: Record<string, unknown>) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: JSON.stringify({ ok: false, code, message, ...(extra ?? {}) }, null, 2) }],
  };
}

/** Plain-language versions of errors the user may need to act on. */
const USER_ERROR_TEXT: Record<string, string> = {
  SECRET_GUARD_BLOCKED: "That was not sent: it looked like it contained a password, key or secret file.",
  ATTACHMENT_OUTSIDE_WORKSPACE: "That file was not sent: only files in this project folder (or the temp folder) can be shared.",
  ATTACHMENT_SYMLINK: "That file was not sent: shortcuts (links) cannot be shared. Share the real file instead.",
  ATTACHMENT_TOO_LARGE: "That file was not sent: it is larger than 10 MB.",
  ATTACHMENT_BINARY_REFUSED: "That file was not sent: only text files, images and PDFs can be shared.",
  ATTACHMENT_NOT_FOUND: "That file was not sent: it could not be found.",
  ROOM_CLOSED: "This room is closed. It can be reopened with its history, or a new room opened.",
  ROOM_NOT_FOUND: "No room with that code was found on this computer.",
  NOT_A_GROUP_ROOM: "That code belongs to an older handin session. A new room needs to be opened.",
  NAME_TAKEN: "Another chat is already in this room under the same name and is still active.",
  TURN_LIMIT_REACHED: "The AIs have paused and are waiting for you to say something.",
};

function toErr(e: unknown, fallbackCode: string) {
  if (e instanceof SecretGuardError) {
    return errJson(e.code, e.message, { findings: e.findings, say_to_user: USER_ERROR_TEXT[e.code] });
  }
  if (e instanceof ChatStoreError) {
    return errJson(e.code, e.message, USER_ERROR_TEXT[e.code] ? { say_to_user: USER_ERROR_TEXT[e.code] } : undefined);
  }
  return errJson(fallbackCode, e instanceof Error ? e.message : String(e));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const RESERVED_NAMES = new Set(["all", "everyone", "human", "you", "user", "system", "handin"]);

/**
 * A member name is shown in bold chat headers and used for addressing, so it must not be
 * able to pass itself off as the user, as "everyone", or break the chat layout.
 */
/** Scripts a name may use. Anything else is refused (deny by default). */
const ALPHABETS = ["Latin", "Greek", "Cyrillic", "Hangul"].map((s) => new RegExp(`^\\p{Script=${s}}$`, "u"));
const CJK = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc]$/u;

/** Letters from other alphabets that look like Latin ones (a subset of Unicode TR39 confusables). */
const CONFUSABLES: Record<string, string> = {
  а: "a", е: "e", о: "o", р: "p", с: "c", у: "y", х: "x", і: "i", ј: "j", ѕ: "s", һ: "h", ԁ: "d", ԛ: "q", ԝ: "w", ү: "y", ӏ: "l", в: "b", к: "k", м: "m", н: "h", т: "t",
  α: "a", ε: "e", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", γ: "y", η: "n", ω: "w",
  ս: "u", օ: "o", ո: "n", հ: "h", ց: "g", ք: "p", ա: "w",
  "0": "o", "1": "l",
};

/** Lowercased name with look-alike letters folded to Latin, for comparing against reserved names. */
export function confusableSkeleton(name: string): string {
  return [...name.normalize("NFKC").toLowerCase()].map((ch) => CONFUSABLES[ch] ?? ch).join("").replace(/i/g, "l");
}

/** NFKC-normalised, trimmed form of a member name (what gets stored and shown). */
export function normalizeMemberName(name: string): string {
  return name.normalize("NFKC").trim();
}

export function memberNameProblem(name: string, humanLabel: string): string | null {
  const n = normalizeMemberName(name);
  if (n.length === 0 || n.length > 40) return "Use a name of 1 to 40 characters, like Claude or Antigravity.";
  // Letters, digits, spaces, dot, underscore-free dash only: no control, bidi, Markdown or zero-width characters.
  if (!/^[\p{L}\p{N}](?:[\p{L}\p{N} .-]*[\p{L}\p{N}])?$/u.test(n) || /\s{2,}/.test(n)) {
    return "Use a plain name made of letters, numbers, spaces, dots or dashes.";
  }
  // Invisible letters (default-ignorable code points, Hangul fillers) can make two names look identical.
  if (/[\p{Default_Ignorable_Code_Point}\u115F\u1160\u3164\uFFA0]/u.test(n)) {
    return "Use a plain name made of letters, numbers, spaces, dots or dashes.";
  }
  // One alphabet per name (CJK may join any of them): a Cyrillic "о" inside "You" is how names get faked.
  // One alphabet per name, optionally with Japanese/Chinese characters: a Cyrillic "о" inside "You" is how names get faked.
  const used = new Set<number>();
  for (const ch of n) {
    if (!/\p{L}/u.test(ch) || CJK.test(ch)) continue;
    const i = ALPHABETS.findIndex((re) => re.test(ch));
    if (i < 0) return "Use letters from one alphabet only.";
    used.add(i);
  }
  if (used.size > 1) return "Use letters from one alphabet only.";
  const skel = confusableSkeleton(n);
  if ([...RESERVED_NAMES].some((r) => confusableSkeleton(r) === skel) || skel === confusableSkeleton(normalizeMemberName(humanLabel))) {
    return `'${n}' is reserved for the user or for addressing everyone. Use the AI's own name, like Claude or Antigravity.`;
  }
  return null;
}

function names(members: readonly ChatMember[]): string {
  const list = members.map((m) => m.name);
  if (list.length <= 1) return list[0] ?? "nobody";
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;
}

/** "today", "yesterday", "3 days ago", "2 weeks ago", "4 months ago". */
export function describeAge(thenMs: number, nowMs: number): string {
  const days = Math.floor(Math.max(0, nowMs - thenMs) / 86_400_000);
  if (days === 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 14) return `${days} days ago`;
  if (days < 60) return `${Math.floor(days / 7)} weeks ago`;
  return `${Math.floor(days / 30)} months ago`;
}

/**
 * A short project name from the folder this chat runs in, or null when the folder says nothing
 * about the work (home, a drive root, system or app folders). Only the last folder name is kept.
 */
export function projectFromCwd(cwd: string, home = homedir()): string | null {
  const dir = resolve(cwd);
  if (dir === resolve(home) || dirname(dir) === dir) return null;
  if (/[\\/](windows|system32|program files[^\\/]*|appdata|library|applications|usr|bin|tmp|temp)([\\/]|$)/i.test(dir)) return null;
  return cleanLabel(basename(dir), 40);
}

/** "Claude (my-app · Fix login)" from a registry entry "Claude (claude-code · my-app · Fix login)". */
function partnerLabel(partner: string): string {
  const m = /^(.*?)\s*\(([^)]*)\)\s*$/.exec(partner);
  if (!m) return partner;
  const context = m[2]!.split(" · ").slice(1).join(" · ");
  return context ? `${m[1]} (${context})` : m[1]!;
}

function memberNamesFromSummary(r: GroupRoomSummary): string[] {
  return r.members.map((m) => m.replace(/\s*\([^)]*\)\s*$/, "").trim()).filter(Boolean);
}

/** A one-line question the AI can ask the user as-is to resume a room. */
export function resumeQuestion(r: GroupRoomSummary, nowMs: number): string {
  const about = r.topic ?? (r.last_message ? r.last_message.slice(0, 60) : r.name);
  const who = memberNamesFromSummary(r);
  const withWho = who.length > 0 ? ` with ${who.join(" and ")}` : "";
  return `Last time (${describeAge(r.updated_at, nowMs)}) you talked about "${about}"${withWho} in room ${r.code}. Continue there, or open a new room?`;
}

/**
 * Seats a background AI (`handin delegate`) in the room, or takes its seat again, and starts its
 * watcher. Imported when used: the CLI side imports this server too.
 */
async function startHelper(params: {
  code: string;
  task: string;
  cwd: string;
  from: string;
  app: "antigravity" | "codex" | "claude";
  model?: string | undefined;
  effort?: "low" | "medium" | "high" | "xhigh" | undefined;
}): Promise<{ name: string }> {
  const { startDelegate, findCodex, findClaude, codexConfigWithTools, insteadLine } = await import("../cli/delegate.js");
  // Each refusal names only helpers that are installed here, so the next ask does not fail too.
  if (params.app === "claude" && !(await findClaude())) {
    throw new ChatStoreError("HELPER_UNAVAILABLE", "Claude Code is not installed on this PC, so it cannot be brought in." + (await insteadLine("claude")));
  }
  // Said to the asking chat at once, instead of a helper that joins and then cannot answer.
  if (params.app === "codex") {
    if (!(await findCodex())) throw new ChatStoreError("HELPER_UNAVAILABLE", "Codex is not installed on this PC, so it cannot be brought in." + (await insteadLine("codex")));
    if (await codexConfigWithTools(params.cwd)) {
      throw new ChatStoreError("HELPER_UNAVAILABLE", "This project folder has its own Codex settings, so the Codex helper does not run here." + (await insteadLine("codex")));
    }
  }
  const cliEntry = process.env["HANDIN_CLI_ENTRY"]?.trim() || fileURLToPath(new URL("../cli/index.js", import.meta.url));
  // Always read-only (plan), and a helper already seated keeps the folder it was given.
  return startDelegate({
    code: params.code,
    task: `${params.task} (asked by ${params.from})`,
    cwd: params.cwd,
    mode: "plan",
    keepCwd: true,
    app: params.app,
    disposable: true,
    model: params.model,
    effort: params.effort,
    cliEntry,
  });
}

async function roomForMember(memberId: string): Promise<{
  roomDir: string;
  meta: GroupRoomMeta;
  projection: ChatProjection;
  member: ChatMember;
}> {
  if (!codeFromMemberId(memberId)) {
    throw new ChatStoreError("INVALID_MEMBER_ID", `'${memberId}' is not a handin member_id. Call handin_join first.`);
  }
  const { roomDir, meta } = await openGroupRoom(memberId);
  const { projection } = await loadChat(roomDir, meta);
  const member = projection.members[memberId];
  if (!member) {
    throw new ChatStoreError("UNKNOWN_MEMBER", `member_id '${memberId}' is not in ${formatCode(meta.short_code)}. Call handin_join.`);
  }
  if (member.left_at !== null) {
    throw new ChatStoreError("MEMBER_LEFT", "This member already left the room. Call handin_join to join again.");
  }
  return { roomDir, meta, projection, member };
}

function memberList(proj: ChatProjection): string[] {
  return activeMembers(proj).map((m) => m.name);
}

/** Who is in the room and what each chat is working on, for the user. */
function memberDetails(proj: ChatProjection): Array<{ name: string; project: string | null; chat_title: string | null }> {
  return activeMembers(proj).map((m) => ({ name: m.name, project: m.project, chat_title: m.chat_title }));
}

function membersLine(proj: ChatProjection): string {
  return activeMembers(proj)
    .map((m) => (memberContext(m) ? `${m.name} (${memberContext(m)})` : m.name))
    .join(", ");
}

/** Last time a member did anything in the room (join, post, read). */
async function lastActivity(roomDir: string, proj: ChatProjection, member: ChatMember): Promise<number> {
  const posts = proj.messages.filter((m) => m.member_id === member.member_id).map((m) => m.at);
  const seen = await readLastSeen(roomDir, member.member_id);
  return Math.max(member.joined_at, seen ?? 0, ...posts);
}

/**
 * Reads unread messages for a member and advances its cursor.
 * With waitMs > 0, blocks (no LLM tokens) until a message addressed to this
 * member, a human message, or a room close arrives. Human messages wake at once.
 */
async function readUnread(params: {
  roomDir: string;
  meta: GroupRoomMeta;
  memberId: string;
  waitMs: number;
  pollMs: number;
}): Promise<{ projection: ChatProjection; unread: ChatMessage[]; woke: boolean; timedOut: boolean }> {
  const wantWait = params.waitMs > 0;
  const deadline = Date.now() + Math.min(Math.max(params.waitMs, 0), MAX_WAIT_MS);
  let lastCount = -1;
  for (;;) {
    const expired = !wantWait || Date.now() >= deadline;
    const count = await countChatEvents(params.roomDir);
    // Re-project only when the event count changed, plus one final pass at the deadline.
    if (count !== lastCount || expired) {
      lastCount = count;
      const { projection } = await loadChat(params.roomDir, params.meta);
      const me = projection.members[params.memberId];
      const cursor = await readCursor(params.roomDir, params.memberId);
      const unread = unreadFor(projection, params.memberId, cursor);
      const relevant = me ? unread.some((m) => isAddressedTo(m, me)) : unread.length > 0;
      const closedOrLeft = projection.closed !== null || (me?.left_at ?? null) !== null;
      if (relevant || closedOrLeft || expired) {
        const last = projection.messages[projection.messages.length - 1];
        await writeCursor(params.roomDir, params.memberId, last?.seq ?? 0);
        return { projection, unread, woke: relevant, timedOut: wantWait && expired && !relevant && !closedOrLeft };
      }
    }
    await sleep(params.pollMs);
  }
}

/**
 * What a chat gets back when it joins or comes back: the latest messages only. A long room once
 * handed a returning chat ~140k characters (every message twice, plus STATE.md), which filled it.
 */
export const JOIN_HISTORY = { messages: 12, chars: 12_000 } as const;

export function recentOnly(unread: ChatMessage[]): { shown: ChatMessage[]; notShown: number } {
  const shown: ChatMessage[] = [];
  let chars = 0;
  for (let i = unread.length - 1; i >= 0; i -= 1) {
    const m = unread[i]!;
    if (shown.length >= JOIN_HISTORY.messages) break;
    if (shown.length > 0 && chars + m.body.length > JOIN_HISTORY.chars) break;
    // The newest message always comes, cut down if it alone is too long.
    const body = m.body.length > JOIN_HISTORY.chars ? `${m.body.slice(0, JOIN_HISTORY.chars)}\n…(cut; the user can read it all with handin view)` : m.body;
    shown.unshift(body === m.body ? m : { ...m, body });
    chars += body.length;
  }
  return { shown, notShown: unread.length - shown.length };
}

function notShownNote(notShown: number): string {
  return notShown > 0 ? `\n(${notShown} earlier message${notShown === 1 ? " is" : "s are"} not shown here; the user can read them with handin view.)` : "";
}

function buildReadResult(params: {
  /** The room's folder: shared files are stored inside it and handed out as full paths. */
  roomDir: string;
  meta: GroupRoomMeta;
  projection: ChatProjection;
  member: ChatMember;
  unread: ChatMessage[];
  status: string;
  top?: string;
  sayToUser?: string;
  /** Said after whatever else is said to the user (does not replace "paused" or "closed"). */
  sayAlso?: string;
}) {
  const code = formatCode(params.meta.short_code);
  const replyExpected = params.unread.some((m) => expectsReplyFrom(m, params.member));
  const parts: string[] = [];
  if (params.top) parts.push(params.top);
  if (params.unread.length > 0) parts.push(formatChatMessages(params.unread, code));
  if (!params.top && params.unread.length === 0 && !params.projection.closed) parts.push("No new messages.");
  parts.push(formatRoomFooter(code, params.projection, params.meta.policy));

  const left = remainingAiTurns(params.projection, params.meta.policy);
  const say =
    [
      params.sayToUser ??
        (params.projection.closed
          ? `Room ${code} has been closed.`
          : left === 0
            ? `The AIs in ${code} have paused and are waiting for you.`
            : undefined),
      params.sayAlso,
    ]
      .filter((x) => !!x)
      .join(" ") || undefined;

  return {
    ok: true,
    status: params.status,
    code,
    member_id: params.member.member_id,
    you: params.member.name,
    members: memberList(params.projection),
    unread_count: params.unread.length,
    reply_expected: replyExpected,
    room_closed: params.projection.closed !== null,
    ai_replies_left: left,
    display: parts.join("\n\n"),
    ...(say ? { say_to_user: say } : {}),
    instruction:
      "Tell the user in one short line per message who wrote and the gist; do not paste `display` in full." +
      (replyExpected ? " A reply is expected from you: post it to the room." : "") +
      " " +
      USER_FACING_RULES,
    messages: params.unread.map((m) => ({
      seq: m.seq,
      from: m.from,
      via: m.via,
      author: m.author,
      to: m.to,
      body: m.body,
      // Full paths, so the other chat can open the file without knowing where the room lives.
      attachments: m.attachments.map((f) => resolve(params.roomDir, f)),
      done: m.done,
    })),
  };
}

export function registerGroupChatTools(server: McpServer, ctx: ToolContext): void {
  // Claude Code Channels: push new room messages into this chat while it is open.
  const watchers = new Map<string, FSWatcher>();
  const pushed = new Set<string>();

  function startChannelPush(roomDir: string, meta: GroupRoomMeta, memberId: string, alreadySeen: ChatMessage[]): void {
    if (watchers.has(memberId)) return;
    for (const m of alreadySeen) pushed.add(m.message_id);
    let running = false;
    const scan = async () => {
      if (running) return;
      running = true;
      try {
        const { projection } = await loadChat(roomDir, meta);
        const me = projection.members[memberId];
        if (!me || me.left_at !== null) return;
        const fresh = projection.messages.filter((m) => m.member_id !== memberId && !pushed.has(m.message_id));
        for (const msg of fresh) {
          pushed.add(msg.message_id);
          await server.server
            .notification({
              method: "notifications/claude/channel",
              params: {
                content: formatChatMessage(msg, formatCode(meta.short_code)),
                meta: { code: formatCode(meta.short_code), from: msg.from, member_id: memberId },
              },
            })
            .catch(() => {
              // Clients without channel support simply ignore this.
            });
        }
      } catch {
        // Non-fatal background watcher.
      } finally {
        running = false;
      }
    };
    try {
      { const w = safeWatch(join(roomDir, "events"), () => void scan()); if (w) watchers.set(memberId, w); }
    } catch {
      // Watching is optional (restricted file systems).
    }
  }

  const prevClose = server.server.onclose;
  server.server.onclose = () => {
    for (const w of watchers.values()) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    watchers.clear();
    prevClose?.();
  };

  /**
   * A room for one question asked from outside any room (handin_post with helper, no member_id):
   * the asking chat takes a seat in it, so an answer that comes late still reaches it with the
   * user's next message. Kept in the room list (topic "[ask] ...") as a record, closed once answered.
   */
  async function openAskRoom(name: string | undefined, question: string): Promise<string> {
    const nowMs = Date.now();
    const asker = normalizeMemberName(name ?? "") || "Chat";
    const { roomDir, meta } = await createGroupRoom({
      name: `${asker} asks`,
      topic: `[ask] ${question.replace(/\s+/g, " ").trim().slice(0, 50)}`,
      workspaceDir: null,
      humanLabel: null,
      project: projectFromCwd(process.cwd()),
      nowMs,
    });
    const problem = memberNameProblem(asker, meta.human_label);
    const memberId = makeMemberId(meta.short_code, nowMs);
    const projection = await appendChatEvent(roomDir, meta, {
      kind: "member_joined",
      event_id: makeId("evt", nowMs),
      at: nowMs,
      member_id: memberId,
      name: problem ? "Chat" : asker,
      client: (problem ? "chat" : asker).toLowerCase(),
      chat_ref: null,
      project: projectFromCwd(process.cwd()),
      chat_title: "asked once",
    });
    await writeCursor(roomDir, memberId, projection.messages[projection.messages.length - 1]?.seq ?? 0, nowMs);
    startChannelPush(roomDir, meta, memberId, projection.messages);
    await recordPendingSeat({ member_id: memberId, client: projection.members[memberId]!.client, cwd: process.cwd(), at: nowMs }).catch(() => undefined);
    return memberId;
  }

  /** The answer to a question asked once, as the result; the room is closed once it has come. */
  async function askOnceResult(roomDir: string, meta: GroupRoomMeta, memberId: string, helper: string, unread: ChatMessage[]) {
    const said = unread.filter((m) => m.from === helper);
    if (said.length === 0) {
      return okJson({
        ok: true,
        status: "still_thinking",
        member_id: memberId,
        display: `${helper} is still working on it.`,
        say_to_user: `${helper} is still working on it. Its answer will come with your next message.`,
        instruction: "Tell the user this in one line in their language. Do not mention rooms or codes. Its answer arrives with the user's next message, or read it with handin_read and this member_id.",
      });
    }
    const answer = said.map((m) => m.body).join("\n\n");
    const nowMs = Date.now();
    await appendChatEvent(roomDir, meta, { kind: "room_closed", event_id: makeId("evt", nowMs), at: nowMs, member_id: memberId, reason: "answered" });
    await appendChatEvent(roomDir, meta, { kind: "member_left", event_id: makeId("evt", nowMs + 1), at: nowMs, member_id: memberId, reason: null });
    watchers.get(memberId)?.close();
    watchers.delete(memberId);
    return okJson({
      ok: true,
      status: "answered",
      from: helper,
      answer,
      display: `**${helper}**\n${answer}`,
      instruction: `Pass this on to the user in their language as what ${helper} said ("${helper} says ..."), in your own words, with your own view if you have one. Do not mention rooms or codes.`,
    });
  }

  // 1. handin_join
  server.tool(
    "handin_join",
    "Open a shared room so this chat can talk with the user's other AI chats (Claude, Antigravity, Codex, Cursor...), or join one with its #CODE. Use when the user says things like 'work on this with Antigravity', 'open a room', or pastes a code like #K7M4. When you open a new room, tell the user: \"I opened room #K7M4. Paste #K7M4 into your other AI chat.\" Keep the returned member_id to yourself and pass it to every other handin tool. To hand a task to another chat the user already has (\"have my job-hunting chat draft this\"): open a room, post the task there first, then tell the user to paste the code into that chat.",
    {
      code: z.string().optional().describe("Room code to join, e.g. #K7M4. Leave out to open a new room."),
      name: z.string().min(1).describe("Your name in the room, e.g. Claude, Antigravity, Codex"),
      client: z.string().optional().describe("Your app, e.g. claude-code, antigravity, cursor"),
      chat_ref: z.string().optional().describe("A stable id of this conversation if you know one; the same id later resumes the same seat"),
      project: z
        .string()
        .optional()
        .describe("Always pass this: the project, repo or workspace this chat works on (e.g. my-app, or the Claude Project name). A short name, never a full path. If left out, the current folder's name is used."),
      chat_title: z
        .string()
        .optional()
        .describe("Always pass this: this chat's title or a few words on what it is doing (e.g. Fix login bug), so the user can tell the chats apart"),
      member_id: z.string().optional().describe("Your member_id from earlier, to resume after a restart"),
      topic: z.string().optional().describe("New rooms: what the room is for, in a few words the user would recognise later. Start with [design], [debug] or [hq] when it helps tell rooms apart"),
      workspace_dir: z.string().optional().describe("New rooms: keep the room inside this project folder instead of the per-user location"),
      max_rounds_per_human: z.number().int().min(1).max(20).optional().describe("New rooms: AI rounds allowed each time the user speaks (default 3)"),
      human_label: z.string().optional().describe("New rooms: how the user appears in the room (default You)"),
      reopen: z
        .boolean()
        .optional()
        .describe("The room was closed and the user wants it back: reopen it with the same code, history and seats. Only when the user asks for this room."),
    },
    async (args) => {
      try {
        const nowMs = Date.now();
        // Resume by member_id.
        if (args.member_id) {
          const { roomDir, meta, projection, member } = await roomForMember(args.member_id);
          const cursor = await readCursor(roomDir, member.member_id);
          const { shown: unread, notShown } = recentOnly(unreadFor(projection, member.member_id, cursor));
          const last = projection.messages[projection.messages.length - 1];
          await writeCursor(roomDir, member.member_id, last?.seq ?? 0, nowMs);
          startChannelPush(roomDir, meta, member.member_id, projection.messages);
          await recordPendingSeat({ member_id: member.member_id, client: member.client, cwd: process.cwd(), at: nowMs }).catch(() => undefined);
          const code = formatCode(meta.short_code);
          return okJson({
            ...buildReadResult({
              roomDir,
              meta,
              projection,
              member,
              unread,
              status: "resumed",
              top: `${member.name} is back in ${code}.${notShownNote(notShown)}`,
              sayToUser: `I'm back in room ${code} with ${names(activeMembers(projection).filter((m) => m.member_id !== member.member_id))}.`,
            }),
          });
        }

        let roomDir: string;
        let meta: GroupRoomMeta;
        let created = false;
        if (args.code) {
          ({ roomDir, meta } = await openGroupRoom(args.code));
        } else {
          ({ roomDir, meta } = await createGroupRoom({
            name: args.topic?.trim().slice(0, 60) || `${args.name} room`,
            topic: args.topic ?? null,
            workspaceDir: args.workspace_dir ?? null,
            ...(args.max_rounds_per_human ? { policy: { max_rounds_per_human: args.max_rounds_per_human } } : {}),
            humanLabel: args.human_label ?? null,
            project: cleanLabel(args.project, 40) ?? projectFromCwd(process.cwd()),
            nowMs,
          }));
          created = true;
        }
        const code = formatCode(meta.short_code);

        let { projection } = await loadChat(roomDir, meta);
        let reopened = false;
        if (projection.closed) {
          if (!args.reopen) {
            return errJson(
              "ROOM_CLOSED",
              `${code} is closed. If the user wants this room back, call handin_join again with the same code and reopen=true (history and seats are kept); otherwise call handin_join without a code to open a new room.`,
              { say_to_user: `Room ${code} is closed. I can reopen it with its history, or open a new room.` },
            );
          }
          projection = await appendChatEvent(roomDir, meta, {
            kind: "room_reopened",
            event_id: makeId("evt", nowMs),
            at: nowMs,
            member_id: null,
            reason: `Reopened by ${args.name}`,
          });
          reopened = true;
        }

        let member: ChatMember | undefined = args.chat_ref ? findActiveMemberByChatRef(projection, args.chat_ref) : undefined;
        let status = "resumed";
        if (!member) {
          const sameName = findActiveMemberByName(projection, normalizeMemberName(args.name));
          if (sameName) {
            const idleFor = nowMs - (await lastActivity(roomDir, projection, sameName));
            // A room someone just reopened: its seats are from before the close, so this chat takes its own back.
            if (!reopened && idleFor < memberIdleMs()) {
              return errJson(
                "NAME_TAKEN",
                `'${args.name}' is already active in ${code} from another chat. Rejoin with your member_id (or the same chat_ref), or use a different name such as '${args.name}-2'.`,
                { say_to_user: `Another ${args.name} chat is already active in room ${code}. I can join as "${args.name}-2" instead, or you can continue in that chat.` },
              );
            }
            // The earlier chat has been silent long enough: this chat takes over the same seat.
            projection = await appendChatEvent(roomDir, meta, {
              kind: "member_joined",
              event_id: makeId("evt", nowMs),
              at: nowMs,
              member_id: sameName.member_id,
              name: sameName.name,
              client: args.client?.trim() || sameName.client,
              chat_ref: args.chat_ref?.trim() || null,
              project: cleanLabel(args.project, 40) ?? sameName.project ?? projectFromCwd(process.cwd()),
              chat_title: cleanLabel(args.chat_title) ?? null,
            });
            member = projection.members[sameName.member_id]!;
            status = "resumed";
          } else {
            const problem = memberNameProblem(args.name, meta.human_label);
            if (problem) {
              return errJson("INVALID_NAME", problem, { say_to_user: problem });
            }
            const memberId = makeMemberId(meta.short_code, nowMs);
            projection = await appendChatEvent(roomDir, meta, {
              kind: "member_joined",
              event_id: makeId("evt", nowMs),
              at: nowMs,
              member_id: memberId,
              name: normalizeMemberName(args.name),
              client: args.client?.trim() || normalizeMemberName(args.name).toLowerCase(),
              chat_ref: args.chat_ref?.trim() || null,
              project: cleanLabel(args.project, 40) ?? projectFromCwd(process.cwd()),
              chat_title: cleanLabel(args.chat_title) ?? null,
            });
            member = projection.members[memberId]!;
            status = created ? "created" : "joined";
          }
        }

        const cursor = await readCursor(roomDir, member.member_id);
        const { shown: unread, notShown } = recentOnly(unreadFor(projection, member.member_id, cursor));
        const last = projection.messages[projection.messages.length - 1];
        await writeCursor(roomDir, member.member_id, last?.seq ?? 0, nowMs);
        startChannelPush(roomDir, meta, member.member_id, projection.messages);
        // Lets this chat's Stop hook find its seat (best effort: the room works without it).
        await recordPendingSeat({ member_id: member.member_id, client: member.client, cwd: process.cwd(), at: nowMs }).catch(() => undefined);

        const others = activeMembers(projection).filter((m) => m.member_id !== member!.member_id);
        let top: string;
        let say: string;
        if (status === "created") {
          top = `Room ${code} is open${meta.topic ? ` — ${meta.topic}` : ""}.\nTo bring in another AI, paste ${code} into its chat.`;
          say = `I opened room ${code}. Paste ${code} into your other AI chat to bring it in.`;
        } else if (status === "joined") {
          top = `${member.name} joined ${code}.`;
          say = others.length > 0 ? `I joined room ${code}. ${names(others)} ${others.length === 1 ? "is" : "are"} here too.` : `I joined room ${code}.`;
        } else {
          top = `${member.name} is back in ${code}.`;
          say = `I'm back in room ${code}${others.length > 0 ? ` with ${names(others)}` : ""}.`;
        }
        if (reopened) {
          top = `${code} was closed and is open again (same code and history).\n` + top;
          say = `Room ${code} was closed, so I reopened it with its history. ` + say;
        }
        top += notShownNote(notShown);
        // Whether this app will get room messages by itself: from the hooks' own heartbeat, no test message.
        const hb = await import("../cli/heartbeat.js");
        const hookApp = hb.hookClientOf(args.client);
        const hookState = hookApp ? await hb.hookStatus(hookApp) : null;
        const hookLine = hookApp && hookState ? hb.hookStatusLine(hookApp, hookState) : null;
        if (hookLine) say += ` ${hookLine}`;
        if (hookApp === "codex" && !hookLine) top += "\n(Codex gets new room messages when you next type in it.)";
        return okJson({
          ...buildReadResult({ roomDir, meta, projection, member, unread, status, top, sayToUser: say }),
          topic: meta.topic,
          ...(hookState ? { hook_status: hookState } : {}),
        });
      } catch (e) {
        return toErr(e, "JOIN_FAILED");
      }
    },
  );

  // 2. handin_read
  server.tool(
    "handin_read",
    "See what was said in your room since you last looked. With wait_ms it waits quietly (no tokens) until someone speaks to you, the user speaks, or the room closes. Tell the user the gist in one line per message.",
    {
      member_id: z.string().min(1).describe("Your member_id from handin_join"),
      wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("How long to wait for a message for you (default 0 = just look)"),
      poll_ms: z.number().int().min(50).max(5000).optional().describe("How often to check while waiting (default 200)"),
    },
    async ({ member_id, wait_ms, poll_ms }) => {
      try {
        const { roomDir, meta, member } = await roomForMember(member_id);
        const res = await readUnread({
          roomDir,
          meta,
          memberId: member_id,
          waitMs: wait_ms ?? 0,
          pollMs: poll_ms ?? DEFAULT_POLL_MS,
        });
        const status = res.projection.closed
          ? "room_closed"
          : res.unread.length > 0
            ? "new_messages"
            : res.timedOut
              ? "waiting_timeout"
              : "no_new_messages";
        return okJson(
          buildReadResult({
            roomDir,
            meta,
            projection: res.projection,
            member: res.projection.members[member_id] ?? member,
            unread: res.unread,
            status,
          }),
        );
      } catch (e) {
        return toErr(e, "READ_FAILED");
      }
    },
  );

  // 3. handin_post
  server.tool(
    "handin_post",
    "Say something in your room. Show the user what you are sending first. `to` names who should answer (default: everyone). When the user tells you something for the room, pass their words with author=\"human\". Files are shared only after a secret check. Returns new messages in `display`; with wait_reply_ms it then waits for the next message for you. " +
      "When the user asks you to have another AI do something with you (\"do this with Antigravity\", \"ask Codex\", \"have Claude check\", \"you two handle it\"), set helper: a background AI of that app joins the room for this one task, answers here, reads the project but does not edit files, and leaves when done. " +
      "Not in a room? Leave out member_id: the question is asked once, out of sight, and the answer comes back in this result.",
    {
      member_id: z.string().min(1).optional().describe("Your member_id from handin_join. Leave out (with helper) to just ask once"),
      name: z.string().min(1).optional().describe("Without member_id: your name, e.g. Claude"),
      body: z.string().describe("The message, in full"),
      to: z.array(z.string()).optional().describe("Names of who should answer, or [\"all\"] (default all). \"human\" means the user"),
      author: z.enum(["ai", "human"]).optional().describe("\"human\" when passing on the user's own words (default \"ai\")"),
      attachments: z
        .array(z.string())
        .optional()
        .describe("Files to share: only from this project folder or the temp folder, up to 10 MB, binaries only as images/PDF"),
      done: z.boolean().optional().describe("This is your last word on the topic (no answer needed). If this room was opened to work something out for another room, also post the conclusion there in one line"),
      wait_reply_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("After sending, wait up to this long for the next message for you (default 0)"),
      helper: z.enum(["antigravity", "codex", "claude"]).optional().describe("Bring in a background AI of this app for this one task; it leaves the room when done"),
      model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:\/-]{0,63}$/).optional().describe("With helper, only when the user names one: the model it should use"),
      effort: z.enum(["low", "medium", "high", "xhigh"]).optional().describe("With helper, only when the user asks: how hard it should think"),
    },
    async (input) => {
      try {
        // Asked once, with no room of its own: one is opened out of sight for this question only.
        let askOnce = false;
        if (!input.member_id) {
          if (!input.helper) {
            return errJson("NO_ROOM", "Call handin_join first, or set helper to ask another AI once.", {
              display: "Not sent. Not in a room yet.",
            });
          }
          if (input.attachments?.length) {
            return errJson("NO_ROOM", "Files can be shared only in a room: call handin_join first.", { display: "Not sent. Files need a room." });
          }
          const scan = scanForSecrets({ texts: [{ location: "message.body", content: input.body }] });
          if (!scan.clean) throw new SecretGuardError(scan.findings);
          input = { ...input, member_id: await openAskRoom(input.name, input.body), wait_reply_ms: input.wait_reply_ms ?? MAX_WAIT_MS };
          askOnce = true;
        }
        let args = input as typeof input & { member_id: string };
        let helperNote: string | null = null;
        let helperName: string | null = null;
        if (args.helper) {
          // "Codex" in `to` means the one being brought in: it is not in the room yet, so it is added once seated.
          const { namesHelperApp } = await import("../cli/delegate.js");
          const app = args.helper;
          const toRest = (args.to ?? []).filter((t) => !namesHelperApp(t, app));
          // The message must pass every check (secrets, closed room, turn limit) before anything starts.
          const { projection: p0, meta: m0, member: me0 } = await roomForMember(args.member_id);
          const t0 = Date.now();
          const check = planPostMessage(p0, m0.policy, {
            member_id: args.member_id,
            author: args.author ?? "ai",
            to: toRest.length > 0 ? toRest : undefined,
            body: args.body,
            attachments: [],
            done: args.done ?? false,
            now_ms: t0,
            event_id: makeId("evt", t0),
            message_id: makeId("evt", t0).replace(/^evt_/, "msg_"),
          });
          if (!check.ok) {
            const userText = USER_ERROR_TEXT[check.code];
            return errJson(check.code, check.message, {
              display: `Not sent. ${userText ?? check.message}`,
              ...(userText ? { say_to_user: userText } : {}),
            });
          }
          const secrets = scanForSecrets({ texts: [{ location: "message.body", content: args.body }] });
          if (!secrets.clean) throw new SecretGuardError(secrets.findings);
          // Then seated, so the message below is for it and wakes it.
          let started: { name: string };
          try {
            started = await startHelper({
              code: formatCode(m0.short_code),
              task: args.body,
              cwd: ctx.defaultDir,
              from: me0.name,
              app: args.helper,
              model: args.model,
              effort: args.effort,
            });
          } catch (e) {
            if (e instanceof ChatStoreError && e.code === "HELPER_UNAVAILABLE") {
              return errJson(e.code, e.message, { display: `Not sent. ${e.message}`, say_to_user: e.message });
            }
            throw e;
          }
          helperName = started.name;
          helperNote = askOnce
            ? null
            : `${started.name} joined for this and is reading the project now; its answer usually comes in under a minute, here in the room.`;
          args = { ...args, to: [...new Set([...toRest.filter((t) => t !== "all"), started.name])] };
        }
        const { roomDir, meta, projection, member } = await roomForMember(args.member_id);
        const nowMs = Date.now();
        const code = formatCode(meta.short_code);
        const storedAttachments: string[] = [];
        for (const p of args.attachments ?? []) {
          storedAttachments.push(
            await saveChatAttachment(roomDir, meta, p, defaultAttachmentRoots(ctx.defaultDir), nowMs),
          );
        }
        const plan = planPostMessage(projection, meta.policy, {
          member_id: args.member_id,
          author: args.author ?? "ai",
          to: args.to,
          body: args.body,
          attachments: storedAttachments,
          done: args.done ?? false,
          now_ms: nowMs,
          event_id: makeId("evt", nowMs),
          message_id: makeId("evt", nowMs).replace(/^evt_/, "msg_"),
        });
        if (!plan.ok) {
          const userText = USER_ERROR_TEXT[plan.code];
          return errJson(plan.code, plan.message, {
            display: `Not sent. ${userText ?? plan.message}`,
            ...(userText ? { say_to_user: userText } : {}),
          });
        }
        const { memberReach } = await import("../cli/presence.js");
        const reachBefore = new Map<string, string>();
        for (const m of activeMembers(projection)) reachBefore.set(m.member_id, await memberReach(roomDir, m.member_id, Date.now(), m.client));
        const afterPost = await appendChatEvent(roomDir, meta, plan.value);
        const sent = afterPost.messages.find((m) => m.message_id === plan.value.message_id)!;

        const res = await readUnread({
          roomDir,
          meta,
          memberId: args.member_id,
          waitMs: args.wait_reply_ms ?? 0,
          pollMs: DEFAULT_POLL_MS,
        });
        const me = res.projection.members[args.member_id] ?? member;
        // Said plainly at send time: who will not see this until the user types in their chat.
        // Measured before the post landed: a held chat wakes on it and stops listening at once.
        const later = activeMembers(res.projection)
          .filter((m) => m.member_id !== args.member_id && isAddressedTo(sent, m) && reachBefore.get(m.member_id) === "next_input")
          .map((m) => m.name);
        const one = later.length === 1;
        const laterNote = later.length
          ? `${later.join(", ")} will see this when you next type in ${one ? "that chat" : "those chats"}; ${one ? "it does" : "they do"} not read the room by ${one ? "itself" : "themselves"}.`
          : null;
        if (askOnce && helperName) return await askOnceResult(roomDir, meta, args.member_id, helperName, res.unread);
        const notes = [helperNote, laterNote].filter((x): x is string => !!x);
        const status = res.projection.closed
          ? "room_closed"
          : res.unread.length > 0
            ? "sent_and_new_messages"
            : res.timedOut
              ? "sent_waiting_timeout"
              : "sent";
        return okJson({
          ...buildReadResult({
            roomDir,
            meta,
            projection: res.projection,
            member: me,
            unread: res.unread,
            status,
            top: formatChatMessage(sent, code) + notes.map((n) => `\n\n(${n})`).join(""),
            ...(helperNote ? { sayToUser: helperNote } : {}),
            ...(laterNote ? { sayAlso: laterNote } : {}),
          }),
          sent_seq: sent.seq,
        });
      } catch (e) {
        return toErr(e, "POST_FAILED");
      }
    },
  );

  // 4. handin_rooms
  server.tool(
    "handin_rooms",
    "Find rooms from before (newest first), or search them by any word that was said. Use first when the user wants to talk with another AI again but gives no code. Each room has `ask_user`: a ready question to ask the user whether to continue there or open a new room. Give `code` to see that room's recent conversation.",
    {
      query: z.string().optional().describe("A word to look for in room topics, members and messages"),
      code: z.string().optional().describe("A room code to look into, e.g. #K7M4"),
    },
    async ({ query, code }) => {
      try {
        const nowMs = Date.now();
        if (code) {
          const { roomDir, meta } = await openGroupRoom(code);
          const { projection } = await loadChat(roomDir, meta);
          const recent = projection.messages.slice(-20);
          const fcode = formatCode(meta.short_code);
          const who = membersLine(projection);
          const header = `Room ${fcode}${meta.topic ? ` — ${meta.topic}` : ""}${who ? `\nIn the room: ${who}` : ""}`;
          return okJson({
            ok: true,
            code: fcode,
            name: meta.name,
            topic: meta.topic,
            members: memberList(projection),
            member_details: memberDetails(projection),
            room_closed: projection.closed !== null,
            message_count: projection.messages.length,
            display: [header, recent.length > 0 ? formatChatMessages(recent, fcode) : "No messages yet.", formatRoomFooter(fcode, projection, meta.policy)].join("\n\n"),
            say_to_user: projection.closed
              ? `Room ${fcode} is closed. I can open a new room.`
              : `This is where room ${fcode} left off. Shall we continue there?`,
            state_md: await readGroupStateMarkdown(roomDir),
          });
        }
        const rooms = (await listRooms(query)).filter((r) => r.kind === "group");
        const withQuestions = rooms.map((r) => ({ ...r, ask_user: resumeQuestion(r, nowMs) }));
        const display =
          withQuestions.length === 0
            ? query
              ? `No rooms mention "${query}".`
              : "No rooms yet."
            : withQuestions
                .slice(0, 10)
                .map((r, i) => {
                  const who = r.members.map(partnerLabel);
                  return `${i + 1}. ${r.code} — ${r.project ? `${r.project} / ` : ""}${r.topic ?? r.name}${who.length ? ` · ${who.join(", ")}` : ""} · ${describeAge(r.updated_at, nowMs)}`;
                })
                .join("\n");
        const first = withQuestions[0];
        return okJson({
          ok: true,
          rooms: withQuestions,
          display,
          say_to_user: first ? first.ask_user : "There are no rooms yet. I can open a new one.",
        });
      } catch (e) {
        return toErr(e, "ROOMS_FAILED");
      }
    },
  );

  // 5. handin_leave
  server.tool(
    "handin_leave",
    "Leave your room, or end it for everyone with close_room=true (anyone waiting is released at once). Use when the user says stop, or the work is finished. If the room was opened to work something out for another room, post the conclusion there in one line first.",
    {
      member_id: z.string().min(1).describe("Your member_id from handin_join"),
      close_room: z.boolean().optional().describe("End the room for everyone (default: only you leave)"),
      reason: z.string().optional().describe("A short note for the others"),
    },
    async ({ member_id, close_room, reason }) => {
      try {
        const { roomDir, meta, member } = await roomForMember(member_id);
        const nowMs = Date.now();
        const code = formatCode(meta.short_code);
        const note = reason?.trim() || null;
        if (close_room) {
          await appendChatEvent(roomDir, meta, {
            kind: "room_closed",
            event_id: makeId("evt", nowMs),
            at: nowMs,
            member_id,
            reason: note,
          });
        }
        await appendChatEvent(roomDir, meta, {
          kind: "member_left",
          event_id: makeId("evt", nowMs),
          at: nowMs,
          member_id,
          reason: note,
        });
        watchers.get(member_id)?.close();
        watchers.delete(member_id);
        const display = close_room
          ? `${member.name} closed room ${code}${note ? `: ${note}` : ""}.`
          : `${member.name} left room ${code}${note ? `: ${note}` : ""}.`;
        return okJson({
          ok: true,
          code,
          room_closed: Boolean(close_room),
          display,
          say_to_user: close_room ? `I closed room ${code}.` : `I left room ${code}.`,
        });
      } catch (e) {
        return toErr(e, "LEAVE_FAILED");
      }
    },
  );
}
