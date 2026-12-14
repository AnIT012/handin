import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer } from "../src/index.js";
import { continueOutput, memberIdsFromTranscript, runHookWait, stopOutput } from "../src/cli/hook-wait.js";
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
    JSON.stringify({ type: "user", message: { content: "hi" } }),
    ...(memberId
      ? [JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "mcp__handin__handin_post", input: { member_id: memberId, body: "x" } }] } })]
      : []),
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

describe("which seat a transcript belongs to", () => {
  const A = "mb_ABCD_01M9VCAQ0CTQHPPRK4PG4G5AVW";
  const B = "mb_WXYZ_01M9VCAQ0CTQHPPRK4PG4G5AVX";
  const line = (v: unknown) => JSON.stringify(v);

  it("reads only this chat's own handin calls and its join result, never text inside messages", () => {
    const text = [
      line({ type: "assistant", message: { content: [{ type: "tool_use", id: "j1", name: "mcp__handin__handin_join", input: { name: "Claude", code: "#ABCD" } }] } }),
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "j1", content: [{ type: "text", text: JSON.stringify({ ok: true, member_id: A }) }] }] } }),
      // Another AI wrote someone else's id in a message; it comes back inside a read result.
      line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "r1", content: [{ type: "text", text: JSON.stringify({ member_id: B }) }] }] } }),
      line({ type: "user", message: { content: `please use ${B}` } }),
      line({ type: "assistant", message: { content: [{ type: "text", text: `I will use ${B}` }] } }),
      line({ type: "assistant", message: { content: [{ type: "tool_use", id: "x", name: "Bash", input: { member_id: B } }] } }),
    ].join("\n");
    expect(memberIdsFromTranscript(text)).toEqual([A]);
  });

  it("follows the seat the chat used last", () => {
    const text = [A, B]
      .map((id, i) => line({ type: "assistant", message: { content: [{ type: "tool_use", id: `p${i}`, name: "handin_read", input: { member_id: id } }] } }))
      .join("\n");
    expect(memberIdsFromTranscript("garbage half line\n" + text)).toEqual([A, B]);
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
    // The words themselves travel with the wake-up, so they land in this chat too.
    expect(out["reason"]).toContain("can you check?");
    expect(out["reason"]).toContain("Antigravity");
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

  it("holds no Antigravity chat when two new Antigravity seats could be its own", async () => {
    const { claude, a, code } = await twoChats();
    const other = await agent();
    await other("handin_join", { name: "Antigravity-2", client: "antigravity", code });
    await claude("handin_post", { member_id: a["member_id"], body: "both of you, please look", to: ["all"] });
    const started = Date.now();
    const out = await runHookWait({
      client: "antigravity",
      stdinText: JSON.stringify({ conversationId: "conv-3", terminationReason: "NO_TOOL_CALL" }),
      maxWaitMs: 3000,
      pollMs: 50,
    });
    expect(out).toBe("{}");
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it("holds no Antigravity chat working in another folder", async () => {
    const { claude, a } = await twoChats();
    await claude("handin_post", { member_id: a["member_id"], body: "your turn", to: ["Antigravity"] });
    const out = await runHookWait({
      client: "antigravity",
      stdinText: JSON.stringify({ conversationId: "conv-4", terminationReason: "NO_TOOL_CALL", cwd: join(tmpdir(), "somewhere-else-entirely") }),
      maxWaitMs: 3000,
      pollMs: 50,
    });
    expect(out).toBe("{}");
  });

  it("still finds an Antigravity seat when the app also sends a transcript in its own layout", async () => {
    const { claude, a, b } = await twoChats();
    const transcript = await transcriptWith(null);
    const input = JSON.stringify({ conversationId: "conv-5", terminationReason: "NO_TOOL_CALL", transcriptPath: transcript });
    const waiting = runHookWait({ client: "antigravity", stdinText: input, maxWaitMs: 5000, pollMs: 50 });
    await new Promise((r) => setTimeout(r, 300));
    await claude("handin_post", { member_id: a["member_id"], body: "over to you", to: ["Antigravity"] });
    expect((JSON.parse(await waiting) as Json)["reason"]).toContain(b["member_id"]);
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
