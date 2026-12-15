import { spawn as nodeSpawn, spawnSync, type SpawnOptions } from "node:child_process";
import { type FSWatcher } from "node:fs";
import { safeWatch } from "../store/safe-watch.js";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  remainingAiTurns,
  type ChatMessage,
  type ChatPolicy,
  type ChatProjection,
} from "../core/chat.js";
import { createHandinMcpServer } from "../mcp/server.js";
import { formatCode, listRooms, loadChat, openGroupRoom } from "../store/chat-store.js";

// ---------------------------------------------------------------------------
// handin claude: start Claude Code with handin's push channel, no long flags.
// ---------------------------------------------------------------------------

export const CLAUDE_CHANNEL_FLAGS = ["--dangerously-load-development-channels", "server:handin"] as const;

export function buildClaudeLaunch(userArgs: readonly string[]): { command: string; args: string[] } {
  return { command: "claude", args: [...CLAUDE_CHANNEL_FLAGS, ...userArgs] };
}

export const CLAUDE_NOT_FOUND_MESSAGE =
  "Claude Code is not installed (the `claude` command was not found). Install it from https://claude.com/claude-code, then run `handin claude` again.";

type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => {
  on(event: "error", cb: (err: NodeJS.ErrnoException) => void): unknown;
  on(event: "exit", cb: (code: number | null) => void): unknown;
};

/**
 * On Windows, `claude` may be claude.exe (run directly) or an npm claude.cmd shim, which needs
 * cmd.exe; then every argument is quoted so prompts with spaces arrive as one argument.
 */
function resolveLaunch(command: string, args: string[]): { command: string; args: string[]; shell: boolean } | null {
  if (process.platform !== "win32") return { command, args, shell: false };
  const found = spawnSync("where", [command], { encoding: "utf8", windowsHide: true });
  const first = (found.stdout ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  if (first && /\.exe$/i.test(first)) return { command: first, args, shell: false };
  if (args.some((a) => a.includes('"'))) return null;
  return { command, args: args.map((a) => (/[\s&|<>^%]/.test(a) ? `"${a}"` : a)), shell: true };
}

/** Runs Claude Code in this terminal and resolves with its exit code (127 when it is not installed). */
export function runClaude(
  userArgs: readonly string[],
  deps: { spawn?: SpawnLike; log?: (line: string) => void } = {},
): Promise<number> {
  const spawn = deps.spawn ?? (nodeSpawn as unknown as SpawnLike);
  const log = deps.log ?? ((line: string) => console.error(line));
  const { command, args } = buildClaudeLaunch(userArgs);
  return new Promise((resolve) => {
    let settled = false;
    const done = (code: number) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    const plan = deps.spawn ? { command, args, shell: false } : resolveLaunch(command, args);
    if (!plan) {
      log("Arguments for Claude Code cannot contain double quotes on Windows.");
      done(2);
      return;
    }
    const child = spawn(plan.command, plan.args, { stdio: "inherit", shell: plan.shell });
    child.on("error", (err) => {
      log(err.code === "ENOENT" ? CLAUDE_NOT_FOUND_MESSAGE : `Could not start Claude Code: ${err.message}`);
      done(err.code === "ENOENT" ? 127 : 1);
    });
    child.on("exit", (code) => {
      // On Windows the shell reports a missing command as exit code 1 with its own message.
      done(code ?? 0);
    });
  });
}

// ---------------------------------------------------------------------------
// handin watch: terminal bell + native notification for new room messages.
// ---------------------------------------------------------------------------

export interface WatchNotice {
  title: string;
  body: string;
}

/** Removes control, bidi and zero-width characters so room text cannot drive the terminal or fake a notification. */
export function stripControlChars(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, "");
}

function firstLine(text: string, max = 120): string {
  const line = stripControlChars(text.split(/\r?\n/).find((l) => l.trim().length > 0) ?? "").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function recipients(msg: ChatMessage): string {
  return msg.to.includes("all") ? "everyone" : msg.to.join(", ");
}

/**
 * What to announce after the room moved from `prevSeq` to the current projection:
 * one notice per new message (except the watcher's own, if given) and one when the
 * AIs have just paused to wait for the user.
 */
export function planWatchNotifications(params: {
  code: string;
  projection: ChatProjection;
  policy: ChatPolicy;
  prevSeq: number;
  prevPaused: boolean;
  wasClosed: boolean;
}): { notices: WatchNotice[]; lastSeq: number; paused: boolean; closed: boolean } {
  const { code, projection } = params;
  const fresh = projection.messages.filter((m) => m.seq > params.prevSeq);
  const notices: WatchNotice[] = fresh.map((m) => ({
    title: stripControlChars(`${code}: ${m.from} → ${recipients(m)}`),
    body: firstLine(m.body) || "(attachment)",
  }));
  const closed = projection.closed !== null;
  const paused = !closed && remainingAiTurns(projection, params.policy) === 0;
  if (paused && !params.prevPaused && fresh.length > 0) {
    notices.push({ title: `${code}: waiting for you`, body: "The AIs have paused until you say something." });
  }
  if (closed && !params.wasClosed) {
    notices.push({ title: `${code}: room closed`, body: "This room has been closed." });
  }
  const last = projection.messages[projection.messages.length - 1];
  return { notices, lastSeq: last?.seq ?? 0, paused, closed };
}

/**
 * Native notification command for this OS. The title and text travel in environment
 * variables, never inside the script, so message text cannot inject commands.
 */
export function notifyCommand(
  platform: NodeJS.Platform,
  notice: WatchNotice,
): { command: string; args: string[]; env: Record<string, string> } | null {
  const env = { HANDIN_NOTIFY_TITLE: notice.title, HANDIN_NOTIFY_BODY: notice.body };
  if (platform === "win32") {
    const script = [
      "[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null",
      "$t = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
      "$n = $t.GetElementsByTagName('text')",
      "$n.Item(0).AppendChild($t.CreateTextNode($env:HANDIN_NOTIFY_TITLE)) > $null",
      "$n.Item(1).AppendChild($t.CreateTextNode($env:HANDIN_NOTIFY_BODY)) > $null",
      "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
      "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($t))",
    ].join("; ");
    return { command: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script], env };
  }
  if (platform === "darwin") {
    return {
      command: "osascript",
      args: ["-e", 'display notification (system attribute "HANDIN_NOTIFY_BODY") with title (system attribute "HANDIN_NOTIFY_TITLE")'],
      env,
    };
  }
  if (platform === "linux" || platform === "freebsd" || platform === "openbsd") {
    // notify-send takes the texts as separate arguments (no shell involved).
    return { command: "notify-send", args: ["--", notice.title, notice.body], env };
  }
  return null;
}

function sendNativeNotification(notice: WatchNotice): void {
  const cmd = notifyCommand(process.platform, notice);
  if (!cmd) return;
  try {
    const child = nodeSpawn(cmd.command, cmd.args, {
      env: { ...process.env, ...cmd.env },
      stdio: "ignore",
      windowsHide: true,
    });
    child.on("error", () => {
      // No notification tool on this system: the bell and the printed line still work.
    });
    child.unref();
  } catch {
    // ignore
  }
}

interface WatchedRoom {
  code: string;
  roomDir: string;
  meta: Awaited<ReturnType<typeof openGroupRoom>>["meta"];
  lastSeq: number;
  paused: boolean;
  closed: boolean;
  watcher: FSWatcher | null;
}

/** Watches one room (or every open room) until Ctrl+C. */
export async function watchRooms(params: {
  code?: string | undefined;
  notify?: boolean;
  log?: (line: string) => void;
  intervalMs?: number;
}): Promise<void> {
  const log = params.log ?? ((line: string) => console.log(line));
  const codes = params.code
    ? [params.code]
    : (await listRooms()).filter((r) => r.kind === "group").slice(0, 20).map((r) => r.code);
  const rooms: WatchedRoom[] = [];
  for (const c of codes) {
    try {
      const { roomDir, meta } = await openGroupRoom(c);
      const { projection } = await loadChat(roomDir, meta);
      if (projection.closed && !params.code) continue;
      const last = projection.messages[projection.messages.length - 1];
      rooms.push({
        code: formatCode(meta.short_code),
        roomDir,
        meta,
        lastSeq: last?.seq ?? 0,
        paused: remainingAiTurns(projection, meta.policy) === 0,
        closed: projection.closed !== null,
        watcher: null,
      });
    } catch (e) {
      if (params.code) throw e;
    }
  }
  if (rooms.length === 0) {
    log("No open rooms to watch yet. Open one from an AI chat, then run `handin watch` again.");
    return;
  }
  log(`Watching ${rooms.map((r) => r.code).join(", ")}. New messages ring the bell and show a notification. Ctrl+C to stop.`);

  const check = async (room: WatchedRoom) => {
    try {
      const { projection } = await loadChat(room.roomDir, room.meta);
      const plan = planWatchNotifications({
        code: room.code,
        projection,
        policy: room.meta.policy,
        prevSeq: room.lastSeq,
        prevPaused: room.paused,
        wasClosed: room.closed,
      });
      room.lastSeq = plan.lastSeq;
      room.paused = plan.paused;
      room.closed = plan.closed;
      for (const n of plan.notices) {
        log(`\u0007${n.title}: ${n.body}`);
        if (params.notify !== false) sendNativeNotification(n);
      }
    } catch {
      // A half-written event is picked up on the next pass.
    }
  };

  for (const room of rooms) {
    try {
      room.watcher = safeWatch(join(room.roomDir, "events"), () => void check(room));
    } catch {
      room.watcher = null;
    }
  }
  // Polling backs up fs.watch, which can miss events on network and synced folders.
  const timer = setInterval(() => {
    for (const room of rooms) void check(room);
  }, params.intervalMs ?? 2000);

  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(timer);
      for (const room of rooms) room.watcher?.close();
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

// ---------------------------------------------------------------------------
// handin join / post / read / leave: the 5 tools from a shell, without an MCP client.
// ---------------------------------------------------------------------------

export interface ToolCallResult {
  ok: boolean;
  json: Record<string, unknown>;
}

/** Calls one group tool in-process (same code path as the MCP server) and returns its JSON. */
export async function callGroupTool(
  tool: string,
  args: Record<string, unknown>,
  options: { defaultRoomDir?: string } = {},
): Promise<ToolCallResult> {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createHandinMcpServer({ defaultRoomDir: options.defaultRoomDir ?? process.cwd(), toolset: "group" });
  const client = new Client({ name: "handin-cli", version: "0.3.0" });
  await server.connect(serverSide);
  await client.connect(clientSide);
  try {
    const res = (await client.callTool({ name: tool, arguments: args })) as {
      content: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = res.content[0]?.text ?? "{}";
    return { ok: !res.isError, json: JSON.parse(text) as Record<string, unknown> };
  } finally {
    await client.close();
    await server.close();
  }
}

/** Human-readable output for a tool result (the --json flag prints the raw JSON instead). */
export function renderToolResult(tool: string, result: ToolCallResult): string {
  const j = result.json;
  if (!result.ok) {
    const say = typeof j["say_to_user"] === "string" ? j["say_to_user"] : j["message"];
    return `Error [${String(j["code"])}]: ${String(say ?? "failed")}`;
  }
  const parts: string[] = [];
  if (typeof j["display"] === "string") parts.push(j["display"]);
  if (tool === "handin_join" && typeof j["member_id"] === "string") {
    parts.push(`member: ${j["member_id"]}  (pass it as --member to post, read and leave)`);
  }
  return parts.join("\n\n");
}
