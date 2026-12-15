/**
 * handin v0.3 group chat core (pure, I/O-free, clock-free).
 *
 * A room is a timeline of immutable events. Every AI chat that joins becomes a
 * member with its own `member_id` and read cursor, so 2, 3 or more chats (plus
 * the human, relayed through any of them) share one conversation.
 */

import type { GuardResult } from "./types.js";

export const ALL_RECIPIENTS = "all";
export const HUMAN_RECIPIENT = "human";

export type ChatAuthorKind = "ai" | "human";

export interface ChatPolicy {
  /** AI turns allowed per human message = max_rounds_per_human x active AI members. */
  max_rounds_per_human: number;
  secret_guard: boolean;
}

export const DEFAULT_CHAT_POLICY: ChatPolicy = {
  max_rounds_per_human: 3,
  secret_guard: true,
};

interface ChatEventBase {
  event_id: string;
  at: number;
}

export interface MemberJoinedEvent extends ChatEventBase {
  kind: "member_joined";
  member_id: string;
  name: string;
  client: string;
  chat_ref: string | null;
  /** Which project/repo/folder this chat works on (optional, short, no paths). */
  project?: string | null;
  /** The chat's own title, so the user can tell which window it is (optional). */
  chat_title?: string | null;
}

export interface MemberLeftEvent extends ChatEventBase {
  kind: "member_left";
  member_id: string;
  reason: string | null;
}

export interface MessagePostedEvent extends ChatEventBase {
  kind: "message_posted";
  message_id: string;
  member_id: string;
  author: ChatAuthorKind;
  to: string[];
  body: string;
  attachments: string[];
  done: boolean;
}

export interface RoomClosedEvent extends ChatEventBase {
  kind: "room_closed";
  member_id: string | null;
  reason: string | null;
}

/** Undoes a close: same code, history and seats. */
export interface RoomReopenedEvent extends ChatEventBase {
  kind: "room_reopened";
  member_id: string | null;
  reason: string | null;
}

export type ChatEvent = MemberJoinedEvent | MemberLeftEvent | MessagePostedEvent | RoomClosedEvent | RoomReopenedEvent;

export interface ChatMember {
  member_id: string;
  name: string;
  client: string;
  chat_ref: string | null;
  project: string | null;
  chat_title: string | null;
  joined_at: number;
  left_at: number | null;
}

/** Strips control, bidi and Markdown characters from a short label and caps its length. */
export function cleanLabel(raw: string | null | undefined, max = 60): string | null {
  if (!raw) return null;
  const s = raw
    .normalize("NFKC")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, "")
    .replace(/[()\[\]*`#<>|~\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return null;
  return [...s].length > max ? [...s].slice(0, max - 1).join("") + "…" : s;
}

/** "my-app · Fix login" for a member, or "" when neither is known. */
export function memberContext(m: Pick<ChatMember, "project" | "chat_title">): string {
  return [m.project, m.chat_title].filter(Boolean).join(" · ");
}

export interface ChatMessage {
  seq: number;
  message_id: string;
  member_id: string;
  /** Display name of the speaker (the human label for author=human). */
  from: string;
  /** Name of the member chat that relayed a human message, else null. */
  via: string | null;
  author: ChatAuthorKind;
  to: string[];
  body: string;
  attachments: string[];
  done: boolean;
  at: number;
}

export interface ChatProjection {
  members: Record<string, ChatMember>;
  messages: ChatMessage[];
  closed: { at: number; reason: string | null } | null;
  event_count: number;
}

export interface ProjectChatOptions {
  human_label?: string;
}

/** Events must be ordered by `event_id` (ULIDs sort by time). */
export const DEFAULT_HUMAN_LABEL = "You";

export function projectChat(events: readonly ChatEvent[], options: ProjectChatOptions = {}): ChatProjection {
  const humanLabel = options.human_label?.trim() || DEFAULT_HUMAN_LABEL;
  const members: Record<string, ChatMember> = {};
  const messages: ChatMessage[] = [];
  let closed: ChatProjection["closed"] = null;

  for (const ev of events) {
    switch (ev.kind) {
      case "member_joined": {
        const prev = members[ev.member_id];
        members[ev.member_id] = {
          member_id: ev.member_id,
          name: ev.name,
          client: ev.client,
          chat_ref: ev.chat_ref,
          project: ev.project ?? prev?.project ?? null,
          chat_title: ev.chat_title ?? prev?.chat_title ?? null,
          joined_at: prev?.joined_at ?? ev.at,
          left_at: null,
        };
        break;
      }
      case "member_left": {
        const m = members[ev.member_id];
        if (m) members[ev.member_id] = { ...m, left_at: ev.at };
        break;
      }
      case "message_posted": {
        const speaker = members[ev.member_id];
        const speakerName = speaker?.name ?? "Unknown";
        messages.push({
          seq: messages.length + 1,
          message_id: ev.message_id,
          member_id: ev.member_id,
          from: ev.author === "human" ? humanLabel : speakerName,
          via: ev.author === "human" ? speakerName : null,
          author: ev.author,
          to: ev.to,
          body: ev.body,
          attachments: ev.attachments,
          done: ev.done,
          at: ev.at,
        });
        break;
      }
      case "room_closed":
        closed = { at: ev.at, reason: ev.reason };
        break;
      case "room_reopened":
        closed = null;
        break;
    }
  }

  return { members, messages, closed, event_count: events.length };
}

export function activeMembers(proj: ChatProjection): ChatMember[] {
  return Object.values(proj.members)
    .filter((m) => m.left_at === null)
    .sort((a, b) => a.joined_at - b.joined_at);
}

export function findActiveMemberByName(proj: ChatProjection, name: string): ChatMember | undefined {
  const wanted = name.trim().toLowerCase();
  return activeMembers(proj).find((m) => m.name.trim().toLowerCase() === wanted);
}

export function findActiveMemberByChatRef(proj: ChatProjection, chatRef: string): ChatMember | undefined {
  const wanted = chatRef.trim();
  if (!wanted) return undefined;
  return activeMembers(proj).find((m) => m.chat_ref === wanted);
}

/**
 * One-task background helpers (handin_post with helper). They answer the one thing they were
 * brought in for and leave, so their answers do not use up the room's AI turns: the chats that
 * ask them still do, which keeps any back-and-forth bounded.
 */
export const ONE_TASK_HELPER_CLIENTS: ReadonlySet<string> = new Set(["antigravity-helper", "codex-helper", "claude-helper"]);

export function isOneTaskHelper(member: ChatMember | undefined): boolean {
  return !!member && ONE_TASK_HELPER_CLIENTS.has(member.client);
}

/** AI messages posted since the latest human message (or since the room started); helpers' answers not counted. */
export function aiPostsSinceLastHuman(proj: ChatProjection): number {
  let count = 0;
  for (let i = proj.messages.length - 1; i >= 0; i -= 1) {
    const msg = proj.messages[i]!;
    if (msg.author === "human") break;
    if (isOneTaskHelper(proj.members[msg.member_id])) continue;
    count += 1;
  }
  return count;
}

export function aiTurnLimit(proj: ChatProjection, policy: ChatPolicy): number {
  const aiCount = Math.max(1, activeMembers(proj).filter((m) => !isOneTaskHelper(m)).length);
  return Math.max(1, policy.max_rounds_per_human) * aiCount;
}

export interface PlanPostInput {
  member_id: string;
  author: ChatAuthorKind;
  to: readonly string[] | undefined;
  body: string;
  attachments: readonly string[];
  done: boolean;
  now_ms: number;
  event_id: string;
  message_id: string;
}

/** Normalizes recipients: empty or containing "all" means everyone. Names resolve case-insensitively. */
export function normalizeRecipients(
  proj: ChatProjection,
  to: readonly string[] | undefined,
): GuardResult<string[]> {
  const raw = (to ?? []).map((t) => t.trim()).filter(Boolean);
  if (raw.length === 0 || raw.some((t) => t.toLowerCase() === ALL_RECIPIENTS)) {
    return { ok: true, value: [ALL_RECIPIENTS] };
  }
  const out: string[] = [];
  for (const name of raw) {
    if (name.toLowerCase() === HUMAN_RECIPIENT) {
      if (!out.includes(HUMAN_RECIPIENT)) out.push(HUMAN_RECIPIENT);
      continue;
    }
    const member = findActiveMemberByName(proj, name);
    if (!member) {
      const names = activeMembers(proj).map((m) => m.name);
      return {
        ok: false,
        code: "UNKNOWN_RECIPIENT",
        message: `No active member named '${name}'. Active members: ${names.join(", ") || "(none)"}. Use "all" to address everyone.`,
      };
    }
    if (!out.includes(member.name)) out.push(member.name);
  }
  return { ok: true, value: out };
}

export function planPostMessage(
  proj: ChatProjection,
  policy: ChatPolicy,
  input: PlanPostInput,
): GuardResult<MessagePostedEvent> {
  if (proj.closed) {
    return { ok: false, code: "ROOM_CLOSED", message: "This room is closed. To keep using it, call handin_join with its code and reopen=true; or open a new room." };
  }
  const member = proj.members[input.member_id];
  if (!member) {
    return { ok: false, code: "UNKNOWN_MEMBER", message: `Unknown member_id '${input.member_id}'. Call handin_join first.` };
  }
  if (member.left_at !== null) {
    return { ok: false, code: "MEMBER_LEFT", message: "This member already left the room. Call handin_join again to rejoin." };
  }
  const body = input.body.trim();
  if (!body && input.attachments.length === 0) {
    return { ok: false, code: "EMPTY_MESSAGE", message: "Message body is empty and has no attachments." };
  }
  const recipients = normalizeRecipients(proj, input.to);
  if (!recipients.ok) return recipients;

  if (input.author === "ai" && !isOneTaskHelper(member)) {
    const used = aiPostsSinceLastHuman(proj);
    const limit = aiTurnLimit(proj, policy);
    if (used >= limit) {
      return {
        ok: false,
        code: "TURN_LIMIT_REACHED",
        message: `AI turn limit reached (${used}/${limit} AI messages since the user last spoke). Wait for the user, then relay what they say with author="human".`,
      };
    }
  }

  return {
    ok: true,
    value: {
      kind: "message_posted",
      event_id: input.event_id,
      at: input.now_ms,
      message_id: input.message_id,
      member_id: input.member_id,
      author: input.author,
      to: recipients.value,
      body,
      attachments: [...input.attachments],
      done: input.done,
    },
  };
}

/** Messages after `lastReadSeq` that this member did not post itself. */
export function unreadFor(proj: ChatProjection, memberId: string, lastReadSeq: number): ChatMessage[] {
  return proj.messages.filter((m) => m.seq > lastReadSeq && m.member_id !== memberId);
}

/** True when the message is a human message or addressed to this member (directly or via "all"). */
export function isAddressedTo(msg: ChatMessage, member: ChatMember): boolean {
  if (msg.author === "human") return true;
  if (msg.to.includes(ALL_RECIPIENTS)) return true;
  const wanted = member.name.trim().toLowerCase();
  return msg.to.some((t) => t.trim().toLowerCase() === wanted);
}

/** A reply is expected for human messages, and for AI messages addressed to this member that are not marked done. */
export function expectsReplyFrom(msg: ChatMessage, member: ChatMember): boolean {
  if (msg.author === "human") return true;
  return isAddressedTo(msg, member) && !msg.done;
}

function describeRecipients(to: readonly string[]): string {
  if (to.includes(ALL_RECIPIENTS)) return "everyone";
  return to.join(", ");
}

/** "artifacts/art_01J..._fix.diff" -> "fix.diff" (the stored path stays in the structured result). */
export function attachmentDisplayName(storedPath: string): string {
  const base = storedPath.split(/[/\\]/).pop() ?? storedPath;
  return base.replace(/^art_[0-9A-Z]+_/, "");
}

/**
 * One chat bubble, LINE/Slack style: a bold "Sender → Recipient" line, then the
 * full, never-truncated body, then attachment names. No internal ids.
 * (`_code` is kept for API stability; the room code is shown once in the footer.)
 */
export function formatChatMessage(msg: ChatMessage, _code?: string): string {
  const via = msg.via ? ` (in ${msg.via}'s chat)` : "";
  const final = msg.done ? " · final" : "";
  const lines = [`**${msg.from}${via} → ${describeRecipients(msg.to)}**${final}`, msg.body];
  if (msg.attachments.length > 0) {
    lines.push(`Attached: ${msg.attachments.map(attachmentDisplayName).join(", ")}`);
  }
  return lines.join("\n");
}

export function formatChatMessages(msgs: readonly ChatMessage[], code?: string): string {
  return msgs.map((m) => formatChatMessage(m, code)).join("\n\n");
}

/** AI messages still allowed before the room waits for the human. */
export function remainingAiTurns(proj: ChatProjection, policy: ChatPolicy): number {
  return Math.max(0, aiTurnLimit(proj, policy) - aiPostsSinceLastHuman(proj));
}

/** One quiet status line under the messages: room, who is in it, and when the AIs will pause. */
export function formatRoomFooter(code: string, proj: ChatProjection, policy: ChatPolicy): string {
  if (proj.closed) return `_${code} is closed._`;
  const names = activeMembers(proj).map((m) => m.name);
  const left = remainingAiTurns(proj, policy);
  const pause =
    left === 0
      ? "the AIs are waiting for you to say something"
      : `${left} more AI ${left === 1 ? "reply" : "replies"} before they wait for you`;
  return `_${code} · ${names.join(", ") || "nobody yet"} · ${pause}_`;
}

export interface GroupStateHeader {
  code: string;
  name: string;
  topic: string | null;
  policy: ChatPolicy;
}

/** Deterministic STATE.md for a group room (members + recent timeline). */
export function renderGroupStateMarkdown(
  header: GroupStateHeader,
  proj: ChatProjection,
  recent = 20,
): string {
  const lines: string[] = [];
  lines.push(`# handin room ${header.code} — ${header.name}`);
  lines.push("");
  if (header.topic) lines.push(`- topic: ${header.topic}`);
  lines.push(
    `- status: ${proj.closed ? "closed" : "open"} | messages: ${proj.messages.length} | events: ${proj.event_count}`,
  );
  lines.push(
    `- policy: max_rounds_per_human=${header.policy.max_rounds_per_human}, secret_guard=${header.policy.secret_guard}`,
  );
  lines.push("");
  lines.push("## Members");
  const all = Object.values(proj.members).sort((a, b) => a.joined_at - b.joined_at);
  if (all.length === 0) lines.push("- (none)");
  for (const m of all) {
    lines.push(`- ${m.name} (${m.client})${m.left_at !== null ? " — left" : ""}`);
  }
  lines.push("");
  lines.push(`## Recent messages (last ${recent})`);
  const tail = proj.messages.slice(-recent);
  if (tail.length === 0) lines.push("- (none)");
  for (const msg of tail) {
    lines.push("");
    lines.push(formatChatMessage(msg, header.code));
  }
  lines.push("");
  return lines.join("\n");
}
