import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectClients, wireClientConfig } from "../src/index.js";

const tempDirs: string[] = [];

async function makeFakeHome(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "handin-home-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Safe MCP client auto-wiring guardrails", () => {
  it("preserves existing JSON & TOML keys, creates backups, and stays idempotent", async () => {
    const home = await makeFakeHome();

    // Seed Claude JSON and Codex TOML with existing unrelated configs.
    const claudePath = join(home, ".claude.json");
    await writeFile(
      claudePath,
      JSON.stringify({ theme: "dark", mcpServers: { existing: { command: "echo", args: [] } } }, null, 2),
      "utf8",
    );
    const codexDir = join(home, ".codex");
    await mkdir(codexDir, { recursive: true });
    const codexPath = join(codexDir, "config.toml");
    await writeFile(
      codexPath,
      'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\nargs = []\n',
      "utf8",
    );

    const before = await detectClients(home);
    const claude = before.find((c) => c.id === "claude-code")!;
    const codex = before.find((c) => c.id === "codex")!;
    expect(claude.installed).toBe(true);
    expect(claude.alreadyWired).toBe(false);
    expect(codex.installed).toBe(true);
    expect(codex.alreadyWired).toBe(false);

    const wire = { command: "node", args: ["/abs/handin/dist/cli/index.js", "mcp"] };

    const resClaude = await wireClientConfig(claude, wire, { nowMs: 1000 });
    expect(resClaude.backupPath).toBe(`${claudePath}.handin-bak-1000`);
    const claudeAfter = JSON.parse(await readFile(claudePath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, unknown>;
    };
    expect(claudeAfter.theme).toBe("dark");
    expect("existing" in claudeAfter.mcpServers).toBe(true);
    expect("handin" in claudeAfter.mcpServers).toBe(true);

    const resCodex = await wireClientConfig(codex, wire, { nowMs: 1000 });
    expect(resCodex.backupPath).toBe(`${codexPath}.handin-bak-1000`);
    // Wire Codex a second time to prove idempotency (no duplicate [mcp_servers.handin] blocks).
    await wireClientConfig(codex, wire, { nowMs: 2000 });
    const codexAfter = await readFile(codexPath, "utf8");
    expect(codexAfter).toContain('model = "gpt-5"');
    expect(codexAfter).toContain("[mcp_servers.other]");
    const handinHeaders = codexAfter.match(/^\[mcp_servers\.handin\]$/gm) ?? [];
    expect(handinHeaders).toHaveLength(1);

    const after = await detectClients(home);
    expect(after.find((c) => c.id === "claude-code")?.alreadyWired).toBe(true);
    expect(after.find((c) => c.id === "codex")?.alreadyWired).toBe(true);
  });
});
