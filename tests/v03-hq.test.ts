import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer } from "../src/index.js";
import { readDelegate, type RunAgy } from "../src/cli/delegate.js";
import { COMMANDER_NAME, ingestInbox, readHq, runHq, setupHq, syncHqOnce } from "../src/cli/hq.js";
import { loadChat, openGroupRoom } from "../src/store/chat-store.js";

/**
 * HQ: the room stays on this PC; a Dropbox folder is Duet's window onto it (DUET.md, STATE.md,
 * inbox/). Duet can only read and create files there. agy is a fake here (no tokens).
 */

const tempDirs: string[] = [];
const prevHome = process.env["HANDIN_HOME"];
let home = "";
let box = "";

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

/** Duet drops a file into inbox/, old enough that it is not still arriving through Dropbox. */
async function duetWrites(name: string, body: string, ageMs = 5000): Promise<string> {
  const path = join(box, "inbox", name);
  await writeFile(path, body, "utf8");
  const t = new Date(Date.now() - ageMs);
  await utimes(path, t, t);
  return path;
}

async function roomMessages(code: string): Promise<Json[]> {
  const { roomDir } = await openGroupRoom(code);
  return (await loadChat(roomDir)).projection.messages as unknown as Json[];
}

async function until(cond: () => Promise<boolean> | boolean, ms = 6000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await cond()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("timed out");
}

beforeEach(async () => {
  home = await tempDir("handin-hq-home-");
  box = await tempDir("handin-hq-dropbox-");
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

describe("handin hq (Duet's window in Dropbox)", () => {
  it("keeps the room on this PC and puts only Duet's window in the shared folder", async () => {
    const hq = await setupHq({ dir: box, cwd: home });
    expect((await readdir(box)).sort()).toEqual(["DUET.md", "STATE.md", "inbox"]);
    expect((await readdir(join(box, "inbox"))).sort()).toEqual(["done", "rejected"]);
    expect(hq.roomDir.startsWith(home)).toBe(true);
    const guide = await readFile(join(box, "DUET.md"), "utf8");
    expect(guide).toContain("inbox/");
    // English first, Japanese below, and both name the lines STATE.md really has.
    expect(guide.indexOf("## Talk")).toBeGreaterThan(0);
    expect(guide.indexOf("## 話す")).toBeGreaterThan(guide.indexOf("## Talk"));
    const stateText = await readFile(join(box, "STATE.md"), "utf8");
    for (const label of ["Last synced", "Not taken in yet"]) {
      expect(stateText).toContain(label);
      expect(guide.split(label).length - 1).toBe(2);
    }
    const state = await readFile(join(box, "STATE.md"), "utf8");
    expect(state).toMatch(/^Last synced: \d{4}-/);
    expect(state).toContain("Not taken in yet: none");
    expect((await readHq(hq.roomDir))?.code).toBe(hq.code);
    expect((await readDelegate(hq.roomDir, hq.commander_member_id))?.role).toBe("hq");
  });

  it("takes a new inbox file into the room once, as the user's words through Duet, and moves it to done", async () => {
    const hq = await setupHq({ dir: box, cwd: home });
    await duetWrites("20261215-1930_duet.md", "what is the debug room doing?");
    expect(await syncHqOnce(hq.roomDir, hq)).toBe(1);
    const said = (await roomMessages(hq.code)).filter((m) => m["body"] === "what is the debug room doing?");
    expect(said).toHaveLength(1);
    expect(said[0]!["author"]).toBe("human");
    expect(said[0]!["via"]).toBe("Duet");
    expect(said[0]!["to"]).toEqual([COMMANDER_NAME]);
    expect(await readdir(join(box, "inbox", "done"))).toEqual(["20261215-1930_duet.md"]);
    expect(await readFile(join(box, "STATE.md"), "utf8")).toContain("what is the debug room doing?");

    // Dropbox brings the same file back (a move that failed, a late sync): not taken in twice.
    await duetWrites("20261215-1930_duet.md", "what is the debug room doing?");
    expect(await syncHqOnce(hq.roomDir, hq)).toBe(0);
    expect((await roomMessages(hq.code)).filter((m) => m["body"] === "what is the debug room doing?")).toHaveLength(1);
    expect(await readdir(join(box, "inbox"))).not.toContain("20261215-1930_duet.md");
  });

  it("leaves alone files that are hidden, temporary, conflicted, empty or still arriving, and lists what waits", async () => {
    const hq = await setupHq({ dir: box, cwd: home });
    await duetWrites(".hidden.md", "x");
    await duetWrites("a.md.tmp", "x");
    await duetWrites("note (conflicted copy).md", "x");
    await duetWrites("empty.md", "");
    await duetWrites("fresh.md", "just written", 0);
    expect(await syncHqOnce(hq.roomDir, hq)).toBe(0);
    expect((await roomMessages(hq.code)).length).toBe(0);
    const state = await readFile(join(box, "STATE.md"), "utf8");
    expect(state).toMatch(/Not taken in yet: .*fresh\.md/);
    // Once it has settled, it is taken in.
    expect(await ingestInbox(hq.roomDir, hq, Date.now() + 5000)).toBe(1);
  });

  it("sets aside a file with a secret in it, and says only its name in the room", async () => {
    const hq = await setupHq({ dir: box, cwd: home });
    const key = "sk-ant-" + "A".repeat(30);
    await duetWrites("keys.md", `use this: ${key}`);
    await syncHqOnce(hq.roomDir, hq);
    expect(await readdir(join(box, "inbox", "rejected"))).toEqual(["keys.md"]);
    const all = JSON.stringify(await roomMessages(hq.code));
    expect(all).toContain("keys.md");
    expect(all).not.toContain(key);
    expect(await readFile(join(box, "STATE.md"), "utf8")).not.toContain(key);
    // Not tried again.
    await syncHqOnce(hq.roomDir, hq);
    expect((await roomMessages(hq.code)).length).toBe(1);
    // Dropbox brings it back (the first move failed): it goes to rejected/ again, never to done/.
    await duetWrites("keys.md", `use this: ${key}`);
    await syncHqOnce(hq.roomDir, hq);
    expect(await readdir(join(box, "inbox", "done"))).toEqual([]);
    expect((await roomMessages(hq.code)).length).toBe(1);
  });

  it("hands the commander's @#CODE lines to that room as HQ, and brings answers to HQ back for Duet", async () => {
    const claude = await agent();
    const dbg = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "[debug] token freeze" });
    const other = await (await agent())("handin_join", { name: "Other", client: "claude-code", topic: "[design] other" });
    await claude("handin_post", { member_id: dbg["member_id"], body: "earlier chatter, not for HQ" });
    const hq = await setupHq({ dir: box, cwd: home });
    const runAgy: RunAgy = async () => ({
      conversationId: "conv-hq",
      response: `Passing it on.\n@${dbg["code"]} Please check the refresh timer and answer HQ.\n@${hq.code} never to itself\n@${other["code"]} a room the user never named`,
    });
    const running = runHq({ code: hq.code, runAgy, pollMs: 50 });
    // Duet's own @ lines are not handed on: only the commander's.
    await duetWrites("q.md", `ask the debug room to check the timer\n@${dbg["code"]} from Duet directly`);
    await until(async () => (await roomMessages(dbg["code"])).some((m) => /check the refresh timer/.test(m["body"])));
    const inDbg = await roomMessages(dbg["code"]);
    expect(inDbg.filter((m) => m["from"] === "HQ")).toHaveLength(1);
    expect(inDbg.some((m) => /from Duet directly/.test(m["body"]))).toBe(false);
    expect((await roomMessages(hq.code)).filter((m) => /never to itself/.test(m["body"]))).toHaveLength(1); // only the commander's own reply

    await claude("handin_post", { member_id: dbg["member_id"], body: "checked: the timer restarts now", to: ["HQ"] });
    await claude("handin_post", { member_id: dbg["member_id"], body: "a note to everyone else", to: ["all"] });
    await until(async () => (await readFile(join(box, "STATE.md"), "utf8")).includes("checked: the timer restarts now"));
    const back = (await roomMessages(hq.code)).filter((m) => m["from"] === "Rooms");
    expect(back).toHaveLength(1);
    expect(back[0]!["body"]).toContain(`From Claude in ${dbg["code"]}`);
    await new Promise((r) => setTimeout(r, 300));
    expect((await roomMessages(hq.code)).filter((m) => m["from"] === "Rooms")).toHaveLength(1); // once, and not the note to all
    expect((await roomMessages(other["code"])).some((m) => m["from"] === "HQ")).toBe(false); // never named by the user

    const duet = await agent();
    await duet("handin_leave", { member_id: hq.duet_member_id, close_room: true });
    expect(await running).toMatch(/commander stopped: gone/);
  });

  it("can have Codex as its commander instead of Antigravity", async () => {
    const hq = await setupHq({ dir: box, cwd: home, app: "codex" });
    expect(hq.commander_name).toBe("Codex HQ");
    expect(await readFile(join(box, "DUET.md"), "utf8")).toContain("Codex HQ");
    const { readDelegate } = await import("../src/cli/delegate.js");
    expect(await readDelegate(hq.roomDir, hq.commander_member_id)).toMatchObject({ app: "codex", role: "hq", name: "Codex HQ" });
    await duetWrites("q.md", "what is going on?");
    await syncHqOnce(hq.roomDir, hq);
    const said = (await roomMessages(hq.code)).filter((m) => m["author"] === "human");
    expect(said[0]!["to"]).toEqual(["Codex HQ"]);
  });

  it("takes up the same HQ again when started twice on one folder, instead of a second room", async () => {
    const first = await setupHq({ dir: box, cwd: home });
    await duetWrites("a.md", "hello");
    await syncHqOnce(first.roomDir, first);
    const again = await setupHq({ dir: box, cwd: home });
    expect(again.resumed).toBe(true);
    expect(again.code).toBe(first.code);
    expect(again.commander_member_id).toBe(first.commander_member_id);
    expect(await readFile(join(box, "STATE.md"), "utf8")).toContain("hello");
    // A closed HQ is not taken up: a new one is made.
    const duet = await agent();
    await duet("handin_leave", { member_id: first.duet_member_id, close_room: true });
    const fresh = await setupHq({ dir: box, cwd: home });
    expect(fresh.resumed).toBe(false);
    expect(fresh.code).not.toBe(first.code);
  });

  it("runs Duet's window and the commander together; the commander knows the other rooms and answers", async () => {
    // Another room on this PC, with work going on.
    const claude = await agent();
    const dbg = await claude("handin_join", { name: "Claude", client: "claude-code", topic: "[debug] token freeze" });
    await claude("handin_post", { member_id: dbg["member_id"], body: "found it: the refresh timer never restarts" });

    const hq = await setupHq({ dir: box, cwd: home });
    const prompts: string[] = [];
    const runAgy: RunAgy = async ({ prompt }) => {
      prompts.push(prompt);
      return { conversationId: "conv-hq", response: "The debug room found the cause: the refresh timer never restarts." };
    };
    const running = runHq({ code: hq.code, runAgy, pollMs: 50 });
    await duetWrites("q.md", "what is going on in the other rooms?");
    await until(async () => (await readFile(join(box, "STATE.md"), "utf8")).includes("refresh timer never restarts."));
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(dbg["code"]);
    expect(prompts[0]).toContain("[debug] token freeze");
    // Room words, so inside the markers.
    expect(prompts[0]).toMatch(/Rooms on this PC now:\n<room-messages id="[0-9a-f]+">\n[^\n]*token freeze/);
    expect(prompts[0]).not.toContain(hq.code + " |");

    // Closing the room ends both loops.
    const duet = await agent();
    await duet("handin_leave", { member_id: hq.duet_member_id, close_room: true });
    expect(await running).toMatch(/commander stopped: gone/);
  });
});
