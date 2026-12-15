import { access, copyFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export type SupportedClientId =
  | "claude-code"
  | "claude-desktop"
  | "antigravity"
  | "cursor"
  | "codex";

export interface DetectedClient {
  id: SupportedClientId;
  label: string;
  format: "json" | "toml";
  configPath: string;
  /** Older config files of the same app that it may still read; written too when present. */
  alsoConfigPaths: string[];
  installed: boolean;
  alreadyWired: boolean;
}

export interface WireSpec {
  command: string;
  args: string[];
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

async function claudeDesktopConfigPath(home: string): Promise<string> {
  if (process.platform === "win32") {
    const appData = process.env["APPDATA"] || join(home, "AppData", "Roaming");
    const classic = join(appData, "Claude", "claude_desktop_config.json");
    if (await exists(classic)) return classic;
    const localAppData = process.env["LOCALAPPDATA"] || join(home, "AppData", "Local");
    const packagesDir = join(localAppData, "Packages");
    try {
      const entries = await readdir(packagesDir);
      const claudePkg = entries.find((e) => e.startsWith("Claude_"));
      if (claudePkg) {
        const storePath = join(
          packagesDir,
          claudePkg,
          "LocalCache",
          "Roaming",
          "Claude",
          "claude_desktop_config.json",
        );
        if (await exists(storePath)) return storePath;
      }
    } catch {
      // Fallback to classic APPDATA path
    }
    return classic;
  }
  if (process.platform === "darwin") {
    return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  return join(home, ".config", "Claude", "claude_desktop_config.json");
}

/**
 * Antigravity 2.0 reads its global MCP servers from ~/.gemini/config/mcp_config.json (next to
 * hooks.json); older versions read ~/.gemini/antigravity/mcp_config.json.
 */
async function antigravityConfigPaths(home: string): Promise<{ configPath: string; alsoConfigPaths: string[] }> {
  const current = join(home, ".gemini", "config", "mcp_config.json");
  const legacy = join(home, ".gemini", "antigravity", "mcp_config.json");
  if (await exists(join(home, ".gemini", "config"))) {
    return { configPath: current, alsoConfigPaths: (await exists(legacy)) ? [legacy] : [] };
  }
  return { configPath: legacy, alsoConfigPaths: [] };
}

async function getClientSpecs(home: string): Promise<Array<{
  id: SupportedClientId;
  label: string;
  format: "json" | "toml";
  configPath: string;
  alsoConfigPaths?: string[];
}>> {
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      format: "json",
      configPath: join(home, ".claude.json"),
    },
    {
      id: "claude-desktop",
      label: "Claude Desktop",
      format: "json",
      configPath: await claudeDesktopConfigPath(home),
    },
    {
      id: "antigravity",
      label: "Antigravity",
      format: "json",
      ...(await antigravityConfigPaths(home)),
    },
    {
      id: "cursor",
      label: "Cursor",
      format: "json",
      configPath: join(home, ".cursor", "mcp.json"),
    },
    {
      id: "codex",
      label: "Codex",
      format: "toml",
      configPath: join(home, ".codex", "config.toml"),
    },
  ];
}

export async function detectClients(home: string = homedir()): Promise<DetectedClient[]> {
  const results: DetectedClient[] = [];
  for (const spec of await getClientSpecs(home)) {
    // An app that has never had an MCP server added often has its folder but no settings file yet
    // (seen: Cursor with ~/.cursor and no mcp.json). Its folder is enough; setup creates the file.
    // Claude Code always writes ~/.claude.json, and its "folder" would be the home folder itself.
    const installed = (await exists(spec.configPath)) || (spec.id !== "claude-code" && (await exists(dirname(spec.configPath))));
    let alreadyWired = false;
    if (installed) {
      try {
        const raw = await readFile(spec.configPath, "utf8");
        if (spec.format === "json") {
          const parsed = JSON.parse(raw) as { mcpServers?: Record<string, unknown> };
          alreadyWired = Boolean(parsed?.mcpServers && "handin" in parsed.mcpServers);
        } else {
          alreadyWired = /^\[mcp_servers\.handin\]/m.test(raw);
        }
      } catch {
        alreadyWired = false;
      }
    }
    results.push({ ...spec, alsoConfigPaths: spec.alsoConfigPaths ?? [], installed, alreadyWired });
  }
  return results;
}

function escapeTomlString(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildCodexTomlBlock(wire: WireSpec): string {
  const argsList = wire.args.map((a) => `"${escapeTomlString(a)}"`).join(", ");
  return [
    "[mcp_servers.handin]",
    `command = "${escapeTomlString(wire.command)}"`,
    `args = [${argsList}]`,
  ].join("\n");
}

function upsertCodexToml(existing: string, wire: WireSpec): string {
  const block = buildCodexTomlBlock(wire);
  const sectionRegex = /^\[mcp_servers\.handin\][\s\S]*?(?=^\[|\Z)/m;
  if (/^\[mcp_servers\.handin\]/m.test(existing)) {
    // Replace existing section cleanly up to the next TOML header or EOF.
    const lines = existing.split(/\r?\n/);
    const out: string[] = [];
    let skipping = false;
    let replaced = false;
    for (const line of lines) {
      if (!skipping && line.trim() === "[mcp_servers.handin]") {
        skipping = true;
        replaced = true;
        out.push(block);
        continue;
      }
      if (skipping && /^\[/.test(line.trim())) {
        skipping = false;
      }
      if (!skipping) {
        out.push(line);
      }
    }
    if (replaced) return out.join("\n").replace(/\n*$/, "\n");
  }
  const sep = existing.endsWith("\n") || existing.length === 0 ? "\n" : "\n\n";
  return `${existing}${sep}${block}\n`;
}

export interface WireResult {
  id: SupportedClientId;
  configPath: string;
  backupPath: string | null;
  changed: boolean;
  /** Older config files of the same app that were written too. */
  alsoWritten: string[];
}

/**
 * Safely registers the `handin` MCP server into a client config file.
 * Always writes a timestamped backup before modifying an existing file.
 */
export async function wireClientConfig(
  client: DetectedClient,
  wire: WireSpec,
  options: { dryRun?: boolean; nowMs?: number } = {},
): Promise<WireResult> {
  const main = await wireOneConfig(client, client.configPath, wire, options);
  const alsoWritten: string[] = [];
  for (const p of client.alsoConfigPaths ?? []) {
    if (!(await exists(p))) continue;
    await wireOneConfig(client, p, wire, options);
    alsoWritten.push(p);
  }
  return { ...main, alsoWritten };
}

async function wireOneConfig(
  client: DetectedClient,
  configPath: string,
  wire: WireSpec,
  options: { dryRun?: boolean; nowMs?: number },
): Promise<Omit<WireResult, "alsoWritten">> {
  client = { ...client, configPath };
  const nowMs = options.nowMs ?? Date.now();
  const existed = await exists(client.configPath);
  let nextContent: string;

  if (client.format === "json") {
    let doc: Record<string, unknown> = {};
    if (existed) {
      const raw = await readFile(client.configPath, "utf8");
      if (raw.trim().length > 0) {
        doc = JSON.parse(raw) as Record<string, unknown>;
      }
    }
    const existingServers =
      doc["mcpServers"] && typeof doc["mcpServers"] === "object"
        ? (doc["mcpServers"] as Record<string, unknown>)
        : {};
    doc["mcpServers"] = {
      ...existingServers,
      handin: {
        command: wire.command,
        args: wire.args,
      },
    };
    nextContent = JSON.stringify(doc, null, 2) + "\n";
  } else {
    const existing = existed ? await readFile(client.configPath, "utf8") : "";
    nextContent = upsertCodexToml(existing, wire);
  }

  // Running setup again must not pile up identical backups.
  if (existed && (await readFile(client.configPath, "utf8")) === nextContent) {
    return { id: client.id, configPath: client.configPath, backupPath: null, changed: false };
  }
  if (options.dryRun) {
    return {
      id: client.id,
      configPath: client.configPath,
      backupPath: null,
      changed: true,
    };
  }

  await mkdir(dirname(client.configPath), { recursive: true });
  let backupPath: string | null = null;
  if (existed) {
    backupPath = `${client.configPath}.handin-bak-${nowMs}`;
    await copyFile(client.configPath, backupPath);
  }

  const tmp = `${client.configPath}.${process.pid}.${nowMs}.tmp`;
  await writeFile(tmp, nextContent, "utf8");
  await rename(tmp, client.configPath);

  return {
    id: client.id,
    configPath: client.configPath,
    backupPath,
    changed: true,
  };
}

// ---------------------------------------------------------------------------
// Stop hook: lets a chat that sits in a room wait for the room after its turn,
// instead of polling with a timer. Only apps with a Stop hook that can keep the
// turn going are listed here.

export type HookClientId = "claude-code" | "antigravity" | "codex";

/** Codex is never held at Stop (see hook-wait), so its hook needs little time. */
export const HOOK_TIMEOUT_S: Record<HookClientId, number> = { "claude-code": 600, antigravity: 150, codex: 60 };

/** Antigravity keeps hooks under one named entry; this is ours. */
export const ANTIGRAVITY_HOOK_NAME = "handin-wait";

export function hookConfigPath(client: HookClientId, home: string = homedir()): string {
  if (client === "codex") return join(process.env["CODEX_HOME"] ?? join(home, ".codex"), "hooks.json");
  return client === "claude-code"
    ? join(home, ".claude", "settings.json")
    : join(home, ".gemini", "config", "hooks.json");
}

/** The command line the app runs. Forward slashes work for node on every OS and in every shell. */
export function hookCommand(nodePath: string, cliEntry: string, client: HookClientId): string {
  const q = (p: string) => `"${p.replace(/\\/g, "/")}"`;
  return `${q(nodePath)} ${q(cliEntry)} hook-wait --client ${client}`;
}

function isOurHookCommand(cmd: unknown, client: HookClientId = "claude-code"): boolean {
  return typeof cmd === "string" && /\bhook-wait\b/.test(cmd) && new RegExp(`--client\\s+${client}\\b`).test(cmd);
}

function isOurPromptCommand(cmd: unknown, client: HookClientId = "claude-code"): boolean {
  return typeof cmd === "string" && /\bhook-prompt\b/.test(cmd) && new RegExp(`--client\\s+${client}\\b`).test(cmd);
}

/** The prompt hook runs before every message the user sends, so it must be quick. */
export const PROMPT_HOOK_TIMEOUT_S = 15;

/** One event's hook groups with ours taken out and then added back once, every other hook kept as it is. */
function withOurHook(
  groups: unknown,
  isOurs: (cmd: unknown) => boolean,
  ours: Record<string, unknown>,
): Array<Record<string, unknown>> {
  const list = Array.isArray(groups) ? (groups as Array<Record<string, unknown>>) : [];
  const kept = list
    .map((group) => {
      const inner = Array.isArray(group["hooks"]) ? (group["hooks"] as Array<Record<string, unknown>>) : [];
      const rest = inner.filter((h) => !isOurs(h["command"]));
      return rest.length === inner.length ? group : { ...group, hooks: rest };
    })
    .filter((group) => !Array.isArray(group["hooks"]) || (group["hooks"] as unknown[]).length > 0);
  kept.push({ hooks: [ours] });
  return kept;
}

/**
 * Adds (or refreshes) our hooks in Claude Code settings, keeping every other hook as it is:
 * Stop (wait for the room after a turn) and UserPromptSubmit (bring the rooms' unread messages
 * along with the user's next message, so nobody has to say "check the room").
 */
export function upsertClaudeStopHook(
  doc: Record<string, unknown>,
  command: string,
  client: "claude-code" | "codex" = "claude-code",
  options: { stop?: boolean } = {},
): Record<string, unknown> {
  const hooks = doc["hooks"] && typeof doc["hooks"] === "object" ? { ...(doc["hooks"] as Record<string, unknown>) } : {};
  // Without `stop`, a Stop hook handin added earlier is left as it is (neither added nor removed).
  if (options.stop !== false) {
    hooks["Stop"] = withOurHook(hooks["Stop"], (c) => isOurHookCommand(c, client), {
      type: "command",
      command,
      timeout: HOOK_TIMEOUT_S[client],
    });
  }
  hooks["UserPromptSubmit"] = withOurHook(hooks["UserPromptSubmit"], (c) => isOurPromptCommand(c, client), {
    type: "command",
    command: command.replace(/\bhook-wait\b/, "hook-prompt"),
    timeout: PROMPT_HOOK_TIMEOUT_S,
  });
  return { ...doc, hooks };
}

/** Adds (or refreshes) our named hooks in Antigravity's hooks.json: Stop, and PreInvocation for the rooms' unread messages. */
export function upsertAntigravityStopHook(
  doc: Record<string, unknown>,
  command: string,
  options: { stop?: boolean } = {},
): Record<string, unknown> {
  const ours = doc[ANTIGRAVITY_HOOK_NAME];
  const keptStop = ours && typeof ours === "object" ? (ours as Record<string, unknown>)["Stop"] : undefined;
  const stop = options.stop !== false ? [{ type: "command", command, timeout: HOOK_TIMEOUT_S.antigravity }] : keptStop;
  return {
    ...doc,
    [ANTIGRAVITY_HOOK_NAME]: {
      PreInvocation: [
        { type: "command", command: command.replace(/\bhook-wait\b/, "hook-prompt"), timeout: PROMPT_HOOK_TIMEOUT_S },
      ],
      ...(stop ? { Stop: stop } : {}),
    },
  };
}

export interface HookWireResult {
  client: HookClientId;
  configPath: string;
  backupPath: string | null;
}

export async function wireStopHook(
  client: HookClientId,
  command: string,
  options: { home?: string; dryRun?: boolean; nowMs?: number; stop?: boolean } = {},
): Promise<HookWireResult> {
  const configPath = hookConfigPath(client, options.home ?? homedir());
  const nowMs = options.nowMs ?? Date.now();
  const existed = await exists(configPath);
  let doc: Record<string, unknown> = {};
  if (existed) {
    const raw = await readFile(configPath, "utf8");
    if (raw.trim().length > 0) doc = JSON.parse(raw) as Record<string, unknown>;
  }
  // Codex reads the same hooks.json shape as Claude Code's settings (events, matcher groups, handlers).
  const pick = { stop: options.stop !== false };
  const next = client === "antigravity" ? upsertAntigravityStopHook(doc, command, pick) : upsertClaudeStopHook(doc, command, client, pick);
  const nextText = JSON.stringify(next, null, 2) + "\n";
  if (existed && (await readFile(configPath, "utf8")) === nextText) return { client, configPath, backupPath: null };
  if (options.dryRun) return { client, configPath, backupPath: null };

  await mkdir(dirname(configPath), { recursive: true });
  let backupPath: string | null = null;
  if (existed) {
    backupPath = `${configPath}.handin-bak-${nowMs}`;
    await copyFile(configPath, backupPath);
  }
  const tmp = `${configPath}.${process.pid}.${nowMs}.tmp`;
  await writeFile(tmp, nextText, "utf8");
  await rename(tmp, configPath);
  return { client, configPath, backupPath };
}

// ---------------------------------------------------------------------------
// Undo: `npx handin --remove` takes out only what setup added, copying each file first.

export interface RemoveResult {
  configPath: string;
  backupPath: string | null;
  /** False when the file had nothing of handin's (then it is not touched at all). */
  changed: boolean;
}

async function rewriteIfChanged(
  configPath: string,
  change: (raw: string) => string | null,
  options: { dryRun?: boolean; nowMs?: number },
): Promise<RemoveResult> {
  if (!(await exists(configPath))) return { configPath, backupPath: null, changed: false };
  const raw = await readFile(configPath, "utf8");
  const next = change(raw);
  if (next === null) return { configPath, backupPath: null, changed: false };
  if (options.dryRun) return { configPath, backupPath: null, changed: true };
  const nowMs = options.nowMs ?? Date.now();
  const backupPath = `${configPath}.handin-bak-${nowMs}`;
  await copyFile(configPath, backupPath);
  const tmp = `${configPath}.${process.pid}.${nowMs}.tmp`;
  await writeFile(tmp, next, "utf8");
  await rename(tmp, configPath);
  return { configPath, backupPath, changed: true };
}

/** The TOML text without the [mcp_servers.handin] section (up to the next header). */
export function withoutCodexHandin(existing: string): string {
  const out: string[] = [];
  let skipping = false;
  for (const line of existing.split(/\r?\n/)) {
    const t = line.trim();
    if (t === "[mcp_servers.handin]" || /^\[mcp_servers\.handin\./.test(t)) {
      skipping = true;
      continue;
    }
    if (skipping && /^\[/.test(t)) skipping = false;
    if (!skipping) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n");
}

/** Takes handin out of one app's MCP settings (and its older settings files). */
export async function unwireClientConfig(client: DetectedClient, options: { dryRun?: boolean; nowMs?: number } = {}): Promise<RemoveResult[]> {
  const change = (raw: string): string | null => {
    if (client.format !== "json") return /^\s*\[mcp_servers\.handin\]/m.test(raw) ? withoutCodexHandin(raw) : null;
    if (!raw.trim()) return null;
    const doc = JSON.parse(raw) as Record<string, unknown>;
    const servers = doc["mcpServers"];
    if (!servers || typeof servers !== "object" || !("handin" in (servers as object))) return null;
    const rest = { ...(servers as Record<string, unknown>) };
    delete rest["handin"];
    return JSON.stringify({ ...doc, mcpServers: rest }, null, 2) + "\n";
  };
  const out = [await rewriteIfChanged(client.configPath, change, options)];
  for (const p of client.alsoConfigPaths ?? []) out.push(await rewriteIfChanged(p, change, options));
  return out;
}

/** The hooks document without handin's hooks; every other hook is kept as it is. */
export function withoutOurHooks(doc: Record<string, unknown>, client: HookClientId): Record<string, unknown> {
  if (client === "antigravity") {
    const next = { ...doc };
    delete next[ANTIGRAVITY_HOOK_NAME];
    return next;
  }
  const hooks = doc["hooks"] && typeof doc["hooks"] === "object" ? { ...(doc["hooks"] as Record<string, unknown>) } : null;
  if (!hooks) return doc;
  const ours = (c: unknown) => isOurHookCommand(c, client) || isOurPromptCommand(c, client);
  for (const event of ["Stop", "UserPromptSubmit"]) {
    if (!Array.isArray(hooks[event])) continue;
    const kept = (hooks[event] as Array<Record<string, unknown>>)
      .map((group) => {
        const inner = Array.isArray(group["hooks"]) ? (group["hooks"] as Array<Record<string, unknown>>) : null;
        return inner ? { ...group, hooks: inner.filter((h) => !ours(h["command"])) } : group;
      })
      .filter((group) => !Array.isArray(group["hooks"]) || (group["hooks"] as unknown[]).length > 0);
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  const next: Record<string, unknown> = { ...doc, hooks };
  if (Object.keys(hooks).length === 0) delete next["hooks"];
  return next;
}

export async function removeHooks(client: HookClientId, options: { home?: string; dryRun?: boolean; nowMs?: number } = {}): Promise<RemoveResult> {
  const configPath = hookConfigPath(client, options.home ?? homedir());
  const res = await rewriteIfChanged(
    configPath,
    (raw) => {
      if (!raw.trim()) return null;
      const doc = JSON.parse(raw) as Record<string, unknown>;
      const next = withoutOurHooks(doc, client);
      return JSON.stringify(next) === JSON.stringify(doc) ? null : JSON.stringify(next, null, 2) + "\n";
    },
    options,
  );
  // Codex's and Antigravity's hooks.json usually exist only because setup made them. Left as "{}" they
  // look like something is still set up; the backup next to it keeps what was there.
  if (res.changed && !options.dryRun && client !== "claude-code") {
    const left = await readFile(configPath, "utf8").catch(() => "");
    if (left.trim() === "{}") await rm(configPath, { force: true });
  }
  return res;
}
