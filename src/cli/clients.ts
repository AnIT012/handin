import { access, copyFile, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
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

async function getClientSpecs(home: string): Promise<Array<{
  id: SupportedClientId;
  label: string;
  format: "json" | "toml";
  configPath: string;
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
      configPath: join(home, ".gemini", "antigravity", "mcp_config.json"),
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
    const installed = await exists(spec.configPath);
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
    results.push({ ...spec, installed, alreadyWired });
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
