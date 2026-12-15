import { mkdir, mkdtemp, rm, writeFile as writeTextFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer } from "../src/index.js";
import { NUDGE_PROMPT, readDelegate, runDelegate, startDelegate, writeDelegate, type RunAgy } from "../src/cli/delegate.js";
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

interface Call {
  prompt: string;
  conversationId: string | null;
  mode: string;
}

function fakeAgy(replies: Array<string | Error>): { run: RunAgy; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    run: async ({ prompt, conversationId, mode }) => {
      calls.push({ prompt, conversationId, mode });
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

/** How many new "could not answer" notes the partner said since the last read. */
async function notes(claude: (n: string, a: Json) => Promise<Json>, memberId: string): Promise<number> {
  return ((await claude("handin_read", { member_id: memberId }))["messages"] as Json[] | undefined ?? []).filter((m) => /Could not answer this turn/.test(m["body"])).length;
}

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

    await until(async () => (await claude("handin_read", { member_id: a["member_id"] }))["messages"]?.some?.((m: Json) => /test 3/.test(m["body"])) ?? false);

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
    await until(async () => (await claude("handin_read", { member_id: a["member_id"] }))["messages"]?.some?.((m: Json) => /hide the log/.test(m["body"])) ?? false);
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
      await claude("handin_post", { member_id: a["member_id"], body, to: ["Antigravity background"], author: "human" });
      await until(() => agy.calls.length >= (i + 1) * 2);
      await until(async () => (seen += await notes(claude, a["member_id"])) >= i + 1);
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
    await until(async () => (await claude("handin_read", { member_id: a["member_id"] }))["messages"]?.some?.((m: Json) => /looks right/.test(m["body"])) ?? false);
    await claude("handin_leave", { member_id: a["member_id"], close_room: true });
    expect(await running).toBe("gone");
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
      await until(async () => (seen += await notes(claude, a["member_id"])) >= (body === "two?" ? 2 : 3));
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
