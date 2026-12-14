import { watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  activeMembers,
  aiPostsSinceLastHuman,
  aiTurnLimit,
  expectsReplyFrom,
  findActiveMemberByChatRef,
  findActiveMemberByName,
  formatChatMessage,
  formatChatMessages,
  isAddressedTo,
  planPostMessage,
  unreadFor,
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
  saveChatAttachment,
  writeCursor,
  type GroupRoomMeta,
} from "../store/chat-store.js";
import { makeId, SecretGuardError } from "../store/folder-store.js";

export const GROUP_TOOL_NAMES = [
  "handin_join",
  "handin_read",
  "handin_post",
  "handin_rooms",
  "handin_leave",
] as const;

export const GROUP_SERVER_INSTRUCTIONS =
  "handin connects the user's open AI chats (and the user) in one group room. " +
  "Keep the member_id returned by handin_join and pass it on every call. " +
  "Every handin result has a `display` field: paste it into your chat verbatim, unshortened, before doing anything else, so the user can follow the whole conversation in every chat. " +
  "Before sending, show what you are about to post. " +
  "When the user tells you something meant for the room, relay it with handin_post(author=\"human\"). " +
  "Messages pushed as <channel source=\"handin\"> are new room messages: show them verbatim, then call handin_read.";

const MAX_WAIT_MS = 120_000;
const DEFAULT_POLL_MS = 200;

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

function toErr(e: unknown, fallbackCode: string) {
  if (e instanceof SecretGuardError) {
    return errJson(e.code, e.message, { findings: e.findings });
  }
  if (e instanceof ChatStoreError) return errJson(e.code, e.message);
  return errJson(fallbackCode, e instanceof Error ? e.message : String(e));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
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
  return activeMembers(proj).map((m) => `${m.name} (${m.client})`);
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
        if (last) await writeCursor(params.roomDir, params.memberId, last.seq);
        return { projection, unread, woke: relevant, timedOut: wantWait && expired && !relevant && !closedOrLeft };
      }
    }
    await sleep(params.pollMs);
  }
}

function buildReadResult(params: {
  meta: GroupRoomMeta;
  projection: ChatProjection;
  member: ChatMember;
  unread: ChatMessage[];
  status: string;
  extraDisplayTop?: string;
}) {
  const code = formatCode(params.meta.short_code);
  const replyExpected = params.unread.some((m) => expectsReplyFrom(m, params.member));
  const unreadText = params.unread.length > 0 ? formatChatMessages(params.unread, code) : "";
  const closedLine = params.projection.closed
    ? `[${code}] Room closed${params.projection.closed.reason ? `: ${params.projection.closed.reason}` : ""}.`
    : "";
  const display = [params.extraDisplayTop ?? "", unreadText, closedLine].filter(Boolean).join("\n\n") ||
    `[${code}] No new messages.`;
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
    ai_turns: `${aiPostsSinceLastHuman(params.projection)}/${aiTurnLimit(params.projection, params.meta.policy)} since last human message`,
    display,
    instruction:
      "Paste `display` into your chat verbatim (do not shorten it) before doing anything else." +
      (replyExpected ? " A reply is expected from you: answer with handin_post." : ""),
    messages: params.unread.map((m) => ({
      seq: m.seq,
      from: m.from,
      via: m.via,
      author: m.author,
      to: m.to,
      body: m.body,
      attachments: m.attachments,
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
                meta: { code: formatCode(meta.short_code), seq: String(msg.seq), from: msg.from, member_id: memberId },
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
      watchers.set(memberId, watch(join(roomDir, "events"), () => void scan()));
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

  // 1. handin_join
  server.tool(
    "handin_join",
    "Create or join a handin group room so this chat can talk with other AI chats (Claude, Antigravity, Codex, Cursor...) and the user. Without `code` a new room and #CODE are created; give the #CODE to the other chats. Returns your member_id (pass it to every other handin tool) and all messages you have not seen yet in `display` (paste it verbatim).",
    {
      code: z.string().optional().describe("4-char #CODE of an existing room. Omit to create a new room."),
      name: z.string().min(1).describe("Your display name in the room, e.g. Claude, Antigravity, Codex"),
      client: z.string().optional().describe("Your client app, e.g. claude-code, antigravity, cursor"),
      chat_ref: z.string().optional().describe("A stable id of this chat/conversation if you know it; rejoining with the same chat_ref resumes the same member"),
      member_id: z.string().optional().describe("Your existing member_id to resume after a restart"),
      topic: z.string().optional().describe("What the room is for (new rooms only)"),
      workspace_dir: z.string().optional().describe("Store the room inside this project folder (.handin/rooms/<CODE>) instead of the default per-user location"),
      max_rounds_per_human: z.number().int().min(1).max(20).optional().describe("New rooms only: AI rounds allowed per human message (default 3)"),
      human_label: z.string().optional().describe("New rooms only: how the human is labelled in the timeline (default Human)"),
    },
    async (args) => {
      try {
        const nowMs = Date.now();
        // Resume by member_id.
        if (args.member_id) {
          const { roomDir, meta, projection, member } = await roomForMember(args.member_id);
          const cursor = await readCursor(roomDir, member.member_id);
          const unread = unreadFor(projection, member.member_id, cursor);
          const last = projection.messages[projection.messages.length - 1];
          if (last) await writeCursor(roomDir, member.member_id, last.seq);
          startChannelPush(roomDir, meta, member.member_id, projection.messages);
          return okJson({
            ...buildReadResult({
              meta,
              projection,
              member,
              unread,
              status: "resumed",
              extraDisplayTop: `[${formatCode(meta.short_code)}] ${member.name} is back. Members: ${memberList(projection).join(", ")}`,
            }),
            state_md: await readGroupStateMarkdown(roomDir),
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
            nowMs,
          }));
          created = true;
        }

        let { projection } = await loadChat(roomDir, meta);
        if (projection.closed) {
          return errJson("ROOM_CLOSED", `${formatCode(meta.short_code)} is closed. Call handin_join without a code to start a new room.`);
        }

        let member: ChatMember | undefined = args.chat_ref ? findActiveMemberByChatRef(projection, args.chat_ref) : undefined;
        let status = "resumed";
        if (!member) {
          if (findActiveMemberByName(projection, args.name)) {
            return errJson(
              "NAME_TAKEN",
              `'${args.name}' is already an active member of ${formatCode(meta.short_code)} from another chat. Rejoin with your member_id (or the same chat_ref), or pick a different name such as '${args.name}-2'.`,
            );
          }
          const memberId = makeMemberId(meta.short_code, nowMs);
          projection = await appendChatEvent(roomDir, meta, {
            kind: "member_joined",
            event_id: makeId("evt", nowMs),
            at: nowMs,
            member_id: memberId,
            name: args.name.trim(),
            client: args.client?.trim() || args.name.trim().toLowerCase(),
            chat_ref: args.chat_ref?.trim() || null,
          });
          member = projection.members[memberId]!;
          status = created ? "created" : "joined";
        }

        const cursor = await readCursor(roomDir, member.member_id);
        const unread = unreadFor(projection, member.member_id, cursor);
        const last = projection.messages[projection.messages.length - 1];
        if (last) await writeCursor(roomDir, member.member_id, last.seq);
        startChannelPush(roomDir, meta, member.member_id, projection.messages);

        const code = formatCode(meta.short_code);
        const top = created
          ? `[${code}] Room created${meta.topic ? ` — ${meta.topic}` : ""}. Share ${code} with the other chats so they can join. Members: ${memberList(projection).join(", ")}`
          : `[${code}] ${member.name} joined. Members: ${memberList(projection).join(", ")}`;
        return okJson({
          ...buildReadResult({ meta, projection, member, unread, status, extraDisplayTop: top }),
          topic: meta.topic,
          state_md: await readGroupStateMarkdown(roomDir),
        });
      } catch (e) {
        return toErr(e, "JOIN_FAILED");
      }
    },
  );

  // 2. handin_read
  server.tool(
    "handin_read",
    "Read new messages in your handin room (advances your read position). With wait_ms it waits without using tokens until a message for you, a human message, or a room close arrives. Paste `display` into your chat verbatim.",
    {
      member_id: z.string().min(1).describe("Your member_id from handin_join"),
      wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("Max ms to wait for a relevant message (default 0 = return immediately)"),
      poll_ms: z.number().int().min(50).max(5000).optional().describe("Poll interval while waiting (default 200)"),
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
          buildReadResult({ meta, projection: res.projection, member: res.projection.members[member_id] ?? member, unread: res.unread, status }),
        );
      } catch (e) {
        return toErr(e, "READ_FAILED");
      }
    },
  );

  // 3. handin_post
  server.tool(
    "handin_post",
    "Post a message to your handin room. Show the message in your chat before posting. `to` addresses specific members by name (default: everyone); only addressed AIs are expected to reply. Use author=\"human\" to relay what the user just told you. Attachments are copied into the room after Secret Guard checks. Returns any unread messages in `display`; with wait_reply_ms it then waits for the next message for you.",
    {
      member_id: z.string().min(1).describe("Your member_id from handin_join"),
      body: z.string().describe("Message text (full, no summaries needed)"),
      to: z.array(z.string()).optional().describe("Member names to address, or [\"all\"] (default all). \"human\" addresses the user"),
      author: z.enum(["ai", "human"]).optional().describe("\"human\" when relaying the user's own words (default \"ai\")"),
      attachments: z
        .array(z.string())
        .optional()
        .describe("Local file paths to attach: files in this workspace or the temp folder only, max 10 MB, binaries only as images/PDF (Secret Guard checked)"),
      done: z.boolean().optional().describe("Mark this as your final word on the topic (no reply expected)"),
      wait_reply_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("After posting, wait up to this long for the next message for you (default 0)"),
    },
    async (args) => {
      try {
        const { roomDir, meta, projection, member } = await roomForMember(args.member_id);
        const nowMs = Date.now();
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
          return errJson(plan.code, plan.message, {
            display: `[${formatCode(meta.short_code)}] Not sent (${plan.code}): ${plan.message}`,
          });
        }
        const afterPost = await appendChatEvent(roomDir, meta, plan.value);
        const sent = afterPost.messages.find((m) => m.message_id === plan.value.message_id)!;
        const sentText = formatChatMessage(sent, formatCode(meta.short_code));

        const res = await readUnread({
          roomDir,
          meta,
          memberId: args.member_id,
          waitMs: args.wait_reply_ms ?? 0,
          pollMs: DEFAULT_POLL_MS,
        });
        const me = res.projection.members[args.member_id] ?? member;
        const status = res.projection.closed
          ? "room_closed"
          : res.unread.length > 0
            ? "sent_and_new_messages"
            : res.timedOut
              ? "sent_waiting_timeout"
              : "sent";
        return okJson({
          ...buildReadResult({
            meta,
            projection: res.projection,
            member: me,
            unread: res.unread,
            status,
            extraDisplayTop: sentText,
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
    "List handin rooms on this machine (newest first) or search them by keyword, including message text. Give `code` to see one room's members and recent messages (STATE.md). Call this first when the user asks to talk with another AI again without giving a #CODE.",
    {
      query: z.string().optional().describe("Keyword to search room names, topics, members and messages"),
      code: z.string().optional().describe("A #CODE to inspect in detail"),
    },
    async ({ query, code }) => {
      try {
        if (code) {
          const { roomDir, meta } = await openGroupRoom(code);
          const { projection } = await loadChat(roomDir, meta);
          const recent = projection.messages.slice(-20);
          return okJson({
            ok: true,
            code: formatCode(meta.short_code),
            name: meta.name,
            topic: meta.topic,
            members: memberList(projection),
            room_closed: projection.closed !== null,
            message_count: projection.messages.length,
            display: recent.length > 0 ? formatChatMessages(recent, formatCode(meta.short_code)) : `[${formatCode(meta.short_code)}] No messages yet.`,
            state_md: await readGroupStateMarkdown(roomDir),
          });
        }
        const rooms = await listRooms(query);
        const display =
          rooms.length === 0
            ? "No handin rooms found."
            : rooms
                .map((r) => `${r.code} ${r.name}${r.kind === "legacy" ? " (v0.2 session)" : ""}${r.members.length ? ` — ${r.members.join(", ")}` : ""}`)
                .join("\n");
        return okJson({ ok: true, rooms, display });
      } catch (e) {
        return toErr(e, "ROOMS_FAILED");
      }
    },
  );

  // 5. handin_leave
  server.tool(
    "handin_leave",
    "Leave your handin room, or close it for everyone with close_room=true (waiting members are released immediately). Use when the user says stop or the work is finished.",
    {
      member_id: z.string().min(1).describe("Your member_id from handin_join"),
      close_room: z.boolean().optional().describe("Close the room for all members (default false: only you leave)"),
      reason: z.string().optional().describe("Optional reason shown to the others"),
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
          ? `[${code}] ${member.name} closed the room${note ? `: ${note}` : ""}.`
          : `[${code}] ${member.name} left the room${note ? `: ${note}` : ""}.`;
        return okJson({ ok: true, code, room_closed: Boolean(close_room), display });
      } catch (e) {
        return toErr(e, "LEAVE_FAILED");
      }
    },
  );
}
