import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer, GROUP_TOOL_NAMES } from "../src/index.js";

const tempDirs: string[] = [];
const prevHome = process.env["HANDIN_HOME"];
let home = "";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type Json = Record<string, any>;

function parse(res: { content: unknown; isError?: unknown }): Json {
  const blocks = res.content as Array<{ type: string; text?: string }>;
  return JSON.parse(blocks[0]?.text ?? "{}") as Json;
}

async function agent(name: string) {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const server = createHandinMcpServer({ defaultRoomDir: home });
  const client = new Client({ name, version: "0.3.0" });
  await server.connect(st);
  await client.connect(ct);
  const call = async (tool: string, args: Json) => {
    const res = await client.callTool({ name: tool, arguments: args });
    return { json: parse(res as any), isError: Boolean((res as any).isError) };
  };
  return { client, server, call };
}

beforeEach(async () => {
  home = await makeTempDir("handin-v03-home-");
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

describe("v0.3 group chat: human + 3 AI chats in one room", () => {
  it("exposes exactly the 5 group tools by default", async () => {
    const a = await agent("claude");
    const tools = (await a.client.listTools()).tools.map((t) => t.name).sort();
    expect(tools).toEqual([...GROUP_TOOL_NAMES].sort());
  });

  it("lets 3 members join, keeps per-member unread positions, and shows full bodies without truncation", async () => {
    const claude = await agent("claude");
    const anti = await agent("antigravity");
    const codex = await agent("codex");

    const created = await claude.call("handin_join", { name: "Claude", client: "claude-code", topic: "v0.3 trial" });
    expect(created.isError).toBe(false);
    expect(created.json.status).toBe("created");
    const code = created.json.code as string;
    expect(code).toMatch(/^#[0-9A-Z]{4}$/);
    const cId = created.json.member_id as string;
    expect(cId.startsWith(`mb_${code.slice(1)}_`)).toBe(true);

    const aJoin = await anti.call("handin_join", { code, name: "Antigravity", client: "antigravity" });
    const xJoin = await codex.call("handin_join", { code, name: "Codex", client: "codex" });
    expect(aJoin.json.status).toBe("joined");
    expect(xJoin.json.members).toHaveLength(3);
    const aId = aJoin.json.member_id as string;
    const xId = xJoin.json.member_id as string;

    const longBody = `Plan:\n${"step ".repeat(300)}END`;
    const p1 = await claude.call("handin_post", { member_id: cId, body: longBody, to: ["all"] });
    expect(p1.isError).toBe(false);
    expect(p1.json.display).toContain("END"); // own message echoed in full

    // Anti reads: sees Claude's full message, reply expected.
    const aRead = await anti.call("handin_read", { member_id: aId });
    expect(aRead.json.unread_count).toBe(1);
    expect(aRead.json.reply_expected).toBe(true);
    expect(aRead.json.display).toContain(longBody);
    expect(aRead.json.display).toContain(`[${code} #1] Claude → everyone`);

    // Anti replies only to Claude.
    await anti.call("handin_post", { member_id: aId, body: "Looks good, starting.", to: ["claude"] });

    // Codex has not read yet: still sees both, but only #1 expects its reply.
    const xRead = await codex.call("handin_read", { member_id: xId });
    expect(xRead.json.unread_count).toBe(2);
    expect(xRead.json.display).toContain("Antigravity → Claude");
    expect(xRead.json.messages.map((m: Json) => m.seq)).toEqual([1, 2]);

    // Second read for Codex is empty (cursor advanced); Claude sees only Anti's reply.
    expect((await codex.call("handin_read", { member_id: xId })).json.unread_count).toBe(0);
    const cRead = await claude.call("handin_read", { member_id: cId });
    expect(cRead.json.unread_count).toBe(1);
    expect(cRead.json.messages[0].from).toBe("Antigravity");
  });

  it("blocks a second chat from taking the same name, and resumes the same chat by chat_ref or member_id", async () => {
    const one = await agent("claude-1");
    const two = await agent("claude-2");
    const j = await one.call("handin_join", { name: "Claude", chat_ref: "conv-A" });
    const code = j.json.code as string;

    const dup = await two.call("handin_join", { code, name: "Claude", chat_ref: "conv-B" });
    expect(dup.isError).toBe(true);
    expect(dup.json.code).toBe("NAME_TAKEN");

    const again = await two.call("handin_join", { code, name: "Claude", chat_ref: "conv-A" });
    expect(again.isError).toBe(false);
    expect(again.json.member_id).toBe(j.json.member_id);

    const byId = await two.call("handin_join", { name: "ignored", member_id: j.json.member_id });
    expect(byId.json.status).toBe("resumed");

    const bogus = await two.call("handin_read", { member_id: "mb_ZZZZ_01ABC" });
    expect(bogus.isError).toBe(true);
  });

  it("wakes a waiting AI at once for a human message, but not for a message addressed to someone else", async () => {
    const claude = await agent("claude");
    const anti = await agent("antigravity");
    const codex = await agent("codex");
    const c = await claude.call("handin_join", { name: "Claude" });
    const code = c.json.code as string;
    const a = await anti.call("handin_join", { code, name: "Antigravity" });
    await codex.call("handin_join", { code, name: "Codex" });

    const started = Date.now();
    const waiting = claude.call("handin_read", { member_id: c.json.member_id, wait_ms: 8000, poll_ms: 50 });

    // A message to Codex only must not wake Claude.
    await new Promise((r) => setTimeout(r, 300));
    await anti.call("handin_post", { member_id: a.json.member_id, body: "Codex, please run tests.", to: ["Codex"] });
    await new Promise((r) => setTimeout(r, 600));

    // The human speaks in Anti's chat; Anti relays it.
    await anti.call("handin_post", {
      member_id: a.json.member_id,
      author: "human",
      body: "Claude, fix the header wording too.",
      to: ["Antigravity"],
    });
    const res = await waiting;
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(800); // did not wake on the Codex-only message
    expect(elapsed).toBeLessThan(4000); // woke right after the human message
    expect(res.json.status).toBe("new_messages");
    expect(res.json.unread_count).toBe(2);
    expect(res.json.reply_expected).toBe(true);
    expect(res.json.display).toContain("Human (via Antigravity)");
    expect(res.json.display).toContain("Claude, fix the header wording too.");
  });

  it("stops runaway AI ping-pong at the per-human-message turn limit and resets after a human message", async () => {
    const claude = await agent("claude");
    const anti = await agent("antigravity");
    const c = await claude.call("handin_join", { name: "Claude", max_rounds_per_human: 1 });
    const a = await anti.call("handin_join", { code: c.json.code, name: "Antigravity" });
    const cId = c.json.member_id;
    const aId = a.json.member_id;

    expect((await claude.call("handin_post", { member_id: cId, body: "1" })).isError).toBe(false);
    expect((await anti.call("handin_post", { member_id: aId, body: "2" })).isError).toBe(false);
    const blocked = await claude.call("handin_post", { member_id: cId, body: "3" });
    expect(blocked.isError).toBe(true);
    expect(blocked.json.code).toBe("TURN_LIMIT_REACHED");
    expect(blocked.json.display).toContain("Not sent");

    expect((await claude.call("handin_post", { member_id: cId, author: "human", body: "keep going" })).isError).toBe(false);
    expect((await claude.call("handin_post", { member_id: cId, body: "3" })).isError).toBe(false);
  });

  it("Secret Guard blocks secrets in bodies and attachments before anything is written, and passes clean files", async () => {
    const claude = await agent("claude");
    const c = await claude.call("handin_join", { name: "Claude" });
    const cId = c.json.member_id;
    const code = (c.json.code as string).slice(1);
    const eventsDir = join(home, "rooms", code, "events");
    const before = (await readdir(eventsDir)).length;

    const leak = await claude.call("handin_post", {
      member_id: cId,
      body: "token ghp_1234567890abcdefghij1234567890 here",
    });
    expect(leak.isError).toBe(true);
    expect(leak.json.code).toBe("SECRET_GUARD_BLOCKED");

    const work = await makeTempDir("handin-v03-files-");
    const envPath = join(work, ".env");
    await writeFile(envPath, "A=1\n", "utf8");
    const envBlocked = await claude.call("handin_post", { member_id: cId, body: "see attached", attachments: [envPath] });
    expect(envBlocked.isError).toBe(true);
    expect(envBlocked.json.code).toBe("SECRET_GUARD_BLOCKED");

    const keyInFile = join(work, "notes.txt");
    await writeFile(keyInFile, "-----BEGIN RSA PRIVATE KEY-----\nMIIE\n", "utf8");
    const contentBlocked = await claude.call("handin_post", { member_id: cId, body: "notes", attachments: [keyInFile] });
    expect(contentBlocked.json.code).toBe("SECRET_GUARD_BLOCKED");

    await mkdir(join(work, ".aws"), { recursive: true });
    const awsCreds = join(work, ".aws", "config.txt");
    await writeFile(awsCreds, "[default]\nregion=x\n", "utf8");
    const dirBlocked = await claude.call("handin_post", { member_id: cId, body: "creds", attachments: [awsCreds] });
    expect(dirBlocked.json.code).toBe("SECRET_GUARD_BLOCKED");

    const outside = await claude.call("handin_post", { member_id: cId, body: "pkg", attachments: [resolve("package.json")] });
    expect(outside.json.code).toBe("ATTACHMENT_OUTSIDE_WORKSPACE");

    const bin = join(work, "dump.bin");
    await writeFile(bin, Buffer.from([1, 0, 2, 0, 3]));
    const binRefused = await claude.call("handin_post", { member_id: cId, body: "bin", attachments: [bin] });
    expect(binRefused.json.code).toBe("ATTACHMENT_BINARY_REFUSED");

    expect((await readdir(eventsDir)).length).toBe(before); // nothing was written
    expect(await readdir(join(home, "rooms", code, "artifacts"))).toHaveLength(0);

    const clean = join(work, "fix.diff");
    await writeFile(clean, "--- a/x.ts\n+++ b/x.ts\n+ok\n", "utf8");
    const ok = await claude.call("handin_post", { member_id: cId, body: "diff attached", attachments: [clean] });
    expect(ok.isError).toBe(false);
    expect(ok.json.display).toMatch(/Attachments: artifacts\/art_[0-9A-Z]+_fix\.diff/);
    expect(await readdir(join(home, "rooms", code, "artifacts"))).toHaveLength(1);
  });

  it("closing the room releases waiting members immediately", async () => {
    const claude = await agent("claude");
    const anti = await agent("antigravity");
    const c = await claude.call("handin_join", { name: "Claude" });
    const a = await anti.call("handin_join", { code: c.json.code, name: "Antigravity" });
    const started = Date.now();
    const waiting = anti.call("handin_read", { member_id: a.json.member_id, wait_ms: 8000, poll_ms: 50 });
    await new Promise((r) => setTimeout(r, 200));
    const left = await claude.call("handin_leave", { member_id: c.json.member_id, close_room: true, reason: "done for today" });
    expect(left.json.display).toContain("closed the room");
    const res = await waiting;
    expect(Date.now() - started).toBeLessThan(3000);
    expect(res.json.status).toBe("room_closed");
    expect(res.json.room_closed).toBe(true);

    const late = await anti.call("handin_post", { member_id: a.json.member_id, body: "hello?" });
    expect(late.json.code).toBe("ROOM_CLOSED");
  });

  it("stores rooms under HANDIN_HOME by default and inside the workspace only when asked; handin_rooms finds them", async () => {
    const claude = await agent("claude");
    const def = await claude.call("handin_join", { name: "Claude", topic: "default place" });
    const defCode = (def.json.code as string).slice(1);
    expect(await readdir(join(home, "rooms", defCode))).toContain("room.json");

    const ws = await makeTempDir("handin-v03-ws-");
    const other = await agent("claude-ws");
    const inWs = await other.call("handin_join", { name: "Claude", topic: "workspace place", workspace_dir: ws });
    const wsCode = (inWs.json.code as string).slice(1);
    expect(await readdir(join(ws, ".handin", "rooms", wsCode))).toContain("STATE.md");

    await claude.call("handin_post", { member_id: def.json.member_id, body: "the banana-colored button" });
    const listed = await claude.call("handin_rooms", {});
    expect(listed.json.rooms.map((r: Json) => r.code)).toEqual(expect.arrayContaining([`#${defCode}`, `#${wsCode}`]));
    const found = await claude.call("handin_rooms", { query: "banana" });
    expect(found.json.rooms.map((r: Json) => r.code)).toEqual([`#${defCode}`]);
    const detail = await claude.call("handin_rooms", { code: `#${defCode}` });
    expect(detail.json.display).toContain("the banana-colored button");
    expect(detail.json.state_md).toContain("## Members");
  });
});

describe("v0.3 over real stdio processes", () => {
  it("3 separate MCP processes share one room through the built CLI", async () => {
    const cli = resolve("dist/cli/index.js");
    const ws = await makeTempDir("handin-v03-stdio-");
    const spawn = async (name: string) => {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [cli, "mcp", "--dir", ws],
        env: { ...(process.env as Record<string, string>), HANDIN_HOME: home },
        stderr: "pipe",
      });
      const client = new Client({ name, version: "0.3.0" });
      await client.connect(transport);
      const call = async (tool: string, args: Json) => parse((await client.callTool({ name: tool, arguments: args })) as any);
      return { client, call };
    };
    const c = await spawn("claude");
    const a = await spawn("antigravity");
    const x = await spawn("codex");
    try {
      const cj = await c.call("handin_join", { name: "Claude" });
      const aj = await a.call("handin_join", { code: cj.code, name: "Antigravity" });
      const xj = await x.call("handin_join", { code: cj.code, name: "Codex" });
      expect(xj.members).toHaveLength(3);
      const wait = x.call("handin_read", { member_id: xj.member_id, wait_ms: 10000, poll_ms: 50 });
      await a.call("handin_post", { member_id: aj.member_id, body: "hi all from Anti" });
      const got = await wait;
      expect(got.display).toContain("Antigravity → everyone");
      expect(got.display).toContain("hi all from Anti");
      const cr = await c.call("handin_read", { member_id: cj.member_id });
      expect(cr.unread_count).toBe(1);
    } finally {
      await Promise.all([c.client.close(), a.client.close(), x.client.close()]);
    }
  });
});
