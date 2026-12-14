#!/usr/bin/env node
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderStateMarkdown } from "../core/state-md.js";
import { runMcpStdioServer } from "../mcp/server.js";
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
import { upsertAgentsMdSnippet } from "./onboarding.js";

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
  console.log(`handin — zero-browser, chat-native baton relay for AI coding agents

Usage:
  npx handin                 One-time setup: auto-wire installed AI apps (Claude, Antigravity, Cursor, Codex)
  handin init [--wire <all|none|id,id>] [--agents-md] [--dir <path>] [--dry-run]
  handin sessions [--dir <path>] [--json]
  handin status [<#CODE|path>] [--json]
  handin stop [<#CODE|path>] [--reason <text>]
  handin approve <task_id> [--dir <#CODE|path>] [--note <text>]
  handin mcp [--dir <path>]
`);
}

async function wireDetectedClients(
  wireArg: string,
  dryRun: boolean,
): Promise<void> {
  const detected = await detectClients();
  console.log("Detected AI clients:");
  for (const c of detected) {
    const status = c.installed
      ? c.alreadyWired
        ? "installed (wired)"
        : "installed"
      : "not found";
    console.log(`  - ${c.id.padEnd(14)} ${status} (${c.configPath})`);
  }

  if (wireArg === "none") {
    console.log("Tip: run 'npx handin' or 'handin init --wire all' to register the 5-tool MCP server.");
    return;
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

  for (const c of detected) {
    if (!wantedIds.has(c.id)) continue;
    const res = await wireClientConfig(c, wireSpec, { dryRun });
    const suffix = dryRun
      ? " (dry-run)"
      : res.backupPath
        ? ` (backup saved)`
        : "";
    console.log(`Wired ${c.label} -> ${res.configPath}${suffix}`);
  }
}

async function cmdZeroSetup(parsed: ParsedArgs): Promise<void> {
  const dryRun = boolFlag(parsed, "dry-run");
  await wireDetectedClients("all", dryRun);
  if (boolFlag(parsed, "agents-md") && !dryRun) {
    const dir = resolve(strFlag(parsed, "dir") ?? process.cwd());
    const res = await upsertAgentsMdSnippet(dir, basename(dir));
    console.log(`Updated ${res.path} with handin pair protocol.`);
  }
  console.log("\nReady! No browser or background server needed.");
  console.log('In your main AI chat, just say: "Work on this with Anti/Claude; roles are ..., done when ..."');
  console.log("Then paste the 4-char #CODE into your partner AI chat.");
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

async function cmdSessions(parsed: ParsedArgs): Promise<void> {
  const dir = resolve(strFlag(parsed, "dir") ?? process.cwd());
  const listed = await listSavedSessions(dir);
  if (boolFlag(parsed, "json")) {
    console.log(JSON.stringify(listed, null, 2));
    return;
  }
  const all = [...listed.workspace_sessions, ...listed.other_recent_sessions];
  if (all.length === 0) {
    console.log("No saved handin sessions yet.");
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
  const roomDir = roomDirFromRoot(await resolveSessionRoomDir(query, process.cwd()));
  const reason = strFlag(parsed, "reason") ?? "Stopped by user";
  const nowMs = Date.now();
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
      case "sessions":
        await cmdSessions(parsed);
        break;
      case "status":
        await cmdStatus(parsed);
        break;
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
