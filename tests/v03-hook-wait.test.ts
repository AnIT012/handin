import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer } from "../src/index.js";
import { continueOutput, runHookWait, stopOutput } from "../src/cli/hook-wait.js";
import { hookCommand, upsertAntigravityStopHook, upsertClaudeStopHook, wireStopHook } from "../src/cli/clients.js";

const tempDirs: string[] = [];
const prevHome = process.env["HANDIN_HOME"];
let home = "";

type Json = Record<string, any>;

async function tempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function agent() {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createHandinMcpServer({ defaultRoomDir: home });
  const client = new Client({ name: "t", version: "0.3.0" });
  await server.connect(st);
  await client.connect(ct);
  return async (tool: string, args: Json): Promise<Json> => {
    const res = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text?: string }> };
    return JSON.parse(res.content[0]?.text ?? "{}") as Json;
  };
}

/** A Claude Code transcript that used this member id somewhere in a tool call. */
async function transcriptWith(memberId: string | null): Promise<string> {
  const dir = await tempDir("handin-transcript-");
  const file = join(dir, "session.jsonl");
  const lines = [
    JSON.stringify({ type: "user", message: "hi" }),
    ...(memberId ? [JSON.stringify({ type: "assistant", tool_use: { name: "handin_post", input: { member_id: memberId, body: "x" } } })] : []),
  ];
  await writeFile(file, lines.join("\n") + "\n", "utf8");
  return file;
}

async function twoChats() {
  const claude = await agent();
  const anti = await agent();
  const a = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "hook test" });
  const b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: a["code"] });
  return { claude, anti, a, b, code: a["code"] as string };
}

beforeEach(async () => {
  home = await tempDir("handin-hook-home-");
  process.env["HANDIN_HOME"] = home;
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env["HANDIN_HOME"];
  else process.env["HANDIN_HOME"] = prevHome;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true });
  }
});

describe("Stop hook output", () => {
  it("uses each app's own shape: Claude Code blocks the stop, Antigravity gets exactly two keys", () => {
    expect(JSON.parse(continueOutput("claude-code", "r"))).toEqual({ decision: "block", reason: "r" });
    expect(JSON.parse(continueOutput("antigravity", "r"))).toEqual({ decision: "continue", reason: "r" });
    expect(stopOutput("claude-code")).toBe("");
    expect(stopOutput("antigravity")).toBe("{}");
  });
});

describe("handin hook-wait", () => {
  it("keeps a Claude Code chat going when the room speaks to it, and tells it how to read", async () => {
    const { anti, a, b } = await twoChats();
    const transcript = await transcriptWith(a["member_id"]);
    const waiting = runHookWait({
      client: "claude-code",
      stdinText: JSON.stringify({ session_id: "s1", transcript_path: transcript, hook_event_name: "Stop" }),
      maxWaitMs: 5000,
      pollMs: 50,
    });
    await new Promise((r) => setTimeout(r, 300));
    await anti("handin_post", { member_id: b["member_id"], body: "can you check?", to: ["Claude"] });
    const out = JSON.parse(await waiting) as Json;
    expect(out["decision"]).toBe("block");
    expect(out["reason"]).toContain(a["code"]);
    expect(out["reason"]).toContain(a["member_id"]);
  });

  it("lets a chat stop at once when it is not in any room", async () => {
    await twoChats();
    const started = Date.now();
    const out = await runHookWait({
      client: "claude-code",
      stdinText: JSON.stringify({ session_id: "s2", transcript_path: await transcriptWith(null) }),
      maxWaitMs: 5000,
      pollMs: 50,
    });
    expect(out).toBe("");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("lets the chat stop when nothing comes before the wait runs out", async () => {
    const { a } = await twoChats();
    const out = await runHookWait({
      client: "claude-code",
      stdinText: JSON.stringify({ session_id: "s3", transcript_path: await transcriptWith(a["member_id"]) }),
      maxWaitMs: 400,
      pollMs: 50,
    });
    expect(out).toBe("");
  });

  it("does not wake for a message marked done, and stops when the room closes", async () => {
    const { claude, anti, a, b } = await twoChats();
    await anti("handin_post", { member_id: b["member_id"], body: "thanks, all good", to: ["Claude"], done: true });
    const transcript = await transcriptWith(a["member_id"]);
    const waiting = runHookWait({
      client: "claude-code",
      stdinText: JSON.stringify({ session_id: "s4", transcript_path: transcript }),
      maxWaitMs: 5000,
      pollMs: 50,
    });
    await new Promise((r) => setTimeout(r, 300));
    await claude("handin_leave", { member_id: a["member_id"], close_room: true });
    expect(await waiting).toBe("");
  });

  it("finds an Antigravity chat's seat from its recent join and wakes it", async () => {
    const { claude, a, b } = await twoChats();
    const input = JSON.stringify({ conversationId: "conv-1", terminationReason: "NO_TOOL_CALL", executionNum: 0 });
    const waiting = runHookWait({ client: "antigravity", stdinText: input, maxWaitMs: 5000, pollMs: 50 });
    await new Promise((r) => setTimeout(r, 300));
    await claude("handin_post", { member_id: a["member_id"], body: "your turn", to: ["Antigravity"] });
    const raw = await waiting;
    const out = JSON.parse(raw) as Json;
    expect(Object.keys(out).sort()).toEqual(["decision", "reason"]);
    expect(out["decision"]).toBe("continue");
    expect(out["reason"]).toContain(b["member_id"]);
  });

  it("never holds back an Antigravity chat the user stopped", async () => {
    await twoChats();
    const out = await runHookWait({
      client: "antigravity",
      stdinText: JSON.stringify({ conversationId: "conv-2", terminationReason: "USER_CANCELED" }),
      maxWaitMs: 5000,
      pollMs: 50,
    });
    expect(out).toBe("{}");
  });

  it("can be switched off", async () => {
    const { a } = await twoChats();
    process.env["HANDIN_HOOK"] = "off";
    try {
      const out = await runHookWait({
        client: "claude-code",
        stdinText: JSON.stringify({ session_id: "s5", transcript_path: await transcriptWith(a["member_id"]) }),
        maxWaitMs: 5000,
      });
      expect(out).toBe("");
    } finally {
      delete process.env["HANDIN_HOOK"];
    }
  });
});

describe("wiring the Stop hook", () => {
  const cmd = hookCommand("C:\\node\\node.exe", "C:\\x\\dist\\cli\\index.js", "claude-code");

  it("writes a command with forward slashes", () => {
    expect(cmd).toBe('"C:/node/node.exe" "C:/x/dist/cli/index.js" hook-wait --client claude-code');
  });

  it("keeps the user's other Claude Code hooks and does not add ours twice", () => {
    const before = { model: "x", hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }], PreToolUse: [{ matcher: "Bash" }] } };
    const once = upsertClaudeStopHook(before, cmd);
    const twice = upsertClaudeStopHook(once, cmd);
    const stop = (twice["hooks"] as Json)["Stop"] as Json[];
    expect(stop).toHaveLength(2);
    expect(stop[0]).toEqual({ hooks: [{ type: "command", command: "say done" }] });
    expect(stop[1]["hooks"][0]).toMatchObject({ type: "command", command: cmd, timeout: 1800 });
    expect((twice["hooks"] as Json)["PreToolUse"]).toEqual([{ matcher: "Bash" }]);
    expect(twice["model"]).toBe("x");
  });

  it("adds a named Antigravity hook next to other hooks", () => {
    const out = upsertAntigravityStopHook({ "my-hook": { Stop: [] } }, "c");
    expect(out["my-hook"]).toEqual({ Stop: [] });
    expect(out["handin-wait"]).toEqual({ Stop: [{ type: "command", command: "c", timeout: 600 }] });
  });

  it("writes the file with a backup", async () => {
    const fakeHome = await tempDir("handin-fake-home-");
    await wireStopHook("antigravity", "c", { home: fakeHome });
    const res = await wireStopHook("antigravity", "c", { home: fakeHome });
    expect(res.backupPath).not.toBeNull();
    const doc = JSON.parse(await readFile(res.configPath, "utf8")) as Json;
    expect(doc["handin-wait"]["Stop"][0]["command"]).toBe("c");
  });
});
