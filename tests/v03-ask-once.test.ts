import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandinMcpServer } from "../src/index.js";
import { freeMemberName, namesHelperApp, runDelegate, type RunAgy } from "../src/cli/delegate.js";
import { viewRoom, viewRooms } from "../src/cli/view-server.js";
import { listRooms, loadChat, openGroupRoom } from "../src/store/chat-store.js";

/**
 * Asking another AI from a chat without a room (しょー, 12/16: "ルーム作らないと裏呼び出せないんか"),
 * and a background AI called by its plain name ("Codex", not "Codex background").
 * The AI itself is a fake here (no tokens); its watcher is a script that exits at once.
 */

const tempDirs: string[] = [];
const prevHome = process.env["HANDIN_HOME"];
let home = "";

type Json = Record<string, any>;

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

function fakeAi(replies: string[]): { run: RunAgy; prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    run: async ({ prompt }) => {
      prompts.push(prompt);
      return { conversationId: "conv-1", response: replies.shift() ?? "ok" };
    },
  };
}

async function until<T>(get: () => Promise<T | undefined> | T | undefined, ms = 4000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await get();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error("timed out");
}

/** The room opened for a question asked once, and the background AI seated in it. */
async function askRoomHelper(helperName: string) {
  const room = await until(async () => (await listRooms()).find((r) => r.kind === "group" && (r.topic ?? "").startsWith("[ask]")));
  const { roomDir, meta } = await openGroupRoom(room.code);
  const helper = await until(async () =>
    Object.values((await loadChat(roomDir, meta)).projection.members).find((m) => m.name === helperName && m.left_at === null),
  );
  return { code: room.code, roomDir, meta, helper };
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "handin-ask-home-"));
  tempDirs.push(home);
  process.env["HANDIN_HOME"] = home;
  const entry = join(home, "noop.js");
  await writeFile(entry, "", "utf8");
  process.env["HANDIN_CLI_ENTRY"] = entry; // a watcher that exits at once stands in for the real one
});

afterEach(async () => {
  delete process.env["HANDIN_CLI_ENTRY"];
  if (prevHome === undefined) delete process.env["HANDIN_HOME"];
  else process.env["HANDIN_HOME"] = prevHome;
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("asking another AI once, and plain helper names", () => {
  it("picks the plain name, or the next number when a chat already has it", () => {
    expect(freeMemberName("Codex", ["Claude"])).toBe("Codex");
    expect(freeMemberName("Codex", ["Claude", "codex"])).toBe("Codex 2");
    expect(freeMemberName("Codex", ["Codex", "Codex 2"])).toBe("Codex 3");
    expect(namesHelperApp("codex", "codex")).toBe(true);
    expect(namesHelperApp("Codex background", "codex")).toBe(true);
    expect(namesHelperApp("Codex 2", "codex")).toBe(false);
    expect(namesHelperApp("Antigravity", "codex")).toBe(false);
  });

  it("answers in the result, with no room for the user to see, and closes the room it used", async () => {
    const claude = await agent();
    const asked = claude("handin_post", { name: "Claude", body: "What is the package name?", helper: "antigravity" });
    const { code, helper } = await askRoomHelper("Antigravity");
    const ai = fakeAi(["[DONE] It is handin."]);
    expect(await runDelegate({ memberId: helper.member_id, runAgy: ai.run, pollMs: 30 })).toBe("finished");
    const res = await asked;
    expect(res).toMatchObject({ ok: true, status: "answered", from: "Antigravity" });
    expect(res["answer"]).toContain("It is handin.");
    expect(ai.prompts[0]).toContain("What is the package name?");
    // Nothing for the user about rooms: no code, no seat to keep.
    expect(JSON.stringify(res)).not.toContain(code);
    expect(res["member_id"]).toBeUndefined();
    // Kept as a record, closed.
    const v = await viewRoom(code);
    expect(v.closed).toBe(true);
    expect(v.topic).toBe("[ask] What is the package name?");
  });

  it("says it is still working when the answer is slow, and keeps the seat so it arrives later", async () => {
    const claude = await agent();
    const res = await claude("handin_post", { name: "Claude", body: "Review the README", helper: "codex", wait_reply_ms: 100 });
    expect(res).toMatchObject({ ok: true, status: "still_thinking" });
    expect(res["say_to_user"]).toContain("Codex");
    const later = await claude("handin_read", { member_id: res["member_id"] });
    expect(later["room_closed"]).toBe(false);
    expect(later["members"]).toContain("Codex");
  });

  it("refuses without a room or a helper, and starts nothing for a message with a secret in it", async () => {
    const claude = await agent();
    const none = await claude("handin_post", { body: "hello" });
    expect(none).toMatchObject({ ok: false, code: "NO_ROOM" });
    const secret = await claude("handin_post", { name: "Claude", body: "key " + "sk-ant-" + "B".repeat(30), helper: "codex" });
    expect(secret["ok"]).toBe(false);
    expect((await listRooms()).filter((r) => r.kind === "group")).toHaveLength(0);
  });

  it("can be named in `to` before it is in the room", async () => {
    const claude = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const sent = await claude("handin_post", { member_id: a["member_id"], body: "check it", to: ["Codex"], helper: "codex" });
    expect(sent["ok"]).toBe(true);
    const { roomDir, meta } = await openGroupRoom(a["code"]);
    const msg = (await loadChat(roomDir, meta)).projection.messages.find((m) => m.body === "check it")!;
    expect(msg.to).toEqual(["Codex"]);
  });

  it("never takes the seat of a chat with the same name: the background one gets a number and a dashed circle", async () => {
    const claude = await agent();
    const codexChat = await agent();
    const a = await claude("handin_join", { name: "Claude", client: "claude-code" });
    const c = await codexChat("handin_join", { name: "Codex", client: "codex", code: a["code"] });
    const sent = await claude("handin_post", { member_id: a["member_id"], body: "second opinion?", to: ["Codex"], helper: "codex" });
    expect(sent["ok"]).toBe(true);
    expect(sent["members"]).toEqual(["Claude", "Codex", "Codex 2"]);
    const { roomDir, meta } = await openGroupRoom(a["code"]);
    const proj = (await loadChat(roomDir, meta)).projection;
    expect(proj.members[c["member_id"]]!.left_at).toBeNull();
    expect(proj.messages.find((m) => m.body === "second opinion?")!.to).toEqual(["Codex 2"]);

    const v = await viewRoom(a["code"]);
    expect(v.members.map((m) => [m.name, m.helper])).toEqual([
      ["Claude", false],
      ["Codex", false],
      ["Codex 2", true],
    ]);
    const summary = (await viewRooms()).find((r) => r.code === a["code"])!;
    expect(summary.helpers).toEqual(["Codex 2"]);
  });
});
