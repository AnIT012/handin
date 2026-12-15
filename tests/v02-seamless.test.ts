import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { createHandinMcpServer } from "../src/index.js";

const tempDirs: string[] = [];
const prevHandinHome = process.env["HANDIN_HOME"];

async function makeTempDir(prefix = "handin-v02-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parseToolJson(res: { content: unknown }): Record<string, unknown> {
  const blocks = res.content as Array<{ type: string; text?: string }>;
  return JSON.parse(blocks[0]?.text ?? "{}") as Record<string, unknown>;
}

async function createInMemoryAgent(defaultRoomDir: string, name: string) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createHandinMcpServer({ defaultRoomDir, toolset: "legacy" });
  const client = new Client({ name, version: "0.2.0" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return { client, server };
}

beforeEach(async () => {
  process.env["HANDIN_HOME"] = await makeTempDir("handin-home-");
});

afterEach(async () => {
  if (prevHandinHome === undefined) delete process.env["HANDIN_HOME"];
  else process.env["HANDIN_HOME"] = prevHandinHome;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Quota-saving handoff, session memory resume vs new_session, and instant stop", () => {
  it("supports 1-way quota-saving handoff mode and later recalls memory or forks a new #CODE session", async () => {
    const projectDir = await makeTempDir("handin-proj-");
    const claude = await createInMemoryAgent(projectDir, "claude");
    const anti = await createInMemoryAgent(projectDir, "antigravity");

    try {
      // 1. Claude is low on token quota -> drops a 1-way handoff baton and exits immediately
      const handoff = parseToolJson(
        await claude.client.callTool({
          name: "handin_start",
          arguments: {
            mode: "handoff",
            my_client: "claude-code",
            partner: "antigravity",
            goal: "Run final E2E suite on checkout page while Claude rests",
            touched_files: ["src/checkout.ts"],
          },
        }),
      );
      expect(handoff["mode"]).toBe("handoff");
      const code1 = handoff["code"] as string;
      expect(handoff["next_action_required"]).toContain("END your turn immediately");

      // Antigravity picks up #CODE from even a completely different working directory!
      const otherDir = await makeTempDir("other-cwd-");
      const antiElsewhere = await createInMemoryAgent(otherDir, "antigravity-elsewhere");
      const picked = parseToolJson(
        await antiElsewhere.client.callTool({
          name: "handin_pickup",
          arguments: { code: code1, my_client: "antigravity" },
        }),
      );
      expect(picked["status"]).toBe("claimed");

      const finished = parseToolJson(
        await antiElsewhere.client.callTool({
          name: "handin_reply",
          arguments: {
            code: code1,
            message: "Checkout E2E passed (12/12 green).",
            done: true,
          },
        }),
      );
      expect(finished["status"]).toBe("completed");
      await antiElsewhere.client.close();

      // 2. Days/months later: User says "もっかいAntiと一緒にやって" -> Claude calls handin_sessions
      const sessions = parseToolJson(
        await claude.client.callTool({
          name: "handin_sessions",
          arguments: {},
        }),
      );
      expect(sessions["has_previous_sessions"]).toBe(true);
      const wsSessions = sessions["workspace_sessions"] as Array<{
        code: string;
        last_topic: string;
        last_summary: string;
      }>;
      expect(wsSessions[0]?.code).toBe(code1);
      expect(wsSessions[0]?.last_summary).toContain("Checkout E2E passed");
      expect(sessions["ask_user_guide"]).toContain(code1);

      // 3a. User says "よろ" (reuse #CODE_1) -> preserved_memory_md carries previous Checkout E2E memory!
      const resumed = parseToolJson(
        await claude.client.callTool({
          name: "handin_start",
          arguments: {
            code: code1,
            my_client: "claude-code",
            partner: "antigravity",
            goal: "Add Apple Pay button to checkout",
          },
        }),
      );
      expect(resumed["code"]).toBe(code1);
      expect(resumed["resumed_existing_session"]).toBe(true);
      expect(resumed["preserved_memory_md"]).toContain("Checkout E2E passed");

      // 3b. User asks for a brand-new chat/model pairing -> new_session=true mints distinct #CODE_2 without touching #CODE_1!
      const fresh = parseToolJson(
        await claude.client.callTool({
          name: "handin_start",
          arguments: {
            new_session: true,
            my_client: "claude-code",
            partner: "antigravity",
            goal: "Unrelated landing page copy brainstorm",
          },
        }),
      );
      const code2 = fresh["code"] as string;
      expect(code2).toMatch(/^#[A-Z0-9]{4}$/);
      expect(code2).not.toBe(code1);
    } finally {
      await claude.client.close();
      await anti.client.close();
    }
  });

  it("wakes and stops a waiting relay AI immediately when handin_stop is called", async () => {
    const dir = await makeTempDir();
    const claude = await createInMemoryAgent(dir, "claude");
    const stopper = await createInMemoryAgent(dir, "stopper");

    try {
      const started = parseToolJson(
        await claude.client.callTool({
          name: "handin_start",
          arguments: {
            goal: "Long discussion",
            my_client: "claude-code",
            partner: "antigravity",
          },
        }),
      );
      const code = started["code"] as string;

      const waitPromise = claude.client.callTool({
        name: "handin_pickup",
        arguments: { code, my_role: started["my_role"], wait_ms: 10_000 },
      });

      await new Promise((r) => setTimeout(r, 250));
      const stopped = parseToolJson(
        await stopper.client.callTool({
          name: "handin_stop",
          arguments: { code, reason: "User stopped relay" },
        }),
      );
      expect(stopped["stopped_count"]).toBe(1);

      const t0 = Date.now();
      const wakeResult = parseToolJson(await waitPromise);
      expect(Date.now() - t0).toBeLessThan(1_500);
      expect(wakeResult["status"]).toBe("stopped_by_human");
    } finally {
      await claude.client.close();
      await stopper.client.close();
    }
  });

  it("auto-wakes partner via directInvoker, preserves conversation_id via --resume, and halts at token_budget", async () => {
    const dir = await makeTempDir("handin-autowake-");
    const seenResumeIds: Array<string | undefined> = [];
    let calls = 0;

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const server = createHandinMcpServer({
      defaultRoomDir: dir,
      toolset: "legacy",
      directInvoker: async (req) => {
        calls += 1;
        seenResumeIds.push(req.resumeConversationId);
        return {
          ok: true,
          response: `Antigravity fast reply #${calls}`,
          conversationId: "conv_agy_001",
          tokensUsed: 30_000,
          durationMs: 1_200,
          done: false,
          backend: "agy",
        };
      },
    });
    const claude = new Client({ name: "claude-autowake", version: "0.2.0" });
    await server.connect(st);
    await claude.connect(ct);

    try {
      // Turn 1: auto_wake is OPT-IN (default false); passing auto_wake=true wakes partner immediately
      const turn1 = parseToolJson(
        await claude.callTool({
          name: "handin_start",
          arguments: {
            goal: "Check checkout flow",
            my_client: "claude-code",
            partner: "antigravity",
            auto_wake: true,
            max_hops: 6,
            token_budget: 50_000,
          },
        }),
      );
      expect(turn1["auto_woke_partner"]).toBe(true);
      expect(turn1["status"]).toBe("partner_replied");
      expect(turn1["partner_conversation_id"]).toBe("conv_agy_001");
      expect(turn1["session_tokens_used"]).toBe(30_000);
      const code = turn1["code"] as string;

      // Turn 2: handin_reply with auto_wake=true resumes the exact same conversation_id ("conv_agy_001")
      const turn2 = parseToolJson(
        await claude.callTool({
          name: "handin_reply",
          arguments: {
            code,
            auto_wake: true,
            message: "Patched checkout.ts; recheck please",
          },
        }),
      );
      expect(turn2["status"]).toBe("partner_replied");
      expect(seenResumeIds).toEqual([undefined, "conv_agy_001"]);
      expect(turn2["session_tokens_used"]).toBe(60_000);

      // Turn 3: Token budget (50k) already exceeded -> hard brake refuses to call partner again!
      const turn3 = parseToolJson(
        await claude.callTool({
          name: "handin_reply",
          arguments: {
            code,
            auto_wake: true,
            message: "One more round?",
          },
        }),
      );
      expect(turn3["status"]).toBe("token_budget_reached");
      expect(calls).toBe(2);
    } finally {
      await claude.close();
    }
  });

  it("blocks a second concurrent chat from stealing an already-bound role in the same room", async () => {
    const dir = await makeTempDir("handin-excl-");
    const claude1 = await createInMemoryAgent(dir, "claude-1");
    const claude2 = await createInMemoryAgent(dir, "claude-2");

    try {
      const started = parseToolJson(
        await claude1.client.callTool({
          name: "handin_start",
          arguments: {
            goal: "Work on product A",
            my_client: "claude-code",
            my_role: "lead",
            partner: "antigravity",
          },
        }),
      );
      const code = started["code"] as string;
      // Default auto_wake is false -> returns normal code without spawning background CLI
      expect(started["auto_woke_partner"]).toBeUndefined();

      // A second Claude chat trying to claim or post as 'lead' in the same room is blocked!
      const conflict = await claude2.client.callTool({
        name: "handin_start",
        arguments: {
          code,
          goal: "Second Claude accidentally posting to same room",
          my_client: "claude-code",
          my_role: "lead",
          partner: "antigravity",
        },
      });
      expect(conflict.isError).toBe(true);
      expect(parseToolJson(conflict)["code"]).toBe("ROLE_ALREADY_BOUND");

      // Explicit takeover=true succeeds when user intentionally switches chats
      const takeoverRes = parseToolJson(
        await claude2.client.callTool({
          name: "handin_start",
          arguments: {
            code,
            takeover: true,
            goal: "Intentional chat handover",
            my_client: "claude-code",
            my_role: "lead",
            partner: "antigravity",
          },
        }),
      );
      expect(takeoverRes["ok"]).toBe(true);
    } finally {
      await claude1.client.close();
      await claude2.client.close();
    }
  });

  it("pushes official Claude Code MCP Channel notifications (notifications/claude/channel) to an idle session", async () => {
    const dir = await makeTempDir("handin-channel-");
    const claude = await createInMemoryAgent(dir, "claude-channel-client");
    const anti = await createInMemoryAgent(dir, "antigravity-sender");

    const received: Array<{ content: string; meta?: Record<string, string> }> = [];
    const channelSchema = z.object({
      method: z.literal("notifications/claude/channel"),
      params: z.object({
        content: z.string(),
        meta: z.record(z.string(), z.string()).optional(),
      }),
    });
    claude.client.setNotificationHandler(channelSchema, (notif) => {
      received.push(notif.params);
    });

    try {
      const started = parseToolJson(
        await claude.client.callTool({
          name: "handin_start",
          arguments: {
            goal: "Please verify login page",
            my_client: "claude-code",
            my_role: "lead",
            partner: "antigravity",
          },
        }),
      );
      const code = started["code"] as string;

      // Antigravity picks up and replies while Claude is completely idle (not polling!)
      await anti.client.callTool({
        name: "handin_pickup",
        arguments: { code, my_client: "antigravity" },
      });
      await anti.client.callTool({
        name: "handin_reply",
        arguments: {
          code,
          message: "Login page verified: 0 errors!",
          done: false,
          wait_reply_ms: 0,
        },
      });

      const deadline = Date.now() + 2_000;
      while (received.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 40));
      }

      expect(received.length).toBeGreaterThanOrEqual(1);
      expect(received[0]?.content).toContain("Login page verified: 0 errors!");
      expect(received[0]?.meta?.["code"]).toBe(code);
    } finally {
      await claude.client.close();
      await anti.client.close();
    }
  });
});
