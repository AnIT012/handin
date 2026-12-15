import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const CLI_ENTRY = resolve("dist/cli/index.js");

const tempDirs: string[] = [];
const prevHome = process.env["HANDIN_HOME"];

async function makeTempDir(prefix = "handin-e2e-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function connectMcpAgent(workspaceDir: string, name: string, handinHome: string) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [CLI_ENTRY, "mcp", "--dir", workspaceDir],
    env: {
      ...(process.env as Record<string, string>),
      HANDIN_HOME: handinHome,
      HANDIN_TOOLSET: "legacy",
    },
    stderr: "pipe",
  });
  const client = new Client({ name, version: "0.2.0" });
  await client.connect(transport);
  return { client, transport };
}

function parseToolJson(res: { content: unknown }): Record<string, unknown> {
  const blocks = res.content as Array<{ type: string; text?: string }>;
  return JSON.parse(blocks[0]?.text ?? "{}") as Record<string, unknown>;
}

beforeEach(async () => {
  process.env["HANDIN_HOME"] = await makeTempDir("handin-home-");
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env["HANDIN_HOME"];
  else process.env["HANDIN_HOME"] = prevHome;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Real 2-chat zero-browser MCP stdio collaboration E2E", () => {
  // Older two-chat relay (HANDIN_TOOLSET=legacy). Its timing races on busy CI runners; retried there.
  it("relays Claude <-> Antigravity hands-free with dual-chat status lines until done=true", { retry: 2, timeout: 15_000 }, async () => {
    const dir = await makeTempDir();
    const isolatedHome = process.env["HANDIN_HOME"]!;

    const diffPath = join(dir, "fix.diff");
    await writeFile(diffPath, "--- a/src/auth.ts\n+++ b/src/auth.ts\n+return next();\n", "utf8");
    const pngPath = join(dir, "verify.png");
    await writeFile(
      pngPath,
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]),
    );
    const envPath = join(dir, ".env");
    await writeFile(envPath, "OPENAI_API_KEY=sk-1234567890abcdefghij123456\n", "utf8");

    const claude = await connectMcpAgent(dir, "claude-code-sim", isolatedHome);
    const antigravity = await connectMcpAgent(dir, "antigravity-sim", isolatedHome);

    try {
      // 1. Strictly 5 compact MCP tools, zero browser required
      const listed = await claude.client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "handin_pickup",
        "handin_reply",
        "handin_sessions",
        "handin_start",
        "handin_stop",
      ]);
      const schemaChars = JSON.stringify(listed.tools).length;
      expect(schemaChars).toBeLessThan(6_500);

      // 2. User tells Claude: "Work with Anti; roles = Claude codes / Anti verifies; done when login passes"
      const started = parseToolJson(
        await claude.client.callTool({
          name: "handin_start",
          arguments: {
            goal: "Fix OAuth redirect loop in src/auth.ts",
            my_client: "claude-code",
            partner: "antigravity",
            role_split: "Claude implements code, Antigravity verifies in browser",
            done_criteria: "3 login runs succeed with 0 redirect loops",
          },
        }),
      );
      expect(started["ok"]).toBe(true);
      const code = started["code"] as string;
      expect(code).toMatch(/^#[A-Z0-9]{4}$/);

      // Claude waits for Antigravity's first turn right in the same turn
      const claudeWaitTurn1 = claude.client.callTool({
        name: "handin_pickup",
        arguments: { code, my_role: started["my_role"], wait_ms: 8_000 },
      });
      // If an earlier step fails, the retry closes these clients with this call still open: handled here so it is not an unhandled rejection.
      claudeWaitTurn1.catch(() => undefined);

      // 3. User pastes ONLY `#CODE` into Antigravity -> Antigravity claims Turn 1 and gets chat announcement
      const antiPickup1 = parseToolJson(
        await antigravity.client.callTool({
          name: "handin_pickup",
          arguments: { code, my_client: "antigravity" },
        }),
      );
      expect(antiPickup1["status"]).toBe("claimed");
      expect(antiPickup1["from_partner"]).toBe("Claude");
      expect(antiPickup1["announce_in_chat"]).toContain("Claude → Antigravity:\nFix OAuth redirect loop");

      // Antigravity replies (done=false) and waits for Claude's fix concurrently!
      const antiReply1Promise = antigravity.client.callTool({
        name: "handin_reply",
        arguments: {
          code,
          message: "Reproduced loop on /auth/callback when code param is present.",
          done: false,
          wait_reply_ms: 8_000,
        },
      });
      // If an earlier step fails, the retry closes these clients with this call still open: handled here so it is not an unhandled rejection.
      antiReply1Promise.catch(() => undefined);

      // 4. Claude wakes up automatically with Antigravity's message!
      const claudeClaim2 = parseToolJson(await claudeWaitTurn1);
      expect(claudeClaim2["status"]).toBe("claimed");
      expect(claudeClaim2["from_partner"]).toBe("Antigravity");
      expect(claudeClaim2["announce_in_chat"]).toContain("Antigravity → Claude:\nReproduced loop");

      // Claude patches code, attaches diff, replies (done=false), and waits for Antigravity's verification!
      const claudeReply2Promise = claude.client.callTool({
        name: "handin_reply",
        arguments: {
          code,
          message: "Patched callback guard in src/auth.ts; please verify.",
          touched_files: ["src/auth.ts"],
          artifact_files: [diffPath],
          done: false,
          wait_reply_ms: 8_000,
        },
      });
      // If an earlier step fails, the retry closes these clients with this call still open: handled here so it is not an unhandled rejection.
      claudeReply2Promise.catch(() => undefined);

      // 5. Antigravity wakes up automatically inside handin_reply!
      const antiWake3 = parseToolJson(await antiReply1Promise);
      expect(antiWake3["status"]).toBe("partner_replied");
      expect(antiWake3["from_partner"]).toBe("Claude");
      expect(antiWake3["announce_in_chat"]).toContain("Claude → Antigravity:\nPatched callback guard");

      // 6. Negative test: Secret Guard blocks .env attachment over live MCP
      const blocked = await antigravity.client.callTool({
        name: "handin_reply",
        arguments: {
          code,
          message: "Attaching env",
          artifact_files: [envPath],
          done: true,
        },
      });
      expect(blocked.isError).toBe(true);
      expect(parseToolJson(blocked)["code"]).toBe("SECRET_GUARD_BLOCKED");

      // 7. Antigravity verifies done_criteria met and replies with done=true!
      const antiFinal = parseToolJson(
        await antigravity.client.callTool({
          name: "handin_reply",
          arguments: {
            code,
            message: "3 login runs succeeded with 0 redirect loops!",
            artifact_files: [pngPath],
            done: true,
          },
        }),
      );
      expect(antiFinal["status"]).toBe("completed");

      // 8. Claude wakes automatically with completed_by_partner — zero browser click needed!
      const claudeFinal = parseToolJson(await claudeReply2Promise);
      expect(claudeFinal["status"]).toBe("completed_by_partner");
      expect(claudeFinal["from_partner"]).toBe("Antigravity");
      expect(claudeFinal["announce_in_chat"]).toContain("完了基準を満たしたため共同作業が完了しました");
    } finally {
      await claude.client.close();
      await antigravity.client.close();
    }
  });
});
