#!/usr/bin/env node
import { basename, resolve } from "node:path";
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
  wireClientConfig,
  type SupportedClientId,
} from "./clients.js";
import { firstRunGuide, upsertAgentsMdSnippet } from "./onboarding.js";

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(tok);
    }
  }
  return { positional, flags };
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
  npx handin [--verbose]     One-time setup: auto-wire installed AI apps (Claude, Antigravity, Cursor, Codex)
  handin init [--wire <all|none|id,id>] [--agents-md] [--dir <path>] [--dry-run]
  handin rooms [--dir <path>] [--json]
  handin status [<#CODE|path>] [--json]
  handin close [<#CODE|path>] [--reason <text>]
  handin mcp [--dir <path>]
`);
}

async function wireDetectedClients(
  wireArg: string,
  dryRun: boolean,
  quiet = false,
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

  const cliEntry = fileURLToPath(import.meta.url);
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
    wired.push(c.label);
  }
  return wired;
}

async function cmdZeroSetup(parsed: ParsedArgs): Promise<void> {
  const dryRun = boolFlag(parsed, "dry-run");
  const verbose = boolFlag(parsed, "verbose");
  const wired = await wireDetectedClients("all", dryRun, !verbose);
  if (boolFlag(parsed, "agents-md") && !dryRun) {
    const dir = resolve(strFlag(parsed, "dir") ?? process.cwd());
    const res = await upsertAgentsMdSnippet(dir, basename(dir));
    if (verbose) console.log(`Updated ${res.path} with handin pair protocol.`);
  }
  if (verbose) console.log("");
  const guide = firstRunGuide(wired);
  if (dryRun && wired.length > 0) guide[0] = guide[0]!.replace("1. Connected:", "1. (dry run, nothing changed) Would connect:");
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
  await wireDetectedClients(wireArg, dryRun);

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
  const parsed = parseArgs(process.argv.slice(2));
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
      case "approve":
        await cmdApprove(parsed);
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
