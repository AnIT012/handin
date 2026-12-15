import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildClaudeLaunch,
  CLAUDE_NOT_FOUND_MESSAGE,
  notifyCommand,
  planWatchNotifications,
  runClaude,
} from "../src/cli/group-cli.js";
import { DEFAULT_CHAT_POLICY, projectChat, type ChatEvent } from "../src/core/chat.js";
import { memberNameProblem } from "../src/mcp/group-tools.js";

const run = promisify(execFile);
const cli = resolve("dist/cli/index.js");
const tempDirs: string[] = [];
let home = "";
let work = "";

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function handin(args: string[]): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await run(process.execPath, [cli, ...args], {
      cwd: work,
      env: { ...process.env, HANDIN_HOME: home },
    });
    return { stdout, code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; code?: number };
    return { stdout: err.stdout ?? "", code: err.code ?? 1 };
  }
}

async function handinJson(args: string[]): Promise<Record<string, any>> {
  const { stdout } = await handin([...args, "--json"]);
  return JSON.parse(stdout) as Record<string, any>;
}

beforeEach(async () => {
  home = await makeTempDir("handin-cli-home-");
  work = await makeTempDir("handin-cli-work-");
});

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("v0.3 CLI for scripts and harnesses (join / post / read / leave)", () => {
  it("two shell members talk through a room with --json, attachments included", async () => {
    const a = await handinJson(["join", "--name", "Builder", "--topic", "ci smoke"]);
    expect(a.ok).toBe(true);
    expect(a.status).toBe("created");
    const code = a.code as string;
    const b = await handinJson(["join", "--code", code, "--name", "Reviewer"]);
    expect(b.status).toBe("joined");
    expect(b.members).toEqual(["Builder", "Reviewer"]);

    const diff = join(work, "fix.diff");
    await writeFile(diff, "--- a/x\n+++ b/x\n+ok\n", "utf8");
    const sent = await handinJson([
      "post", "--member", a.member_id, "--body", "please review", "--to", "Reviewer", "--attach", "fix.diff",
    ]);
    expect(sent.ok).toBe(true);
    expect(sent.display).toContain("**Builder → Reviewer**\nplease review\nAttached: fix.diff");

    const got = await handinJson(["read", "--member", b.member_id]);
    expect(got.unread_count).toBe(1);
    expect(got.reply_expected).toBe(true);
    expect(got.messages[0].body).toBe("please review");

    const human = await handinJson(["post", "--member", b.member_id, "--author", "human", "--body", "ship it", "--done"]);
    expect(human.display).toContain("**You (in Reviewer's chat) → everyone** · final");

    const closed = await handinJson(["leave", "--member", a.member_id, "--close"]);
    expect(closed.room_closed).toBe(true);
    const late = await handin(["post", "--member", b.member_id, "--body", "hello?"]);
    expect(late.code).toBe(1);
    expect(late.stdout).toContain("Error [ROOM_CLOSED]");
  }, 60_000);

  it("prints readable text without --json, including the member id scripts need", async () => {
    const out = await handin(["join", "--name", "Builder"]);
    expect(out.code).toBe(0);
    expect(out.stdout).toMatch(/Room #[0-9A-Z]{4} is open\./);
    expect(out.stdout).toMatch(/member: mb_[0-9A-Z]{4}_/);
    const missing = await handin(["post", "--body", "x"]);
    expect(missing.code).toBe(1);
  }, 30_000);
});

describe("handin --remove", () => {
  it("also takes away the program copy setup made out of npx's cache (dry run first), and never the rooms", async () => {
    const fakeHome = join(work, "user");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(home, "app", "0.3.0", "node_modules"), { recursive: true });
    await mkdir(join(home, "rooms"), { recursive: true });
    // A fake user folder, so no real app settings are read or touched.
    const env = { ...process.env, HANDIN_HOME: home, HOME: fakeHome, USERPROFILE: fakeHome, APPDATA: join(fakeHome, "AppData", "Roaming"), LOCALAPPDATA: join(fakeHome, "AppData", "Local") };
    const dry = await run(process.execPath, [cli, "--remove", "--dry-run"], { cwd: work, env });
    expect(dry.stdout).toContain("Would delete handin's own program copy");
    // Guard: the real run below must see no app settings at all, or it would change the real ones.
    expect(dry.stdout).toContain("not set up in any app on this PC");
    const { access } = await import("node:fs/promises");
    const exists = (p: string) => access(p).then(() => true, () => false);
    expect(await exists(join(home, "app"))).toBe(true);
    const done = await run(process.execPath, [cli, "--remove"], { cwd: work, env });
    expect(done.stdout).toContain("Deleted handin's own program copy");
    expect(await exists(join(home, "app"))).toBe(false);
    expect(await exists(join(home, "rooms"))).toBe(true);
  }, 60_000);
});

describe("handin claude", () => {
  it("adds the channel flags so nobody has to type them", () => {
    expect(buildClaudeLaunch(["--resume", "abc"])).toEqual({
      command: "claude",
      args: ["--dangerously-load-development-channels", "server:handin", "--resume", "abc"],
    });
  });

  it("explains in one line when Claude Code is not installed", async () => {
    const lines: string[] = [];
    const fakeSpawn = () => {
      const child = new EventEmitter();
      setTimeout(() => child.emit("error", Object.assign(new Error("spawn claude ENOENT"), { code: "ENOENT" })), 5);
      return child as any;
    };
    const code = await runClaude([], { spawn: fakeSpawn, log: (l) => lines.push(l) });
    expect(code).toBe(127);
    expect(lines).toEqual([CLAUDE_NOT_FOUND_MESSAGE]);
  });

  it("passes Claude Code's exit code through", async () => {
    const fakeSpawn = (command: string, args: readonly string[]) => {
      expect(command).toBe("claude");
      expect(args[0]).toBe("--dangerously-load-development-channels");
      const child = new EventEmitter();
      setTimeout(() => child.emit("exit", 3), 5);
      return child as any;
    };
    expect(await runClaude(["-p", "hi"], { spawn: fakeSpawn })).toBe(3);
  });
});

describe("handin watch", () => {
  const at = (n: number) => 1_700_000_000_000 + n * 1000;
  const base: ChatEvent[] = [
    { kind: "member_joined", event_id: "e1", at: at(1), member_id: "mb_ABCD_1", name: "Claude", client: "claude-code", chat_ref: null },
    { kind: "member_joined", event_id: "e2", at: at(2), member_id: "mb_ABCD_2", name: "Antigravity", client: "antigravity", chat_ref: null },
  ];
  const post = (i: number, member: string, body: string): ChatEvent => ({
    kind: "message_posted",
    event_id: `p${i}`,
    message_id: `m${i}`,
    at: at(10 + i),
    member_id: member,
    author: "ai",
    to: ["all"],
    body,
    attachments: [],
    done: false,
  });

  it("announces each new message once, then the pause, then the close", () => {
    const policy = { ...DEFAULT_CHAT_POLICY, max_rounds_per_human: 1 };
    const one = projectChat([...base, post(1, "mb_ABCD_1", "first line\nsecond line")]);
    const p1 = planWatchNotifications({ code: "#ABCD", projection: one, policy, prevSeq: 0, prevPaused: false, wasClosed: false });
    expect(p1.notices).toEqual([{ title: "#ABCD: Claude → everyone", body: "first line" }]);

    const again = planWatchNotifications({ code: "#ABCD", projection: one, policy, prevSeq: p1.lastSeq, prevPaused: p1.paused, wasClosed: false });
    expect(again.notices).toEqual([]);

    const two = projectChat([...base, post(1, "mb_ABCD_1", "first line"), post(2, "mb_ABCD_2", "done")]);
    const p2 = planWatchNotifications({ code: "#ABCD", projection: two, policy, prevSeq: p1.lastSeq, prevPaused: p1.paused, wasClosed: false });
    expect(p2.notices.map((n) => n.title)).toEqual(["#ABCD: Antigravity → everyone", "#ABCD: waiting for you"]);
    expect(p2.paused).toBe(true);

    const closed = projectChat([
      ...base,
      post(1, "mb_ABCD_1", "first line"),
      post(2, "mb_ABCD_2", "done"),
      { kind: "room_closed", event_id: "c1", at: at(30), member_id: "mb_ABCD_1", reason: null },
    ]);
    const p3 = planWatchNotifications({ code: "#ABCD", projection: closed, policy, prevSeq: p2.lastSeq, prevPaused: p2.paused, wasClosed: false });
    expect(p3.notices.map((n) => n.title)).toEqual(["#ABCD: room closed"]);
  });

  it("strips terminal escape and bidi characters from what it prints", () => {
    const evil = projectChat([...base, post(1, "mb_ABCD_1", "\u001b]0;pwned\u0007\u001b[2Jhello\u202e")]);
    const plan = planWatchNotifications({ code: "#ABCD", projection: evil, policy: DEFAULT_CHAT_POLICY, prevSeq: 0, prevPaused: false, wasClosed: false });
    expect(plan.notices[0]!.body).toBe("]0;pwned[2Jhello");
    expect(plan.notices[0]!.body).not.toMatch(/[\u0000-\u001f\u202e]/);
  });

  it("builds a native notification per OS and keeps message text out of the command itself", () => {
    const evil = { title: "#ABCD: Claude → everyone", body: `"; rm -rf ~; echo "' $(whoami) \`id\`` };
    for (const platform of ["win32", "darwin"] as const) {
      const cmd = notifyCommand(platform, evil)!;
      expect(cmd.args.join(" ")).not.toContain("rm -rf");
      expect(cmd.env["HANDIN_NOTIFY_BODY"]).toBe(evil.body);
    }
    expect(notifyCommand("win32", evil)!.command).toBe("powershell.exe");
    expect(notifyCommand("darwin", evil)!.command).toBe("osascript");
    const linux = notifyCommand("linux", evil)!;
    expect(linux.command).toBe("notify-send");
    expect(linux.args).toEqual(["--", evil.title, evil.body]); // separate argv entries, no shell
    expect(notifyCommand("aix", evil)).toBeNull();
  });
});

describe("member names cannot pose as the user", () => {
  it("rejects reserved names, the human label and layout-breaking characters", () => {
    expect(memberNameProblem("Claude", "You")).toBeNull();
    expect(memberNameProblem("Claude-2", "You")).toBeNull();
    expect(memberNameProblem("Claude Code", "You")).toBeNull();
    expect(memberNameProblem("アンチ", "You")).toBeNull();
    expect(memberNameProblem("Иван", "You")).toBeNull();
    expect(memberNameProblem("Claude日本", "You")).toBeNull();
    expect(memberNameProblem("\u0423\u043e\u0443", "\u0423\u043e\u0443")).not.toBeNull();
    // Look-alikes: fullwidth letters, a Cyrillic "о", zero-width and bidi characters.
    for (const fake of ["Ｙｏｕ", "Y\u043eu", "Yo\u200bu", "\u202eYou", "Claude\u0007", "You\u3164", "Yo\u0578", "\u03b3\u03bf\u03c5", "\u0430ll", "\u03b1ll", "Y0u", "hand1n", "Yo\u057d", "\u13a0lice"]) {
      expect(memberNameProblem(fake, "You"), JSON.stringify(fake)).not.toBeNull();
    }
    for (const bad of ["You", "you", "all", "Everyone", "human", "Sho", "**You**", "Claude\nYou → everyone", "", "x".repeat(41)]) {
      expect(memberNameProblem(bad, bad === "Sho" ? "Sho" : "You"), bad).not.toBeNull();
    }
  });
});
