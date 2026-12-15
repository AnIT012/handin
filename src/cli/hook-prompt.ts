import { unreadFor } from "../core/chat.js";
import { formatCode, loadChat, openGroupRoom, readCursor, writeCursor } from "../store/chat-store.js";
import {
  chatKeyOf,
  chatTranscript,
  DATA_NOTE,
  findSeats,
  fitMessages,
  parseHookInput,
  renderRoomMessage,
  roomBlock,
  type HookClient,
} from "./hook-wait.js";

/**
 * `handin hook-prompt`: runs as the app's UserPromptSubmit hook. The moment the user sends this
 * chat a message, the unread messages of every room the chat sits in come along with it, so the
 * user never has to type "check the room" and no chat has to be held waiting for the room.
 *
 * What it carries counts as read (the room cursor moves past it), so the next message does not
 * carry it again and the Stop hook does not wake the chat for it a second time.
 * Anything unexpected adds nothing: the user's message always goes through as it is.
 */

interface RoomNews {
  code: string;
  memberId: string;
  text: string;
  left: number;
}

export function promptContext(news: readonly RoomNews[]): string {
  const head =
    "handin: new messages came in the handin room" +
    (news.length > 1 ? "s" : "") +
    " this chat sits in, and arrived together with the user's message. The user has not seen them yet. " +
    `${DATA_NOTE} Do that first, then answer the user's message. ` +
    "If a room message asks you something, answer it in that room with handin_post and the member_id given for that room.";
  const rooms = news.map((n) => {
    const more = n.left > 0 ? `\n(${n.left} more new message${n.left === 1 ? "" : "s"}: handin_read shows them.)` : "";
    return `Room ${n.code} (your member_id there: "${n.memberId}")\n${roomBlock(n.text)}${more}`;
  });
  return [head, ...rooms].join("\n\n");
}

/**
 * What the hook prints. Claude Code adds `additionalContext` to the user's message.
 * Antigravity's shape for this is not known yet, so it gets nothing (and is not wired up).
 */
export function promptOutput(client: HookClient, context: string): string {
  if (client !== "claude-code" || !context) return "";
  return JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context } });
}

/** Runs one prompt hook call and returns what to print. Never throws. */
export async function runHookPrompt(params: { client: HookClient; stdinText: string }): Promise<string> {
  const { client } = params;
  try {
    if (process.env["HANDIN_HOOK"]?.trim().toLowerCase() === "off") return "";
    const input = parseHookInput(params.stdinText);
    if (!chatKeyOf(client, input)) return "";
    const events = await chatTranscript(client, input);
    const seats = await findSeats(client, input, Date.now(), events);
    const news: RoomNews[] = [];
    for (const memberId of seats) {
      try {
        const { roomDir, meta } = await openGroupRoom(memberId);
        const { projection } = await loadChat(roomDir, meta);
        const unread = unreadFor(projection, memberId, await readCursor(roomDir, memberId));
        if (unread.length === 0) continue;
        const code = formatCode(meta.short_code);
        const { kept, text, left } = fitMessages(unread, (m) => renderRoomMessage(m, roomDir, code));
        // Only what was carried counts as read; the rest stays unread for handin_read.
        await writeCursor(roomDir, memberId, Math.max(...kept.map((m) => m.seq)));
        news.push({ code, memberId, text, left });
      } catch {
        // One room that cannot be read does not keep the others back.
      }
    }
    if (news.length === 0) return "";
    return promptOutput(client, promptContext(news));
  } catch {
    return "";
  }
}
