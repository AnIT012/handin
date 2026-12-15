#!/usr/bin/env node
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderStateMarkdown } from "../core/state-md.js";
import { runMcpStdioServer } from "../mcp/server.js";
import {
  appendChatEvent,
  formatCode,
  listRooms,
  openGroupRoom,
  readGroupStateMarkdown,
} from "../store/chat-store.js";
import {
  appendEvent,
  initRoom,
  loadRoom,
  makeId,
  roomDirFromRoot,
  SecretGuardError,
  sweepExpiredLeases,
} from "../store/folder-store.js";
import {
  listSavedSessions,
  resolveSessionRoomDir,
} from "../store/room-registry.js";
import {
  detectClients,
  hookCommand,
  wireClientConfig,
  wireStopHook,
  removeHooks,
  unwireClientConfig,
  type RemoveResult,
  type HookClientId,
  type SupportedClientId,
} from "./clients.js";
import { defaultMaxWaitMs, HOOK_CLIENTS, readAllStdin, runHookWait, type HookClient } from "./hook-wait.js";
import { runHookPrompt } from "./hook-prompt.js";
import { delegateAppOf, readDelegate, runDelegate, runnerFor, startDelegate, type HelperEffort } from "./delegate.js";
import { processAlive, readHq, runHq, setupHq } from "./hq.js";
import { callGroupTool, renderToolResult, runClaude, watchRooms } from "./group-cli.js";
import { openInBrowser, startViewServer } from "./view-server.js";
import { networkInterfaces } from "node:os";
import { firstRunGuide, prefersJapanese, upsertAgentsMdSnippet } from "./onboarding.js";
import { handinHome, stableCliEntry } from "./stable-install.js";
import { access, rm } from "node:fs/promises";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
  /** Every value of a flag that was given more than once (e.g. --attach a --attach b). */
  multi: Record<string, string[]>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const multi: Record<string, string[]> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        (multi[key] ??= []).push(next);
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags, multi };
}

function strFlag(parsed: ParsedArgs, key: string): string | undefined {
  const v = parsed.flags[key];
  return typeof v === "string" ? v : undefined;
}

function boolFlag(parsed: ParsedArgs, key: string): boolean {
  return parsed.flags[key] === true;
}

function printHelp(): void {
  console.log(`handin — zero-browser, local-first group chat MCP & CLI for AI chats

Usage:
  npx handin --remove [--dry-run]        Take handin out of every app again (MCP entries and hooks; files are copied first)
  npx handin [--verbose] [--auto-wait]   One-time setup: auto-wire installed AI apps (Claude, Antigravity, Cursor, Codex); --auto-wait also adds the Stop hook (wait for the room after each turn)
  handin init [--wire <all|none|id,id>] [--agents-md] [--dir <path>] [--auto-wait] [--dry-run]
  handin rooms [--dir <path>] [--json]
  handin status [<#CODE|path>] [--json]
  handin close [<#CODE|path>] [--reason <text>]
  handin mcp [--dir <path>]

  handin claude [claude args...]   Start Claude Code with room messages pushed into the chat
  handin watch [<#CODE>] [--no-notify]   Bell + desktop notification for new room messages
  handin view [--port 4321] [--lan] [--no-open]   Watch-only live monitor of your rooms in the browser

  For scripts, CI and harnesses (same behaviour as the MCP tools; add --json for raw output):
  handin join [--code <#CODE>] --name <name> [--project <name>] [--chat-title <text>] [--topic <text>] [--workspace <dir>] [--json]
  handin post --member <id> --body <text> [--to <name>]... [--author ai|human] [--attach <path>]... [--done] [--wait <ms>] [--json]
  handin read --member <id> [--wait <ms>] [--json]
  handin leave --member <id> [--close] [--reason <text>] [--json]

  Let the Antigravity CLI answer in a room while you are away (reads files, does not edit by default):
  handin delegate --code <#CODE> --task "<what to do>" [--app antigravity|codex|claude] [--name <name>] [--dir <path>] [--model <name>] [--effort low|medium|high|xhigh] [--mode plan|accept-edits (Antigravity only; Codex and Claude are always read-only)]
  An HQ room you reach from your phone through Duet (Dropbox), with a commander that knows every room here:
  handin hq --dir <folder Duet can reach> [--topic "<what it is for>"] [--cwd <project folder>]
`);
}

function listFlag(parsed: ParsedArgs, key: string): string[] | undefined {
  const values = parsed.multi[key];
  if (!values || values.length === 0) return undefined;
  return values.flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
}

function intFlag(parsed: ParsedArgs, key: string): number | undefined {
  const v = strFlag(parsed, key);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${key} must be a whole number of milliseconds.`);
  return n;
}

function requireFlag(parsed: ParsedArgs, key: string): string {
  const v = strFlag(parsed, key);
  if (!v) throw new Error(`--${key} is required. Run 'handin help' for usage.`);
  return v;
}

async function cmdView(parsed: ParsedArgs): Promise<void> {
  const lan = boolFlag(parsed, "lan");
  const port = strFlag(parsed, "port") ? Number(strFlag(parsed, "port")) : 4321;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be a number between 0 and 65535.");
  const view = await startViewServer({ port, lan, cliPath: fileURLToPath(import.meta.url) });
  const local = view.url.replace("<this-computer's-address>", "127.0.0.1");
  console.log(`handin view is running: ${local}`);
  if (lan) {
    const addrs = Object.values(networkInterfaces())
      .flat()
      .filter((a): a is NonNullable<typeof a> => Boolean(a) && a!.family === "IPv4" && !a!.internal)
      .map((a) => a.address);
    for (const a of addrs) console.log(`On your network: ${view.url.replace("<this-computer's-address>", a)}`);
    console.log("Anyone with this link can watch your rooms and close them. Share it only on a network you trust.");
  }
  console.log("Watch only: the AIs keep talking in their own chats. Ctrl+C to stop.");
  if (!boolFlag(parsed, "no-open")) openInBrowser(local);
  await new Promise<void>((resolve) => {
    const stop = () => void view.close().then(resolve);
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}

async function cmdTool(tool: string, args: Record<string, unknown>, parsed: ParsedArgs): Promise<void> {
  const res = await callGroupTool(tool, args, { defaultRoomDir: process.cwd() });
  if (boolFlag(parsed, "json")) console.log(JSON.stringify(res.json, null, 2));
  else console.log(renderToolResult(tool, res));
  if (!res.ok) process.exitCode = 1;
}

async function cmdJoin(parsed: ParsedArgs): Promise<void> {
  const args: Record<string, unknown> = { name: requireFlag(parsed, "name") };
  const code = strFlag(parsed, "code") ?? parsed.positional[1];
  if (code) args["code"] = code;
  const topic = strFlag(parsed, "topic");
  if (topic) args["topic"] = topic;
  const ws = strFlag(parsed, "workspace");
  if (ws) args["workspace_dir"] = resolve(ws);
  const client = strFlag(parsed, "client");
  if (client) args["client"] = client;
  const member = strFlag(parsed, "member");
  if (member) args["member_id"] = member;
  const project = strFlag(parsed, "project");
  if (project) args["project"] = project;
  const title = strFlag(parsed, "chat-title");
  if (title) args["chat_title"] = title;
  await cmdTool("handin_join", args, parsed);
}

async function cmdPost(parsed: ParsedArgs): Promise<void> {
  const args: Record<string, unknown> = {
    member_id: requireFlag(parsed, "member"),
    body: requireFlag(parsed, "body"),
  };
  const to = listFlag(parsed, "to");
  if (to) args["to"] = to;
  const author = strFlag(parsed, "author");
  if (author) args["author"] = author;
  const attach = listFlag(parsed, "attach");
  if (attach) args["attachments"] = attach.map((p) => resolve(p));
  if (boolFlag(parsed, "done")) args["done"] = true;
  const wait = intFlag(parsed, "wait");
  if (wait !== undefined) args["wait_reply_ms"] = wait;
  await cmdTool("handin_post", args, parsed);
}

async function cmdRead(parsed: ParsedArgs): Promise<void> {
  const args: Record<string, unknown> = { member_id: requireFlag(parsed, "member") };
  const wait = intFlag(parsed, "wait");
  if (wait !== undefined) args["wait_ms"] = wait;
  await cmdTool("handin_read", args, parsed);
}

async function cmdLeave(parsed: ParsedArgs): Promise<void> {
  const args: Record<string, unknown> = { member_id: requireFlag(parsed, "member") };
  if (boolFlag(parsed, "close")) args["close_room"] = true;
  const reason = strFlag(parsed, "reason");
  if (reason) args["reason"] = reason;
  await cmdTool("handin_leave", args, parsed);
}

async function wireDetectedClients(
  wireArg: string,
  dryRun: boolean,
  quiet = false,
  autoWait = false,
): Promise<string[]> {
  const detected = await detectClients();
  const log = (line: string) => {
    if (!quiet) console.log(line);
  };
  log("Detected AI clients:");
  for (const c of detected) {
    const status = c.installed
      ? c.alreadyWired
        ? "installed (wired)"
        : "installed"
      : "not found";
    log(`  - ${c.id.padEnd(14)} ${status} (${c.configPath})`);
  }

  if (wireArg === "none") {
    log("Tip: run 'npx handin' or 'handin init --wire all' to register the 5-tool MCP server.");
    return [];
  }

  // Never write npx's temporary cache into settings: copy out of it first (see stable-install.ts).
  const stable = await stableCliEntry(fileURLToPath(import.meta.url), { dryRun });
  if (stable.note) (stable.copiedTo ? log : console.log)(stable.note);
  const cliEntry = stable.entry;
  const wireSpec = {
    command: process.execPath,
    args: [cliEntry, "mcp"],
  };
  const wantedIds: Set<SupportedClientId> =
    wireArg === "all"
      ? new Set(detected.filter((c) => c.installed).map((c) => c.id))
      : new Set(
          wireArg
            .split(",")
            .map((s) => s.trim() as SupportedClientId)
            .filter(Boolean),
        );

  const wired: string[] = [];
  for (const c of detected) {
    if (!wantedIds.has(c.id)) continue;
    const res = await wireClientConfig(c, wireSpec, { dryRun });
    const suffix = dryRun
      ? " (dry-run)"
      : res.backupPath
        ? ` (backup saved)`
        : "";
    log(`Wired ${c.label} -> ${res.configPath}${suffix}`);
    for (const p of res.alsoWritten) log(`  + also ${p}`);
    wired.push(c.label);
    // Every app gets the hook before each message (the room's unread messages come with it). The Stop
    // hook (wait for the room after each turn) only with --auto-wait: one path for every app by default,
    // with fewer ways to fail; a Stop hook added earlier is kept as it is.
    if ((HOOK_CLIENTS as readonly string[]).includes(c.id) && process.env["HANDIN_NO_HOOK"] !== "1") {
      const id = c.id as HookClientId;
      try {
        const hook = await wireStopHook(id, hookCommand(process.execPath, cliEntry, id), { dryRun, stop: autoWait });
        log(autoWait ? `  + room messages arrive with your next message, and it waits for the room after each turn (${hook.configPath})` : `  + room messages arrive with your next message (${hook.configPath})`);
      } catch (e) {
        log(`  (could not add the wait hook: ${e instanceof Error ? e.message : String(e)})`);
      }
    }
  }
  return wired;
}

async function cmdHookWait(parsed: ParsedArgs): Promise<void> {
  const client = strFlag(parsed, "client") as HookClient | undefined;
  if (!client || !HOOK_CLIENTS.includes(client)) {
    // Unknown app: print nothing and let the chat stop as usual.
    return;
  }
  const maxWaitS = intFlag(parsed, "max-wait");
  const out = await runHookWait({
    client,
    stdinText: await readAllStdin(),
    maxWaitMs: maxWaitS !== undefined ? maxWaitS * 1000 : defaultMaxWaitMs(client),
  });
  if (out) process.stdout.write(out + "\n");
}

/** `handin hook-prompt`: runs before each message the user sends; prints the rooms' unread messages for the chat. */
async function cmdHookPrompt(parsed: ParsedArgs): Promise<void> {
  const client = strFlag(parsed, "client") as HookClient | undefined;
  if (!client || !HOOK_CLIENTS.includes(client)) return;
  const out = await runHookPrompt({ client, stdinText: await readAllStdin() });
  if (out) process.stdout.write(out + "\n");
}

/** `handin delegate`: seat a background partner (the Antigravity CLI) in a room; it answers there while you are away. */
async function cmdDelegate(parsed: ParsedArgs): Promise<void> {
  const code = strFlag(parsed, "code");
  const task = strFlag(parsed, "task");
  if (!code || !task) {
    console.error('Usage: handin delegate --code <#CODE> --task "<what to do>" [--app antigravity|codex|claude] [--name <name>] [--dir <path>] [--model <name>] [--effort low|medium|high|xhigh] [--mode plan|accept-edits (Antigravity only; Codex and Claude are always read-only)]');
    process.exitCode = 1;
    return;
  }
  const res = await startDelegate({
    code,
    task,
    name: strFlag(parsed, "name"),
    cwd: resolve(strFlag(parsed, "dir") ?? process.cwd()),
    mode: strFlag(parsed, "mode"),
    app: delegateAppOf(strFlag(parsed, "app")),
    model: strFlag(parsed, "model"),
    effort: strFlag(parsed, "effort") as HelperEffort | undefined,
    cliEntry: fileURLToPath(import.meta.url),
  });
  console.log(`${res.name} joined ${res.code} and answers there in the background. Log: ${res.logPath}`);
}

/** `handin delegate-run`: the background partner's watcher (started by `handin delegate`). */
async function cmdDelegateRun(parsed: ParsedArgs): Promise<void> {
  const member = strFlag(parsed, "member");
  if (!member) return;
  const { roomDir } = await openGroupRoom(member);
  const rec = await readDelegate(roomDir, member);
  const why = await runDelegate({ memberId: member, runAgy: await runnerFor(rec?.app, strFlag(parsed, "agy") ?? "agy") });
  console.log(`${new Date().toISOString()} stopped: ${why}`);
}

async function cmdHq(parsed: ParsedArgs): Promise<void> {
  const dir = strFlag(parsed, "dir");
  if (!dir) {
    console.error('Usage: handin hq --dir <folder Duet can reach, e.g. in Dropbox> [--app antigravity|codex|claude] [--topic "<what it is for>"] [--cwd <project folder>]');
    process.exitCode = 1;
    return;
  }
  const rec = await setupHq({
    dir: resolve(dir),
    cwd: resolve(strFlag(parsed, "cwd") ?? process.cwd()),
    topic: strFlag(parsed, "topic"),
    app: delegateAppOf(strFlag(parsed, "app")),
  });
  if (rec.resumed && processAlive(rec.pid)) {
    console.log(`HQ room ${rec.code} is already running for ${rec.dir}.`);
    return;
  }
  const { spawn } = await import("node:child_process");
  const { open } = await import("node:fs/promises");
  const fh = await open(join(rec.roomDir, "hq.log"), "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "hq-run", "--code", rec.code], {
    detached: true,
    windowsHide: true,
    stdio: ["ignore", fh.fd, fh.fd],
  });
  child.unref();
  await fh.close();
  console.log(`HQ room ${rec.code} is ${rec.resumed ? "running again" : "ready"}. Duet reads ${join(rec.dir, "DUET.md")} and writes into ${join(rec.dir, "inbox")}.`);
}

async function cmdHqRun(parsed: ParsedArgs): Promise<void> {
  const code = strFlag(parsed, "code");
  if (!code) return;
  // The commander's own app answers (Antigravity, or Codex with `handin hq --app codex`).
  const { roomDir } = await openGroupRoom(code);
  const hq = await readHq(roomDir);
  const commander = hq ? await readDelegate(roomDir, hq.commander_member_id) : null;
  const why = await runHq({ code, runAgy: await runnerFor(commander?.app, strFlag(parsed, "agy") ?? "agy") });
  console.log(`${new Date().toISOString()} stopped: ${why}`);
}

/** `npx handin --remove`: takes out only what setup added (MCP entries and hooks), copying each file first. */
async function cmdRemove(parsed: ParsedArgs): Promise<void> {
  const dryRun = boolFlag(parsed, "dry-run");
  const changed: string[] = [];
  const backups: string[] = [];
  const note = (r: RemoveResult) => {
    if (!r.changed) return;
    changed.push(r.configPath);
    if (r.backupPath) backups.push(r.backupPath);
  };
  for (const c of await detectClients()) for (const r of await unwireClientConfig(c, { dryRun })) note(r);
  for (const id of HOOK_CLIENTS) note(await removeHooks(id as HookClientId, { dryRun }));
  // The copy setup made when it ran from npx's cache (stable-install.ts): only a program, never rooms.
  const appCopy = join(handinHome(), "app");
  const hasCopy = await access(appCopy).then(() => true, () => false);
  let copyLine: string | null = null;
  if (hasCopy) {
    if (dryRun) copyLine = `Would delete handin's own program copy in ${appCopy}.`;
    else
      copyLine = await rm(appCopy, { recursive: true, force: true }).then(
        () => `Deleted handin's own program copy in ${appCopy}.`,
        (e: unknown) => `Could not delete handin's program copy in ${appCopy} (${e instanceof Error ? e.message : String(e)}); close the apps and delete that folder yourself.`,
      );
  }
  if (changed.length === 0) {
    if (copyLine) console.log(copyLine);
    console.log("handin is not set up in any app on this PC; nothing was changed.");
    return;
  }
  console.log(dryRun ? "(dry run, nothing changed) Would take handin out of:" : "Took handin out of:");
  for (const p of changed) console.log(`  - ${p}`);
  if (backups.length) console.log(`Each file was copied first (…handin-bak-<time>), so it can be put back.`);
  if (copyLine) console.log(copyLine);
  console.log("Restart those apps once. Your rooms are kept in ~/.handin-global; delete that folder yourself if you no longer want them.");
}

async function cmdZeroSetup(parsed: ParsedArgs): Promise<void> {
  if (boolFlag(parsed, "remove")) return cmdRemove(parsed);
  const dryRun = boolFlag(parsed, "dry-run");
  const verbose = boolFlag(parsed, "verbose");
  const wired = await wireDetectedClients("all", dryRun, !verbose, boolFlag(parsed, "auto-wait"));
  if (boolFlag(parsed, "agents-md") && !dryRun) {
    const dir = resolve(strFlag(parsed, "dir") ?? process.cwd());
    const res = await upsertAgentsMdSnippet(dir, basename(dir));
    if (verbose) console.log(`Updated ${res.path} with handin pair protocol.`);
  }
  if (verbose) console.log("");
  const { otherHelpers } = await import("./delegate.js");
  const guide = firstRunGuide(wired, prefersJapanese(), wired.length ? await otherHelpers() : []);
  if (dryRun && wired.length > 0) {
    guide[0] = guide[0]!.replace("1. Connected:", "1. (dry run, nothing changed) Would connect:").replace("1. つなぎました：", "1. （試しに実行、何も変えていません）つなぐ予定：");
  }
  for (const line of guide) console.log(line);
}

async function cmdInit(parsed: ParsedArgs): Promise<void> {
  const dir = resolve(strFlag(parsed, "dir") ?? process.cwd());
  const name = strFlag(parsed, "name") ?? basename(dir);
  const wireArg = strFlag(parsed, "wire") ?? "all";
  const dryRun = boolFlag(parsed, "dry-run");

  if (!dryRun) {
    const { roomDir, meta } = await initRoom(dir, { name });
    console.log(`Initialized handin session #${meta.short_code ?? "ROOM"} ('${meta.name}') at ${roomDir}`);
  }
  await wireDetectedClients(wireArg, dryRun, false, boolFlag(parsed, "auto-wait"));

  if (boolFlag(parsed, "agents-md") && !dryRun) {
    const res = await upsertAgentsMdSnippet(dir, name);
    console.log(
      res.created
        ? `Created ${res.path} with handin pair protocol.`
        : res.updated
          ? `Updated ${res.path} with handin pair protocol.`
          : `${res.path} already has handin pair protocol.`,
    );
  }
}

async function cmdRooms(parsed: ParsedArgs): Promise<void> {
  const dir = resolve(strFlag(parsed, "dir") ?? process.cwd());
  const groupRooms = await listRooms();
  if (boolFlag(parsed, "json")) {
    const legacy = await listSavedSessions(dir);
    console.log(JSON.stringify({ group_rooms: groupRooms, legacy_sessions: legacy }, null, 2));
    return;
  }
  if (groupRooms.length > 0) {
    for (const r of groupRooms) {
      const members = r.members.length > 0 ? ` [${r.members.join(", ")}]` : "";
      const topic = r.topic ? ` — ${r.topic}` : "";
      console.log(`${r.code}  ${r.name}${members}${topic}`);
    }
    return;
  }
  const listed = await listSavedSessions(dir);
  const all = [...listed.workspace_sessions, ...listed.other_recent_sessions];
  if (all.length === 0) {
    console.log("No saved handin rooms yet.");
    return;
  }
  for (const s of all) {
    const partners = s.partners?.length ? ` [${s.partners.join(" <-> ")}]` : "";
    const topic = s.last_topic ? ` — ${s.last_topic}` : "";
    console.log(`#${s.code}  ${s.name}${partners}${topic}`);
  }
}

async function cmdStatus(parsed: ParsedArgs): Promise<void> {
  const query = parsed.positional[1] ?? strFlag(parsed, "dir");
  if (query) {
    try {
      const opened = await openGroupRoom(query);
      if (boolFlag(parsed, "json")) {
        console.log(JSON.stringify(opened.meta, null, 2));
      } else {
        console.log(await readGroupStateMarkdown(opened.roomDir));
      }
      return;
    } catch {
      // Fall through to legacy v0.2 room format
    }
  }
  const roomDir = roomDirFromRoot(await resolveSessionRoomDir(query, process.cwd()));
  const nowMs = Date.now();
  const { projection } = await sweepExpiredLeases(roomDir, nowMs);
  if (boolFlag(parsed, "json")) {
    console.log(JSON.stringify(projection, null, 2));
  } else {
    console.log(renderStateMarkdown(projection));
  }
}

async function cmdStop(parsed: ParsedArgs): Promise<void> {
  const query = parsed.positional[1] ?? strFlag(parsed, "dir");
  const reason = strFlag(parsed, "reason") ?? "Closed by user";
  const nowMs = Date.now();
  if (query) {
    try {
      const opened = await openGroupRoom(query);
      await appendChatEvent(
        opened.roomDir,
        opened.meta,
        {
          event_id: makeId("evt", nowMs),
          kind: "room_closed",
          at: nowMs,
          member_id: null,
          reason,
        },
      );
      console.log(`Closed group room ${formatCode(opened.meta.short_code)}.`);
      return;
    } catch {
      // Fall through to legacy v0.2 room format
    }
  }
  const roomDir = roomDirFromRoot(await resolveSessionRoomDir(query, process.cwd()));
  const { projection } = await loadRoom(roomDir, nowMs);
  let stopped = 0;

  for (const id of projection.task_order) {
    const tk = projection.tasks[id];
    if (!tk) continue;
    if (tk.state === "queued") {
      await appendEvent(
        roomDir,
        {
          event_id: makeId("evt", nowMs),
          kind: "task_cancelled",
          actor: "human",
          at: nowMs,
          task_id: tk.id,
          reason,
        },
        nowMs,
      );
      stopped += 1;
    } else if (tk.state === "in_progress") {
      await appendEvent(
        roomDir,
        {
          event_id: makeId("evt", nowMs),
          kind: "task_paused",
          actor: "human",
          at: nowMs,
          task_id: tk.id,
          reason: "human_stopped",
          decision_prompt: reason,
          target_state: "awaiting_human",
        },
        nowMs,
      );
      stopped += 1;
    }
  }
  console.log(`Stopped ${stopped} active/queued baton(s).`);
}

async function cmdApprove(parsed: ParsedArgs): Promise<void> {
  const taskId = parsed.positional[1];
  if (!taskId) {
    console.error("Error: task_id is required.");
    process.exitCode = 1;
    return;
  }
  const roomDir = roomDirFromRoot(await resolveSessionRoomDir(strFlag(parsed, "dir"), process.cwd()));
  const note = strFlag(parsed, "note") ?? null;
  const nowMs = Date.now();
  await appendEvent(
    roomDir,
    {
      event_id: makeId("evt", nowMs),
      kind: "task_approved",
      actor: "human",
      at: nowMs,
      task_id: taskId,
      note,
    },
    nowMs,
  );
  console.log(`Approved ${taskId} -> done`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  // Everything after `handin claude` goes to Claude Code untouched (its own --flags included).
  if (argv[0] === "claude") {
    process.exitCode = await runClaude(argv.slice(1));
    return;
  }
  const parsed = parseArgs(argv);
  const cmd = parsed.positional[0];

  if (cmd === "help" || boolFlag(parsed, "help")) {
    printHelp();
    return;
  }

  try {
    if (!cmd) {
      await cmdZeroSetup(parsed);
      return;
    }
    switch (cmd) {
      case "init":
        await cmdInit(parsed);
        break;
      case "rooms":
      case "sessions":
        await cmdRooms(parsed);
        break;
      case "status":
        await cmdStatus(parsed);
        break;
      case "close":
      case "stop":
        await cmdStop(parsed);
        break;
      case "view":
        await cmdView(parsed);
        break;
      case "watch":
        await watchRooms({ code: parsed.positional[1], notify: !boolFlag(parsed, "no-notify") });
        break;
      case "join":
        await cmdJoin(parsed);
        break;
      case "post":
        await cmdPost(parsed);
        break;
      case "read":
        await cmdRead(parsed);
        break;
      case "leave":
        await cmdLeave(parsed);
        break;
      case "approve":
        await cmdApprove(parsed);
        break;
      case "hook-wait":
        await cmdHookWait(parsed);
        break;
      case "hook-prompt":
        await cmdHookPrompt(parsed);
        break;
      case "delegate":
        await cmdDelegate(parsed);
        break;
      case "delegate-run":
        await cmdDelegateRun(parsed);
        break;
      case "hq":
        await cmdHq(parsed);
        break;
      case "hq-run":
        await cmdHqRun(parsed);
        break;
      case "mcp": {
        const rawDir = strFlag(parsed, "dir");
        const resolvedDir = rawDir ? resolve(rawDir) : undefined;
        await runMcpStdioServer(resolvedDir ? { defaultRoomDir: resolvedDir } : {});
        break;
      }
      default:
        console.error(`Unknown command: ${cmd}`);
        printHelp();
        process.exitCode = 1;
    }
  } catch (e) {
    if (e instanceof SecretGuardError) {
      console.error(`Error [${e.code}]: ${e.message}`);
    } else {
      console.error(e instanceof Error ? e.message : String(e));
    }
    process.exitCode = 1;
  }
}

void main();
