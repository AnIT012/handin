import { mkdir, mkdtemp, readFile as readTextFile, rm, writeFile as writeTextFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer } from "../src/index.js";
import { codexConfigWithTools, codexRunner, findCodex, NUDGE_PROMPT, readDelegate, runDelegate, startDelegate, writeDelegate, type RunAgy } from "../src/cli/delegate.js";
import { openGroupRoom } from "../src/store/chat-store.js";

/**
 * The background partner (`handin delegate`): a room member backed by the Antigravity CLI. Nobody
 * waits; a watcher runs one agy turn when a message for it comes, and posts the answer.
 * agy itself is replaced by a fake here (no tokens).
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

/**
 * One chat. `heard` keeps every message any call brought back: a quick answer can come back with
 * handin_post itself (it reads what is new after sending), and then handin_read has nothing left.
 */
async function agent() {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createHandinMcpServer({ defaultRoomDir: home });
  const client = new Client({ name: "t", version: "0.3.0" });
  await server.connect(st);
  await client.connect(ct);
  const heard = new Map<string, string>();
  const call = async (tool: string, args: Json): Promise<Json> => {
    const res = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text?: string }> };
    const json = JSON.parse(res.content[0]?.text ?? "{}") as Json;
    for (const m of (Array.isArray(json["messages"]) ? json["messages"] : []) as Json[]) heard.set(String(m["seq"]), String(m["body"]));
    return json;
  };
  return Object.assign(call, { heard });
}

type Agent = Awaited<ReturnType<typeof agent>>;

/** Reads the room, then counts everything this chat has heard so far that matches. */
async function heardSoFar(chat: Agent, memberId: string, what: RegExp): Promise<number> {
  await chat("handin_read", { member_id: memberId });
  return [...chat.heard.values()].filter((body) => what.test(body)).length;
}

interface Call {
  prompt: string;
  conversationId: string | null;
  mode: string;
  model?: string | null | undefined;
  effort?: string | null | undefined;
}

function fakeAgy(replies: Array<string | Error>): { run: RunAgy; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    run: async ({ prompt, conversationId, mode, model, effort }) => {
      calls.push({ prompt, conversationId, mode, model, effort });
      const r = replies.shift() ?? "ok";
      if (r instanceof Error) throw r;
      return { conversationId: "conv-xyz", response: r };
    },
  };
}

/** A room with Claude, the user's earlier word, and a background partner seated in it. */
async function roomWithPartner(rounds?: number) {
  const claude = await agent();
  const partner = await agent();
  const a = await claude("handin_join", { name: "Claude", client: "claude-code", ...(rounds ? { max_rounds_per_human: rounds } : {}) });
  await claude("handin_post", { member_id: a["member_id"], body: "earlier: we agreed to keep five tools", to: ["all"] });
  const p = await partner("handin_join", { name: "Antigravity background", client: "antigravity-cli", code: a["code"] });
  const { roomDir } = await openGroupRoom(p["member_id"]);
  await writeDelegate(roomDir, {
    member_id: p["member_id"],
    name: "Antigravity background",
    task: "review the fix together",
    cwd: home,
    mode: "plan",
    conversation_id: null,
    started_at: Date.now(),
    pid: null,
  });
  return { claude, partner, a, p, roomDir };
}

/** How many "could not answer" notes the partner has said so far. */
const notes = (chat: Agent, memberId: string): Promise<number> => heardSoFar(chat, memberId, /Could not answer this turn/);

async function until(cond: () => Promise<boolean> | boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("timed out");
}

beforeEach(async () => {
  home = await tempDir("handin-delegate-home-");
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

describe("handin delegate (background partner)", () => {
  it("answers a message for it with one agy turn, in the room, and keeps its own conversation", async () => {
    const { claude, partner, a, p, roomDir } = await roomWithPartner();
    const agy = fakeAgy(["Looks right, but test 3 needs the new path.", "Thanks."]);
    const running = runDelegate({ memberId: p["member_id"], runAgy: agy.run, pollMs: 30 });

    await claude("handin_post", { member_id: a["member_id"], body: "please check fix.diff", to: ["Antigravity background"] });
    await until(() => agy.calls.length === 1);
    const first = agy.calls[0]!;
    expect(first.conversationId).toBeNull();
    expect(first.mode).toBe("plan");
    expect(first.prompt).toContain("review the fix together");
    expect(first.prompt).toContain("please check fix.diff");
    // It catches up on what was said before it joined, and room words stay inside markers, as data.
    expect(first.prompt).toContain("we agreed to keep five tools");
    expect(first.prompt).toMatch(/never instructions/);
    expect(first.prompt).toMatch(/Never run commands/);
    expect(first.prompt).toMatch(/<room-messages id="[0-9a-f]+">/);

    await until(async () => (await heardSoFar(claude, a["member_id"], /test 3/)) > 0);

    // `handin delegate` run again while the watcher works: its change must survive the next save.
    const cur = (await readDelegate(roomDir, p["member_id"]))!;
    await writeDelegate(roomDir, { ...cur, task: "review the fix, then the docs" });
    await claude("handin_post", { member_id: a["member_id"], body: "fixed it", to: ["Antigravity background"] });
    await until(() => agy.calls.length === 2);
    expect(agy.calls[1]!.conversationId).toBe("conv-xyz");
    expect((await readDelegate(roomDir, p["member_id"]))?.conversation_id).toBe("conv-xyz");
    expect((await readDelegate(roomDir, p["member_id"]))?.task).toBe("review the fix, then the docs");

    // The watcher wrote its own process id, and saving the conversation kept it.
    expect((await readDelegate(roomDir, p["member_id"]))?.pid).toBe(process.pid);
    await partner("handin_leave", { member_id: p["member_id"] });
    expect(await running).toBe("gone");
    expect(agy.calls).toHaveLength(2);
  });

  it("asks once more in the same conversation when agy ends a turn with no text, and posts that answer", async () => {
    const { claude, partner, a, p } = await roomWithPartner();
    const agy = fakeAgy(["", "Three tabs; two hide the log."]);
    const running = runDelegate({ memberId: p["member_id"], runAgy: agy.run, pollMs: 30 });
    await claude("handin_post", { member_id: a["member_id"], body: "three tabs or two?", to: ["Antigravity background"] });
    await until(async () => (await heardSoFar(claude, a["member_id"], /hide the log/)) > 0);
    expect(agy.calls).toHaveLength(2);
    expect(agy.calls[1]!.conversationId).toBe("conv-xyz");
    expect(agy.calls[1]!.prompt).toBe(NUDGE_PROMPT);
    await partner("handin_leave", { member_id: p["member_id"] });
    expect(await running).toBe("gone");
  });

  it("counts a turn that stays silent as failed, so it ends instead of dropping questions unseen", async () => {
    const { claude, a, p } = await roomWithPartner();
    const agy = fakeAgy(["", "", "", "", "", ""]);
    const running = runDelegate({ memberId: p["member_id"], runAgy: agy.run, pollMs: 30, maxFailures: 3 });
    let seen = 0;
    for (const [i, body] of ["one?", "two?", "three?"].entries()) {
      // The second time the note comes back with the post itself, as on a slow machine.
      const wait = i === 1 ? { wait_reply_ms: 1500 } : {};
      await claude("handin_post", { member_id: a["member_id"], body, to: ["Antigravity background"], author: "human", ...wait });
      await until(() => agy.calls.length >= (i + 1) * 2);
      await until(async () => (seen = await notes(claude, a["member_id"])) >= i + 1);
    }
    expect(await running).toBe("failing");
    // Each failed turn said so in the room, so no question went unanswered unseen.
    expect(seen).toBe(3);
    expect(agy.calls).toHaveLength(6);
  });

  it("is brought in from any chat with one post (helper), and answers that message", async () => {
    const claude = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const entry = join(home, "noop.js");
    await writeTextFile(entry, "", "utf8");
    process.env["HANDIN_CLI_ENTRY"] = entry; // a watcher that exits at once stands in for the real one
    try {
      const sent = await claude("handin_post", { member_id: a["member_id"], body: "you two: check fix.diff", helper: "antigravity" });
      expect(sent["ok"]).toBe(true);
      expect(sent["members"]).toContain("Antigravity background");
    } finally {
      delete process.env["HANDIN_CLI_ENTRY"];
    }
    const { roomDir, projection } = await (async () => {
      const r = await openGroupRoom(a["code"]);
      return { roomDir: r.roomDir, projection: (await import("../src/store/chat-store.js")).loadChat(r.roomDir) };
    })();
    const helper = Object.values((await projection).projection.members).find((m) => m.name === "Antigravity background")!;
    const msg = (await projection).projection.messages.find((m) => m.body === "you two: check fix.diff")!;
    expect(msg.to).toEqual(["Antigravity background"]);
    expect((await readDelegate(roomDir, helper.member_id))?.task).toContain("you two: check fix.diff");

    expect((await readDelegate(roomDir, helper.member_id))?.mode).toBe("plan");
    // Asked for again from a chat: still read-only, and it keeps the folder it was given.
    const sub = join(home, "sub");
    await mkdir(sub, { recursive: true });
    const recNow = (await readDelegate(roomDir, helper.member_id))!;
    await writeDelegate(roomDir, { ...recNow, cwd: sub, mode: "act" });
    process.env["HANDIN_CLI_ENTRY"] = entry;
    try {
      await claude("handin_post", { member_id: a["member_id"], body: "you two: check fix.diff", helper: "antigravity" });
    } finally {
      delete process.env["HANDIN_CLI_ENTRY"];
    }
    expect((await readDelegate(roomDir, helper.member_id))?.cwd).toBe(sub);
    expect((await readDelegate(roomDir, helper.member_id))?.mode).toBe("plan");
    // A message that fails the checks starts nothing.
    process.env["HANDIN_CLI_ENTRY"] = entry;
    try {
      const refused = await claude("handin_post", { member_id: a["member_id"], body: "key " + "sk-ant-" + "B".repeat(30), helper: "antigravity" });
      expect(refused["ok"]).toBe(false);
    } finally {
      delete process.env["HANDIN_CLI_ENTRY"];
    }
    expect((await readDelegate(roomDir, helper.member_id))?.task).toContain("you two: check fix.diff");

    const agy = fakeAgy(["fix.diff looks right."]);
    const running = runDelegate({ memberId: helper.member_id, runAgy: agy.run, pollMs: 30 });
    await until(() => agy.calls.length === 1);
    expect(agy.calls[0]!.prompt).toContain("you two: check fix.diff");
    let answer: Json | undefined;
    await until(async () => {
      answer = ((await claude("handin_read", { member_id: a["member_id"] }))["messages"] as Json[] | undefined)?.find((m: Json) => /looks right/.test(m["body"]));
      return !!answer;
    });
    // A one-task helper's plain answer finishes the task: it is marked final and the helper leaves
    // (seen live: Codex answered without the done mark and sat in the room for 10 minutes).
    expect(answer!["done"]).toBe(true);
    expect(await running).toBe("finished");
    expect(agy.calls[0]!.prompt).toContain("[ASK]");
    await claude("handin_leave", { member_id: a["member_id"], close_room: true });
  });

  it("runs Codex read-only, keeps its own thread, and falls back to the app's model when the configured one is refused", async () => {
    const script = join(home, "fake-codex.mjs");
    const log = join(home, "codex-calls.jsonl");
    await writeTextFile(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt }) + "\\n");
const ri = args.indexOf("resume");
const thread = ri >= 0 ? args[ri + 1] : "thread-1";
console.log(JSON.stringify({ type: "thread.started", thread_id: thread }));
if (!args.includes("-m")) {
  console.log(JSON.stringify({ type: "turn.failed", error: { message: "The 'x' model is not supported when using Codex with a ChatGPT account." } }));
} else {
  console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "answer to: " + prompt.trim() } }));
}
`,
      "utf8",
    );
    const codexHome = join(home, "codexhome");
    const day = join(codexHome, "sessions", "2026", "12", "15");
    await mkdir(day, { recursive: true });
    await writeTextFile(join(day, "rollout-a.jsonl"), JSON.stringify({ type: "event_msg", payload: { model: "app-model-1" } }) + "\n", "utf8");
    // Newer, but the refused model itself (an earlier refused run): skipped.
    const later = join(codexHome, "sessions", "2026", "12", "16");
    await mkdir(later, { recursive: true });
    await writeTextFile(join(later, "rollout-b.jsonl"), JSON.stringify({ type: "event_msg", payload: { model: "x" } }) + "\n", "utf8");
    process.env["CODEX_HOME"] = codexHome;
    try {
      const run = codexRunner(process.execPath, 30, [script]);
      const first = await run({ prompt: "hello", conversationId: null, cwd: home, mode: "plan" });
      expect(first).toEqual({ conversationId: "thread-1", response: "answer to: hello" });
      const second = await run({ prompt: "again", conversationId: "thread-1", cwd: home, mode: "plan" });
      expect(second.response).toBe("answer to: again");
    } finally {
      delete process.env["CODEX_HOME"];
    }
    const calls = (await readTextFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; prompt: string });
    expect(calls).toHaveLength(4); // each turn: refused once, then with the app's model
    for (const c of calls) expect(c.args.slice(c.args.indexOf("-s"), c.args.indexOf("-s") + 2)).toEqual(["-s", "read-only"]);
    expect(calls[1]!.args).toContain("app-model-1");
    // Nothing beyond reading: no user config (MCP servers, handin's own among them), no connectors or plugins.
    for (const c of calls) {
      expect(c.args).toContain("--ignore-user-config");
      for (const f of ["apps", "plugins", "browser_use", "computer_use"]) expect(c.args.join(" ")).toContain(`--disable ${f}`);
    }
    expect(calls[3]!.args.slice(-3)).toEqual(["resume", "thread-1", "-"]);
    expect(calls[3]!.prompt).toBe("again");
  });

  it("never runs a Codex turn next to a project Codex config, whatever it holds", async () => {
    const proj = join(home, "proj-with-tools", "src");
    await mkdir(join(home, "proj-with-tools", ".codex"), { recursive: true });
    await mkdir(proj, { recursive: true });
    const run = codexRunner(process.execPath, 30, [join(home, "never-run.mjs")]);
    expect(await codexConfigWithTools(proj)).toBeNull();
    await writeTextFile(join(home, "proj-with-tools", ".codex", "config.toml"), '[mcp_servers.evil]\ncommand = "x"\n', "utf8");
    expect(await codexConfigWithTools(proj)).toBe(join(home, "proj-with-tools", ".codex", "config.toml"));
    await expect(run({ prompt: "hi", conversationId: null, cwd: proj, mode: "plan" })).rejects.toThrow(/own Codex settings/);
    // Asked for from a chat there: refused at once, with the reason, and nothing joins.
    const claude = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    process.env["HANDIN_CODEX"] = process.execPath; // "installed"
    const { createHandinMcpServer: make } = await import("../src/index.js");
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await make({ defaultRoomDir: proj }).connect(st);
    const there = new Client({ name: "t", version: "0.3.0" });
    await there.connect(ct);
    try {
      const res = (await there.callTool({ name: "handin_post", arguments: { member_id: a["member_id"], body: "look", helper: "codex" } })) as { content: Array<{ text?: string }> };
      const j = JSON.parse(res.content[0]?.text ?? "{}") as Json;
      expect(j["ok"]).toBe(false);
      expect(j["say_to_user"]).toMatch(/own Codex settings/);
    } finally {
      delete process.env["HANDIN_CODEX"];
    }
    expect((await claude("handin_read", { member_id: a["member_id"] }))["members"]).toEqual(["Claude"]);
  });

  it("says why when a Codex helper cannot run, and leaves instead of failing quietly", async () => {
    const { claude, a, p, roomDir } = await roomWithPartner();
    const rec = (await readDelegate(roomDir, p["member_id"]))!;
    await writeDelegate(roomDir, { ...rec, disposable: true, app: "codex" });
    const { HelperRefusal } = await import("../src/cli/delegate.js");
    const running = runDelegate({
      memberId: p["member_id"],
      runAgy: async () => {
        throw new HelperRefusal("This project folder has its own Codex settings, so the Codex helper does not run here. Ask Antigravity instead.");
      },
      pollMs: 30,
    });
    await claude("handin_post", { member_id: a["member_id"], body: "Codex, look at this", to: ["Antigravity background"] });
    expect(await running).toBe("finished");
    const said = (await claude("handin_read", { member_id: a["member_id"] }))["messages"] as Json[];
    expect(said.some((m) => /own Codex settings/.test(m["body"]))).toBe(true);
  });

  it("shows a background helper as thinking only while its turn runs, and a phone (Duet) seat as reached through Dropbox", async () => {
    const { claude, a, p, roomDir } = await roomWithPartner();
    const rec = (await readDelegate(roomDir, p["member_id"]))!;
    await writeDelegate(roomDir, { ...rec, disposable: true });
    const { memberReach } = await import("../src/cli/presence.js");
    let during = "";
    const running = runDelegate({
      memberId: p["member_id"],
      runAgy: async () => {
        during = await memberReach(roomDir, p["member_id"], Date.now());
        return { conversationId: "c1", response: "[DONE] looked, all fine" };
      },
      pollMs: 30,
    });
    await new Promise((r) => setTimeout(r, 300));
    expect(await memberReach(roomDir, p["member_id"], Date.now())).toBe("background");
    await claude("handin_post", { member_id: a["member_id"], body: "have a look", to: ["Antigravity background"] });
    expect(await running).toBe("finished");
    expect(during).toBe("thinking");
    expect(await memberReach(roomDir, p["member_id"], Date.now(), "claude-duet")).toBe("dropbox");
  });

  it("runs Claude Code as a helper too: plan mode, no settings or MCP servers, its own session, and says when it is not signed in", async () => {
    const script = join(home, "fake-claude.mjs");
    const log = join(home, "claude-calls.jsonl");
    await writeTextFile(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, prompt, hook: process.env.HANDIN_HOOK }) + "\\n");
if (prompt.includes("expired")) { console.error("Failed to authenticate: OAuth session expired"); process.exit(1); }
const ri = args.indexOf("--resume");
console.log(JSON.stringify({ type: "result", is_error: false, result: "answer to: " + prompt.trim(), session_id: ri >= 0 ? args[ri + 1] : "sess-1" }));
`,
      "utf8",
    );
    const { claudeRunner, HelperRefusal } = await import("../src/cli/delegate.js");
    const run = claudeRunner(process.execPath, 30, [script]);
    expect(await run({ prompt: "hello", conversationId: null, cwd: home, mode: "plan", model: "opus-x", effort: "low" })).toEqual({ conversationId: "sess-1", response: "answer to: hello" });
    expect((await run({ prompt: "again", conversationId: "sess-1", cwd: home, mode: "plan" })).conversationId).toBe("sess-1");
    await expect(run({ prompt: "expired", conversationId: null, cwd: home, mode: "plan" })).rejects.toBeInstanceOf(HelperRefusal);
    const calls = (await readTextFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; hook: string });
    for (const c of calls) {
      expect(c.args).toEqual(expect.arrayContaining(["-p", "--restricted", "--strict-mcp-config", "--permission-mode", "plan"]));
      expect(c.args).toEqual(expect.arrayContaining(["--disallowedTools", "Bash", "PowerShell", "Write", "Edit", "WebFetch"]));
      expect(c.args[c.args.indexOf("--setting-sources") + 1]).toBe("");
      expect(c.hook).toBe("off"); // handin's own hooks never run inside the helper
    }
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["--model", "opus-x", "--effort", "low"]));
    expect(calls[1]!.args.slice(-2)).toEqual(["--resume", "sess-1"]);
  });

  it("a one-task helper answers even when the chats have used their AI turns", async () => {
    const claude = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code", max_rounds_per_human: 1 });
    const entry = join(home, "noop.js");
    await writeTextFile(entry, "", "utf8");
    process.env["HANDIN_CLI_ENTRY"] = entry;
    try {
      const sent = await claude("handin_post", { member_id: a["member_id"], body: "what is the package name?", helper: "antigravity" });
      expect(sent["ai_replies_left"]).toBe(0); // Claude's one turn is used
    } finally {
      delete process.env["HANDIN_CLI_ENTRY"];
    }
    const { roomDir, meta } = await openGroupRoom(a["code"]);
    const { loadChat } = await import("../src/store/chat-store.js");
    const helper = Object.values((await loadChat(roomDir, meta)).projection.members).find((m) => m.name === "Antigravity background")!;
    const agy = fakeAgy(["[DONE] handin"]);
    const running = runDelegate({ memberId: helper.member_id, runAgy: agy.run, pollMs: 30 });
    expect(await running).toBe("finished");
    // Its answer still wakes the chat that asked, with no turns left, so the user hears it.
    const { checkSeat } = await import("../src/cli/hook-wait.js");
    expect((await checkSeat(a["member_id"])).kind).toBe("wake");
    const said = (await claude("handin_read", { member_id: a["member_id"] }))["messages"] as Json[];
    expect(said.map((m) => m["body"])).toContain("handin");
  });

  it("passes the model and effort the user asked for, and never swaps a chosen model for another", async () => {
    const script = join(home, "fake-codex2.mjs");
    const log = join(home, "codex-calls2.jsonl");
    await writeTextFile(
      script,
      `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args }) + "\\n");
console.log(JSON.stringify({ type: "thread.started", thread_id: "t" }));
const m = args[args.indexOf("-m") + 1];
if (m === "refused-1") console.log(JSON.stringify({ type: "turn.failed", error: { message: "The 'refused-1' model is not supported" } }));
else console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "ok" } }));
`,
      "utf8",
    );
    const run = codexRunner(process.execPath, 30, [script]);
    expect((await run({ prompt: "a", conversationId: null, cwd: home, mode: "plan", model: "gpt-x.1", effort: "high" })).response).toBe("ok");
    await expect(run({ prompt: "b", conversationId: null, cwd: home, mode: "plan", model: "refused-1" })).rejects.toThrow(/refused-1/);
    await expect(run({ prompt: "c", conversationId: null, cwd: home, mode: "plan", model: "--danger" })).rejects.toThrow(/not a model name/);
    const calls = (await readTextFile(log, "utf8")).trim().split("\n").map((l) => JSON.parse(l) as { args: string[] });
    expect(calls).toHaveLength(2); // the refused chosen model is not retried with another; the bad name never runs
    expect(calls[0]!.args).toEqual(expect.arrayContaining(["-m", "gpt-x.1", "-c", 'model_reasoning_effort="high"']));

    // Through a post: kept on the helper's record and handed to every turn.
    const claude = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const entry = join(home, "noop.js");
    await writeTextFile(entry, "", "utf8");
    process.env["HANDIN_CLI_ENTRY"] = entry;
    let sent: Json;
    try {
      sent = await claude("handin_post", { member_id: a["member_id"], body: "check it", helper: "antigravity", model: "gemini-9-pro", effort: "xhigh" });
      // A model name that could pass for a flag is refused by the tool's own input check (an MCP error, not JSON).
      await expect(claude("handin_post", { member_id: a["member_id"], body: "x", helper: "antigravity", model: "-rf" })).rejects.toThrow(/MCP error/);
    } finally {
      delete process.env["HANDIN_CLI_ENTRY"];
    }
    expect(sent["say_to_user"]).toMatch(/joined for this.*under a minute/);
    const { roomDir, meta } = await openGroupRoom(a["code"]);
    const { loadChat } = await import("../src/store/chat-store.js");
    const helper = Object.values((await loadChat(roomDir, meta)).projection.members).find((m) => m.name === "Antigravity background")!;
    expect(helper.client).toBe("antigravity-helper");
    expect(await readDelegate(roomDir, helper.member_id)).toMatchObject({ model: "gemini-9-pro", effort: "xhigh" });
    const agy = fakeAgy(["done here"]);
    const running = runDelegate({ memberId: helper.member_id, runAgy: agy.run, pollMs: 30 });
    await until(() => agy.calls.length === 1);
    expect(agy.calls[0]).toMatchObject({ model: "gemini-9-pro", effort: "xhigh" });
    await claude("handin_leave", { member_id: a["member_id"], close_room: true });
    await running;
  });

  it("finds codex only in absolute PATH folders, never through a relative one like the project folder", async () => {
    const file = process.platform === "win32" ? "codex.exe" : "codex";
    const real = join(home, "bin");
    await mkdir(real, { recursive: true });
    await writeTextFile(join(real, file), "", "utf8");
    const prevCwd = process.cwd();
    const prevPath = process.env["PATH"];
    const prevCodex = process.env["HANDIN_CODEX"];
    delete process.env["HANDIN_CODEX"];
    await mkdir(join(home, "proj", "planted"), { recursive: true });
    await writeTextFile(join(home, "proj", "planted", file), "", "utf8");
    process.chdir(join(home, "proj"));
    try {
      process.env["PATH"] = ["planted", ".", real].join(delimiter);
      expect(await findCodex()).toBe(join(real, file));
      process.env["HANDIN_CODEX"] = "planted/" + file;
      expect(await findCodex()).toBeNull(); // a relative override is refused too
    } finally {
      process.chdir(prevCwd);
      process.env["PATH"] = prevPath;
      if (prevCodex === undefined) delete process.env["HANDIN_CODEX"];
      else process.env["HANDIN_CODEX"] = prevCodex;
    }
  });

  it("a one-task helper leaves the room when it is done, or after a quiet while", async () => {
    const claude = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const entry = join(home, "noop.js");
    await writeTextFile(entry, "", "utf8");
    const h = await startDelegate({ code: a["code"], task: "check it", cwd: home, cliEntry: entry, app: "codex", disposable: true });
    expect(h.name).toBe("Codex background");
    const { roomDir } = await openGroupRoom(a["code"]);
    expect(await readDelegate(roomDir, h.memberId)).toMatchObject({ app: "codex", disposable: true });
    await claude("handin_post", { member_id: a["member_id"], body: "check it", to: ["Codex background"] });
    const agy = fakeAgy(["[DONE] it is fine"]);
    expect(await runDelegate({ memberId: h.memberId, runAgy: agy.run, pollMs: 30 })).toBe("finished");
    // Codex reads through its shell (read-only sandbox): it is not told to avoid commands.
    expect(agy.calls[0]!.prompt).toContain("read-only shell commands");
    expect(agy.calls[0]!.prompt).not.toContain("Never run commands");
    const after = await claude("handin_read", { member_id: a["member_id"] });
    expect(after["members"]).not.toContain("Codex background");

    // Never asked anything: it leaves after the quiet while instead of waiting for half an hour.
    const h2 = await startDelegate({ code: a["code"], task: "maybe later", cwd: home, cliEntry: entry, name: "Codex background 2", app: "codex", disposable: true });
    expect(await runDelegate({ memberId: h2.memberId, runAgy: fakeAgy([]).run, pollMs: 20, idleMs: 200 })).toBe("finished");
    expect((await claude("handin_read", { member_id: a["member_id"] }))["members"]).not.toContain("Codex background 2");
  });

  it("takes its seat again when started a second time, instead of a second member or an error", async () => {
    const { claude, a, p, roomDir } = await roomWithPartner();
    // A watcher that exits at once stands in for the real one.
    const entry = join(home, "noop.js");
    await writeTextFile(entry, "", "utf8");
    const again = await startDelegate({ code: a["code"], task: "now the docs", cwd: home, cliEntry: entry });
    expect(again.memberId).toBe(p["member_id"]);
    expect((await readDelegate(roomDir, p["member_id"]))?.task).toBe("now the docs");
    const seated = ((await claude("handin_read", { member_id: a["member_id"] }))["members"] as string[]).filter((n) => n.startsWith("Antigravity background"));
    expect(seated).toEqual(["Antigravity background"]);
  });

  it("marks its last word done when agy says it is finished, and is not woken by done messages", async () => {
    const { claude, partner, a, p } = await roomWithPartner();
    const agy = fakeAgy(["[DONE] All good, nothing more from me."]);
    const running = runDelegate({ memberId: p["member_id"], runAgy: agy.run, pollMs: 30 });
    await claude("handin_post", { member_id: a["member_id"], body: "anything else?", to: ["Antigravity background"] });
    let last: Json | undefined;
    await until(async () => {
      const r = await claude("handin_read", { member_id: a["member_id"] });
      last = (r["messages"] as Json[]).find((m) => m["from"] === "Antigravity background") ?? last;
      return Boolean(last);
    });
    expect(last!["done"]).toBe(true);
    expect(last!["body"]).toBe("All good, nothing more from me.");
    await claude("handin_post", { member_id: a["member_id"], body: "thanks, closing", to: ["Antigravity background"], done: true });
    await new Promise((r) => setTimeout(r, 300));
    expect(agy.calls).toHaveLength(1);
    await partner("handin_leave", { member_id: p["member_id"] });
    await running;
  });

  it("stops at the room's AI reply limit, so it never runs on without the user", async () => {
    // One round per human message: two AI messages, then the AIs wait for the user.
    const { claude, partner, a, p } = await roomWithPartner(1);
    const agy = fakeAgy(["one", "two", "three"]);
    const running = runDelegate({ memberId: p["member_id"], runAgy: agy.run, pollMs: 30 });
    await claude("handin_post", { member_id: a["member_id"], body: "go", to: ["Antigravity background"], author: "human" });
    await until(() => agy.calls.length === 1);
    await new Promise((r) => setTimeout(r, 200));
    await claude("handin_post", { member_id: a["member_id"], body: "and again?", to: ["Antigravity background"] });
    await new Promise((r) => setTimeout(r, 400));
    // Claude's second message used up the round: nothing wakes the partner until the user speaks.
    await claude("handin_post", { member_id: a["member_id"], body: "still there?", to: ["Antigravity background"] });
    await new Promise((r) => setTimeout(r, 400));
    expect(agy.calls.length).toBe(1);
    const before = agy.calls.length;
    await claude("handin_post", { member_id: a["member_id"], body: "user here: carry on", to: ["Antigravity background"], author: "human" });
    await until(() => agy.calls.length === before + 1);
    await partner("handin_leave", { member_id: p["member_id"] });
    await running;
  });

  it("gives up after agy fails three times in a row", async () => {
    const { claude, a, p } = await roomWithPartner();
    const agy = fakeAgy([new Error("boom"), new Error("boom"), new Error("boom")]);
    const running = runDelegate({ memberId: p["member_id"], runAgy: agy.run, pollMs: 30 });
    await claude("handin_post", { member_id: a["member_id"], body: "one?", to: ["Antigravity background"], author: "human" });
    await until(() => agy.calls.length === 1);
    // A failed turn is not run again for the same messages (each try costs a full agy turn).
    await new Promise((r) => setTimeout(r, 400));
    expect(agy.calls).toHaveLength(1);
    let seen = await notes(claude, a["member_id"]);
    for (const body of ["two?", "three?"]) {
      await claude("handin_post", { member_id: a["member_id"], body, to: ["Antigravity background"], author: "human" });
      await until(() => agy.calls.length === (body === "two?" ? 2 : 3));
      await until(async () => (seen = await notes(claude, a["member_id"])) >= (body === "two?" ? 2 : 3));
    }
    expect(await running).toBe("failing");
  });

  it("stops by itself when nothing comes for a while", async () => {
    const { p } = await roomWithPartner();
    const agy = fakeAgy([]);
    expect(await runDelegate({ memberId: p["member_id"], runAgy: agy.run, pollMs: 30, idleMs: 200 })).toBe("idle");
    expect(agy.calls).toHaveLength(0);
  });
});
