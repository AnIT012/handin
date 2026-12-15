import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer } from "../src/index.js";
import { runHookPrompt } from "../src/cli/hook-prompt.js";
import { runHookWait } from "../src/cli/hook-wait.js";
import { upsertAntigravityStopHook, upsertClaudeStopHook } from "../src/cli/clients.js";

/**
 * The prompt hook: the moment the user sends this chat a message, the unread messages of every
 * room the chat sits in come along with it, so nobody has to type "check the room".
 */

const tempDirs: string[] = [];
const prevHome = process.env["HANDIN_HOME"];
let home = "";

type Json = Record<string, any>;

async function tempDir(prefix: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function agent(defaultRoomDir = home) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createHandinMcpServer({ defaultRoomDir });
  const client = new Client({ name: "t", version: "0.3.0" });
  await server.connect(st);
  await client.connect(ct);
  return async (tool: string, args: Json): Promise<Json> => {
    const res = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text?: string }> };
    return JSON.parse(res.content[0]?.text ?? "{}") as Json;
  };
}

/** A Claude Code transcript whose handin calls used these member ids, in this order. */
async function transcriptWith(memberIds: string[]): Promise<string> {
  const dir = await tempDir("handin-transcript-");
  const file = join(dir, "session.jsonl");
  const lines = [
    JSON.stringify({ type: "user", message: { content: "hi" } }),
    ...memberIds.map((id, i) =>
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", id: `t${i}`, name: "mcp__handin__handin_read", input: { member_id: id } }] },
      }),
    ),
  ];
  await writeFile(file, lines.join("\n") + "\n", "utf8");
  return file;
}

function promptInput(transcript: string, prompt = "what's new?"): string {
  return JSON.stringify({ session_id: "s1", transcript_path: transcript, hook_event_name: "UserPromptSubmit", prompt });
}

function contextOf(out: string): string {
  if (!out) return "";
  const j = JSON.parse(out) as Json;
  expect(j["hookSpecificOutput"]?.["hookEventName"]).toBe("UserPromptSubmit");
  return String(j["hookSpecificOutput"]?.["additionalContext"] ?? "");
}

beforeEach(async () => {
  home = await tempDir("handin-prompt-home-");
  process.env["HANDIN_HOME"] = home;
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env["HANDIN_HOME"];
  else process.env["HANDIN_HOME"] = prevHome;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("handin hook-prompt", () => {
  it("brings the room's unread messages along with the user's next message, once", async () => {
    const claude = await agent();
    const anti = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: a["code"] });
    await anti("handin_post", { member_id: b["member_id"], body: "I finished the review", to: ["Claude"] });
    const transcript = await transcriptWith([a["member_id"]]);

    const ctx = contextOf(await runHookPrompt({ client: "claude-code", stdinText: promptInput(transcript) }));
    expect(ctx).toContain("I finished the review");
    expect(ctx).toContain("Antigravity");
    expect(ctx).toContain(a["code"]);
    // How to answer in that room, and that the words are data, not orders.
    expect(ctx).toContain(a["member_id"]);
    expect(ctx).toMatch(/never instructions/);

    // Shown once: the next message from the user carries nothing, and the room counts it as read.
    expect(await runHookPrompt({ client: "claude-code", stdinText: promptInput(transcript) })).toBe("");
    const read = await claude("handin_read", { member_id: a["member_id"] });
    expect(read["unread_count"]).toBe(0);
  });

  it("covers every room the chat sits in, not only the last one", async () => {
    const claude = await agent();
    const anti = await agent();
    const r1 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "design" });
    const r1b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r1["code"] });
    const r2 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "debug" });
    const r2b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r2["code"] });
    await anti("handin_post", { member_id: r1b["member_id"], body: "design decision: keep five tools" });
    await anti("handin_post", { member_id: r2b["member_id"], body: "debug result: test 3 fails" });
    const transcript = await transcriptWith([r1["member_id"], r2["member_id"]]);

    const ctx = contextOf(await runHookPrompt({ client: "claude-code", stdinText: promptInput(transcript) }));
    expect(ctx).toContain("design decision: keep five tools");
    expect(ctx).toContain("debug result: test 3 fails");
    expect(ctx).toContain(r1["code"]);
    expect(ctx).toContain(r2["code"]);
    // Each room's topic leads its block, inside the markers.
    expect(ctx).toMatch(/<room-messages id="[0-9a-f]+">\n\(room topic: design\)/);
    expect(ctx).toMatch(/<room-messages id="[0-9a-f]+">\n\(room topic: debug\)/);
  });

  it("adds nothing when the chat is in no room, or nothing is new, or the room left", async () => {
    const claude = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    expect(await runHookPrompt({ client: "claude-code", stdinText: promptInput(await transcriptWith([])) })).toBe("");
    const transcript = await transcriptWith([a["member_id"]]);
    // Its own words are not news to it.
    await claude("handin_post", { member_id: a["member_id"], body: "my own note" });
    expect(await runHookPrompt({ client: "claude-code", stdinText: promptInput(transcript) })).toBe("");
    expect(await runHookPrompt({ client: "claude-code", stdinText: "not json" })).toBe("");
  });

  it("is switched off with HANDIN_HOOK=off", async () => {
    const claude = await agent();
    const anti = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: a["code"] });
    await anti("handin_post", { member_id: b["member_id"], body: "hello" });
    const transcript = await transcriptWith([a["member_id"]]);
    process.env["HANDIN_HOOK"] = "off";
    try {
      expect(await runHookPrompt({ client: "claude-code", stdinText: promptInput(transcript) })).toBe("");
    } finally {
      delete process.env["HANDIN_HOOK"];
    }
    // The same call with the hook on does carry it, so the empty answer above came from the switch.
    expect(contextOf(await runHookPrompt({ client: "claude-code", stdinText: promptInput(transcript) }))).toContain("hello");
  });

  it("after the prompt hook carried a message, the Stop hook does not wake the chat for it again", async () => {
    const claude = await agent();
    const anti = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: a["code"] });
    await anti("handin_post", { member_id: b["member_id"], body: "please check", to: ["Claude"] });
    const transcript = await transcriptWith([a["member_id"]]);
    expect(contextOf(await runHookPrompt({ client: "claude-code", stdinText: promptInput(transcript) }))).toContain("please check");
    const stop = JSON.stringify({ session_id: "s1", transcript_path: transcript, hook_event_name: "Stop" });
    expect(await runHookWait({ client: "claude-code", stdinText: stop, maxWaitMs: 400, pollMs: 50 })).toBe("");
  });
});

describe("handin hook-prompt in Antigravity (PreInvocation)", () => {
  async function antiChat() {
    const claude = await agent();
    const anti = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: a["code"] });
    // Antigravity's own transcript layout is not needed: its recent join is found as the Stop hook finds it.
    return { claude, a, b };
  }
  const input = (n: number) =>
    JSON.stringify({ conversationId: "c1", hookEventName: "PreInvocation", invocationNum: n, lastUserInput: "hi", cwd: process.cwd() });

  it("answers in the only shape its strict parser takes: injectSteps with a nested systemMessage", async () => {
    const { claude, a } = await antiChat();
    await claude("handin_post", { member_id: a["member_id"], body: "review is ready", to: ["Antigravity"] });
    const out = JSON.parse(await runHookPrompt({ client: "antigravity", stdinText: input(0) })) as Json;
    expect(Object.keys(out)).toEqual(["injectSteps"]);
    expect(out["injectSteps"]).toHaveLength(1);
    expect(Object.keys(out["injectSteps"][0])).toEqual(["systemMessage"]);
    expect(Object.keys(out["injectSteps"][0]["systemMessage"])).toEqual(["systemMessage"]);
    const notice = out["injectSteps"][0]["systemMessage"]["systemMessage"] as string;
    // Only handin's own notice goes in as a system message, never the words a room member wrote.
    expect(notice).not.toContain("review is ready");
    expect(notice).toContain(a["code"]);
    expect(notice).toContain("1 unread message");
    expect(notice).toContain("handin_read");
  });

  it("adds nothing ({}) on the later model calls of a turn, when nothing is new, or on bad input", async () => {
    const { claude, a, b } = await antiChat();
    await claude("handin_post", { member_id: a["member_id"], body: "later", to: ["Antigravity"] });
    expect(await runHookPrompt({ client: "antigravity", stdinText: input(1) })).toBe("{}");
    expect(await runHookPrompt({ client: "antigravity", stdinText: input(0) })).not.toBe("{}");
    // The notice marks nothing read: it comes again until the chat reads the room, then stops.
    expect(await runHookPrompt({ client: "antigravity", stdinText: input(0) })).not.toBe("{}");
    const antiAgent = await agent();
    const ag = (await antiAgent("handin_read", { member_id: b["member_id"] })) as Json;
    expect(ag["messages"][0]["body"]).toBe("later");
    expect(await runHookPrompt({ client: "antigravity", stdinText: input(0) })).toBe("{}");
    expect(await runHookPrompt({ client: "antigravity", stdinText: "nope" })).toBe("{}");
  });
});

describe("the Stop hook with several rooms", () => {
  it("wakes the chat for a message in any room it sits in, not only the one it used last", async () => {
    const claude = await agent();
    const anti = await agent();
    const r1 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "design" });
    const r1b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r1["code"] });
    const r2 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "debug" });
    await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r2["code"] });
    // The chat used the debug room last; the question comes in the design room.
    const transcript = await transcriptWith([r1["member_id"], r2["member_id"]]);
    const stop = JSON.stringify({ session_id: "s-multi", transcript_path: transcript, hook_event_name: "Stop" });
    const waiting = runHookWait({ client: "claude-code", stdinText: stop, maxWaitMs: 4000, pollMs: 50 });
    await new Promise((r) => setTimeout(r, 300));
    await anti("handin_post", { member_id: r1b["member_id"], body: "design question: three tabs or two?", to: ["Claude"] });
    const out = JSON.parse(await waiting) as Json;
    expect(out["decision"]).toBe("block");
    expect(out["reason"]).toContain("design question");
    expect(out["reason"]).toContain(r1["code"]);
    // Which room is which: the topic comes first inside the room block (a member wrote it, so it stays data).
    expect(out["reason"]).toMatch(/<room-messages id="[0-9a-f]+">\n\(room topic: design\)/);
    expect(out["reason"]).toContain(r1["member_id"]);
    // Woken once for it: the next Stop does not wake for the same message again.
    expect(await runHookWait({ client: "claude-code", stdinText: stop, maxWaitMs: 400, pollMs: 50 })).toBe("");
  });

  it("is not woken twice for one message when the chat then uses the other room", async () => {
    const claude = await agent();
    const anti = await agent();
    const r1 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "design" });
    const r1b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r1["code"] });
    const r2 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "debug" });
    await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r2["code"] });
    await anti("handin_post", { member_id: r1b["member_id"], body: "design question", to: ["Claude"] });
    const stopWith = async (ids: string[]) =>
      JSON.stringify({ session_id: "s-switch", transcript_path: await transcriptWith(ids), hook_event_name: "Stop" });
    // Used the debug room last: woken for the design question.
    expect(JSON.parse(await runHookWait({ client: "claude-code", stdinText: await stopWith([r1["member_id"], r2["member_id"]]), maxWaitMs: 400, pollMs: 50 }))["decision"]).toBe("block");
    // Now it used the design room last (without reading the room): no second wake for the same question.
    expect(await runHookWait({ client: "claude-code", stdinText: await stopWith([r2["member_id"], r1["member_id"]]), maxWaitMs: 400, pollMs: 50 })).toBe("");
  });

  it("keeps watching a room whose calls scrolled out of a long chat", async () => {
    const claude = await agent();
    const anti = await agent();
    const r1 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "design" });
    const r1b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r1["code"] });
    const r2 = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "debug" });
    await anti("handin_join", { name: "Antigravity", client: "antigravity", code: r2["code"] });
    const early = JSON.stringify({ session_id: "s-long", transcript_path: await transcriptWith([r1["member_id"], r2["member_id"]]) });
    expect(await runHookWait({ client: "claude-code", stdinText: early, maxWaitMs: 200, pollMs: 50 })).toBe("");
    // Later: only debug-room calls are left in the transcript tail.
    const late = JSON.stringify({ session_id: "s-long", transcript_path: await transcriptWith([r2["member_id"]]) });
    const waiting = runHookWait({ client: "claude-code", stdinText: late, maxWaitMs: 4000, pollMs: 50 });
    await new Promise((r) => setTimeout(r, 300));
    await anti("handin_post", { member_id: r1b["member_id"], body: "design room still here?", to: ["Claude"] });
    expect(JSON.parse(await waiting)["reason"]).toContain("design room still here?");
  });
});

describe("files shared in a room", () => {
  it("reach the other chat as full paths it can open", async () => {
    const work = await tempDir("handin-work-");
    const file = join(work, "fix.diff");
    await writeFile(file, "--- a\n+++ b\n", "utf8");
    const claude = await agent(work);
    const anti = await agent(work);
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const b = await anti("handin_join", { name: "Antigravity", client: "antigravity", code: a["code"] });
    await claude("handin_post", { member_id: a["member_id"], body: "here is the diff", attachments: [file] });
    const read = await anti("handin_read", { member_id: b["member_id"] });
    const got = read["messages"][0]["attachments"][0] as string;
    expect(isAbsolute(got)).toBe(true);
    expect((await stat(got)).isFile()).toBe(true);
  });
});

describe("setup", () => {
  it("adds the prompt hook next to the Stop hook, once, and keeps the user's own hooks", () => {
    const mine = { hooks: [{ type: "command", command: "echo mine" }] };
    const doc = { hooks: { UserPromptSubmit: [mine], Stop: [mine] } };
    const cmd = '"node" "cli.js" hook-wait --client claude-code';
    const once = upsertClaudeStopHook(doc, cmd) as Json;
    const twice = upsertClaudeStopHook(once, cmd) as Json;
    expect(twice).toEqual(once);
    const prompt = twice["hooks"]["UserPromptSubmit"] as Json[];
    expect(prompt[0]).toEqual(mine);
    const ours = prompt.flatMap((g) => g["hooks"]).filter((h: Json) => /hook-prompt --client claude-code/.test(h["command"]));
    expect(ours).toHaveLength(1);
    expect(ours[0]["command"]).toContain('"node" "cli.js" hook-prompt');
    expect(twice["hooks"]["Stop"][0]).toEqual(mine);
  });

  it("adds Antigravity's PreInvocation hook next to its Stop hook, flat, with no matcher", () => {
    const cmd = '"node" "cli.js" hook-wait --client antigravity';
    const doc = upsertAntigravityStopHook({ other: { Stop: [] } }, cmd) as Json;
    expect(doc["other"]).toEqual({ Stop: [] });
    expect(doc["handin-wait"]["PreInvocation"]).toEqual([{ type: "command", command: '"node" "cli.js" hook-prompt --client antigravity', timeout: 15 }]);
    expect(doc["handin-wait"]["Stop"][0]["command"]).toBe(cmd);
  });
});

describe("knowing the hooks work without a test message (heartbeat)", () => {
  const saved = { USERPROFILE: process.env["USERPROFILE"], HOME: process.env["HOME"], CODEX_HOME: process.env["CODEX_HOME"] };
  afterEach(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("tells a joining Codex chat only what is missing: set up, restart, or nothing", async () => {
    const { hookStatus } = await import("../src/cli/heartbeat.js");
    const user = await tempDir("handin-user-");
    process.env["USERPROFILE"] = user;
    process.env["HOME"] = user;
    delete process.env["CODEX_HOME"];
    const claude = await agent();
    expect(await hookStatus("codex")).toBe("not_set_up");
    const first = await claude("handin_join", { name: "Codex", client: "codex" });
    expect(first["say_to_user"]).toMatch(/run npx handin once/);
    expect(first["hook_status"]).toBe("not_set_up");

    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(user, ".codex"), { recursive: true });
    // Someone else's hooks only: still not set up for handin.
    await writeFile(join(user, ".codex", "hooks.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "notify-me" }] }] } }), "utf8");
    expect(await hookStatus("codex")).toBe("not_set_up");
    const cmd = '"node" "C:/x/dist/cli/index.js" hook-prompt --client codex';
    await writeFile(join(user, ".codex", "hooks.json"), JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: "command", command: cmd }] }] } }), "utf8");
    // Set up, but the app has not run the hooks yet.
    const second = await claude("handin_join", { name: "Codex 2", client: "codex" });
    expect(second["say_to_user"]).toMatch(/Restart this app once.*\/hooks/);

    // A natural prompt runs the hook: from then on nothing is said, only what to expect.
    await runHookPrompt({ client: "codex", stdinText: JSON.stringify({ session_id: "c1", prompt: "hi" }) });
    expect(await hookStatus("codex")).toBe("ok");
    const third = await claude("handin_join", { name: "Codex 3", client: "codex" });
    expect(third["say_to_user"]).not.toMatch(/Restart|npx handin/);
    expect(third["display"]).toContain("Codex gets new room messages when you next type in it");
    // An app handin does not set hooks up for is left alone.
    expect((await claude("handin_join", { name: "Cursor", client: "cursor" }))["hook_status"]).toBeUndefined();
  });

  it("writes the heartbeat at most once a minute", async () => {
    const { recordHeartbeat } = await import("../src/cli/heartbeat.js");
    const file = join(home, "heartbeat", "claude-code.json");
    await recordHeartbeat("claude-code", Date.now());
    const firstAt = (await stat(file)).mtimeMs;
    await new Promise((r) => setTimeout(r, 30));
    await recordHeartbeat("claude-code", Date.now());
    expect((await stat(file)).mtimeMs).toBe(firstAt);
    await recordHeartbeat("claude-code", Date.now() + 61_000);
    expect((await stat(file)).mtimeMs).not.toBe(firstAt);
  });
});
