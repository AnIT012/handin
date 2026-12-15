import { request } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { callGroupTool } from "../src/cli/group-cli.js";
import { cleanLabel } from "../src/core/chat.js";
import { projectFromCwd } from "../src/mcp/group-tools.js";
import { buildWakeLaunch, renderViewHtml, startViewServer, VIEW_SCRIPT, type ViewServer } from "../src/cli/view-server.js";

const EVIL = `<img src=x onerror="alert(1)"></div><script>alert(2)</script>`;

let home = "";
let prevHome: string | undefined;
let view: ViewServer | null = null;

beforeEach(async () => {
  prevHome = process.env["HANDIN_HOME"];
  home = await mkdtemp(join(tmpdir(), "handin-view-"));
  process.env["HANDIN_HOME"] = home;
});

afterEach(async () => {
  await view?.close();
  view = null;
  if (prevHome === undefined) delete process.env["HANDIN_HOME"];
  else process.env["HANDIN_HOME"] = prevHome;
  await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function makeRoom(): Promise<string> {
  const a = await callGroupTool("handin_join", { name: "Claude", client: "claude-code", topic: EVIL });
  const code = String(a.json["code"]);
  const b = await callGroupTool("handin_join", { name: "Antigravity", client: "antigravity", code });
  expect(b.ok).toBe(true);
  const posted = await callGroupTool("handin_post", { member_id: a.json["member_id"], to: ["all"], body: EVIL });
  expect(posted.ok).toBe(true);
  return code;
}

function raw(
  port: number,
  path: string,
  options: { method?: string; host?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method: options.method ?? "GET",
        headers: { host: options.host ?? `127.0.0.1:${port}`, ...(options.headers ?? {}) },
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c: string) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

function portOf(v: ViewServer): number {
  return Number(new URL(v.url.replace("<this-computer's-address>", "127.0.0.1")).port);
}

describe("handin view server", () => {
  it("lists rooms and shows a room only with the token, escaping room text in JSON", async () => {
    const code = await makeRoom();
    view = await startViewServer({ port: 0, cliPath: "unused" });
    const port = portOf(view);

    expect((await raw(port, "/api/rooms")).status).toBe(401);
    expect((await raw(port, "/api/rooms", { headers: { "x-handin-token": "nope" } })).status).toBe(401);

    const list = await raw(port, "/api/rooms", { headers: { "x-handin-token": view.token } });
    expect(list.status).toBe(200);
    expect(list.body).not.toContain("<img");
    const rooms = JSON.parse(list.body).rooms as Array<Record<string, unknown>>;
    expect(rooms).toHaveLength(1);
    expect(rooms[0]).toMatchObject({ code, topic: EVIL, ai_count: 2, active: true, closed: false, waiting_for_you: false });
    expect(rooms[0].names).toEqual(["Claude", "Antigravity"]);

    const detail = await raw(port, `/api/rooms/${encodeURIComponent(code)}`, { headers: { "x-handin-token": view.token } });
    const room = JSON.parse(detail.body).room;
    expect(room.members.map((m: { name: string }) => m.name)).toEqual(["Claude", "Antigravity"]);
    expect(room.messages[0]).toMatchObject({ from: "Claude", to: "everyone", body: EVIL });
    expect(room.status_line).toMatch(/more AI replies/);
  });

  it("serves an attachment only with the token, only one a message of that room carries, never as page markup", async () => {
    const work = join(home, "work");
    await mkdir(work);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
    await writeFile(join(work, "shot.png"), png);
    await writeFile(join(work, "evil.svg"), '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");
    await writeFile(join(work, "long.md"), "# Title\n" + "x".repeat(300 * 1024), "utf8");
    await writeFile(join(work, "spec.pdf"), "%PDF-1.4\n1 0 obj\n<<>>\nendobj\n", "utf8");
    const a = await callGroupTool("handin_join", { name: "Claude", client: "claude-code", topic: "files" });
    const code = String(a.json["code"]);
    await callGroupTool("handin_join", { name: "Antigravity", client: "antigravity", code });
    const posted = await callGroupTool("handin_post", {
      member_id: a.json["member_id"],
      to: ["all"],
      body: "four files",
      attachments: ["shot.png", "evil.svg", "long.md", "spec.pdf"].map((n) => join(work, n)),
    });
    expect(posted.ok).toBe(true);
    // A second room with its own file: this room's code must not reach it.
    await writeFile(join(work, "other.md"), "other room", "utf8");
    const o = await callGroupTool("handin_join", { name: "Claude", client: "claude-code", topic: "other" });
    await callGroupTool("handin_join", { name: "Codex", client: "codex", code: String(o.json["code"]) });
    await callGroupTool("handin_post", { member_id: o.json["member_id"], to: ["all"], body: "x", attachments: [join(work, "other.md")] });

    view = await startViewServer({ port: 0, cliPath: "unused" });
    const port = portOf(view);
    const tok = { "x-handin-token": view.token };
    const room = JSON.parse((await raw(port, `/api/rooms/${encodeURIComponent(code)}`, { headers: tok })).body).room;
    const files = room.messages[0].files as Array<{ id: string; name: string; kind: string }>;
    expect(files.map((f) => [f.name, f.kind])).toEqual([
      ["shot.png", "image"],
      ["evil.svg", "text"],
      ["long.md", "text"],
      ["spec.pdf", "pdf"],
    ]);
    const url = (id: string, c = code) => `/api/rooms/${encodeURIComponent(c)}/files/${encodeURIComponent(id)}`;

    expect((await raw(port, url(files[0]!.id))).status).toBe(401);
    const img = await raw(port, url(files[0]!.id), { headers: tok });
    expect(img.status).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["x-content-type-options"]).toBe("nosniff");
    expect(img.headers["content-security-policy"]).toContain("sandbox");

    const svg = await raw(port, url(files[1]!.id), { headers: tok });
    expect(svg.headers["content-type"]).toBe("text/plain; charset=utf-8"); // never drawn as an SVG

    const md = await raw(port, url(files[2]!.id), { headers: tok });
    expect(md.body.length).toBe(256 * 1024);
    expect(md.headers["x-handin-truncated"]).toBe(String(8 + 300 * 1024));

    const pdf = await raw(port, url(files[3]!.id), { headers: tok });
    expect(pdf.headers["content-type"]).toBe("application/pdf");
    expect(String(pdf.headers["content-disposition"])).toMatch(/^attachment; filename="spec\.pdf"$/);

    // Not a file of this room, a path out of artifacts/, or a stray file no message carries: all 404.
    const otherRoom = JSON.parse((await raw(port, `/api/rooms/${encodeURIComponent(String(o.json["code"]))}`, { headers: tok })).body).room;
    const otherId = otherRoom.messages[0].files[0].id as string;
    expect((await raw(port, url(otherId, String(o.json["code"])), { headers: tok })).status).toBe(200);
    expect((await raw(port, url(otherId), { headers: tok })).status).toBe(404);
    expect((await raw(port, `/api/rooms/${encodeURIComponent(code)}/files/..%2Fmeta.json`, { headers: tok })).status).toBe(404);
    expect((await raw(port, `/api/rooms/${encodeURIComponent(code)}/files/..%5Cmeta.json`, { headers: tok })).status).toBe(404);
    const roomDir = join(home, "rooms", code.slice(1));
    await writeFile(join(roomDir, "artifacts", "art_STRAY_x.md"), "not posted", "utf8");
    expect((await raw(port, url("art_STRAY_x.md"), { headers: tok })).status).toBe(404);
  });

  it("ends a room and reopens it with the same code and history, only with the token", async () => {
    const code = await makeRoom();
    view = await startViewServer({ port: 0, cliPath: "unused" });
    const port = portOf(view);
    const tok = { "x-handin-token": view.token };
    const path = `/api/rooms/${encodeURIComponent(code)}`;
    const get = async () => JSON.parse((await raw(port, path, { headers: tok })).body).room;
    expect((await raw(port, `${path}/close`, { method: "POST", headers: tok })).status).toBe(200);
    expect((await get()).closed).toBe(true);
    expect((await raw(port, `${path}/reopen`, { method: "POST" })).status).toBe(401);
    expect((await raw(port, `${path}/reopen`, { method: "POST", headers: tok })).status).toBe(200);
    const room = await get();
    expect(room.closed).toBe(false);
    expect(room.messages[0].body).toBe(EVIL);
  });

  it("refuses requests addressed to another host name (DNS rebinding)", async () => {
    await makeRoom();
    view = await startViewServer({ port: 0, cliPath: "unused" });
    const port = portOf(view);
    expect((await raw(port, `/?t=${view.token}`, { host: `evil.example:${port}` })).status).toBe(403);
    expect(
      (await raw(port, "/api/rooms", { host: `evil.example:${port}`, headers: { "x-handin-token": view.token } })).status,
    ).toBe(403);
    expect((await raw(port, "/")).status).toBe(403);
    const page = await raw(port, `/?t=${view.token}`);
    expect(page.status).toBe(200);
    expect(String(page.headers["content-security-policy"])).toContain("script-src 'nonce-");
  });

  it("closes a room only with the token, and wake hands back an invite for chats it cannot open", async () => {
    const code = await makeRoom();
    view = await startViewServer({ port: 0, cliPath: "unused" });
    const port = portOf(view);
    const path = `/api/rooms/${encodeURIComponent(code)}`;

    expect((await raw(port, `${path}/close`, { method: "POST" })).status).toBe(401);
    const wake = await raw(port, `${path}/wake`, {
      method: "POST",
      headers: { "x-handin-token": view.token, "content-type": "application/json" },
      body: JSON.stringify({ member: "Antigravity" }),
    });
    expect(JSON.parse(wake.body)).toMatchObject({ ok: true, launched: false });
    expect(JSON.parse(wake.body).invite).toContain(code);

    expect((await raw(port, `${path}/close`, { method: "POST", headers: { "x-handin-token": view.token } })).status).toBe(200);
    const after = JSON.parse((await raw(port, path, { headers: { "x-handin-token": view.token } })).body).room;
    expect(after.closed).toBe(true);
    expect(after.status_line).toBe("This room is closed.");
  });

  it("streams the room over server-sent events", async () => {
    const code = await makeRoom();
    view = await startViewServer({ port: 0, cliPath: "unused" });
    const port = portOf(view);
    const first = await new Promise<string>((resolve, reject) => {
      const req = request(
        { host: "127.0.0.1", port, path: `/api/rooms/${encodeURIComponent(code)}/stream?token=${view!.token}` },
        (res) => {
          res.setEncoding("utf8");
          res.once("data", (c: string) => {
            resolve(c);
            req.destroy();
          });
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(first.startsWith("event: room\ndata: ")).toBe(true);
    expect(first).not.toContain("<img");
    expect(JSON.parse(first.slice("event: room\ndata: ".length)).messages[0].body).toBe(EVIL);
  });

  it("with --lan, the page itself needs the access key", async () => {
    await makeRoom();
    view = await startViewServer({ port: 0, cliPath: "unused", lan: true, bindHost: "127.0.0.1" });
    const port = portOf(view);
    expect((await raw(port, "/", { host: `192.168.1.20:${port}` })).status).toBe(403);
    expect((await raw(port, `/?t=${view.token}`, { host: `192.168.1.20:${port}` })).status).toBe(200);
  });
});

describe("which project and chat each AI is in", () => {
  it("is stored on join, shown in room lists and in handin view, and cleaned of paths and markup", async () => {
    const a = await callGroupTool("handin_join", { name: "Claude", project: "my-app", chat_title: "Fix **login** bug", topic: "login" });
    const code = String(a.json["code"]);
    await callGroupTool("handin_join", { name: "Antigravity", code, project: "web\u202e", chat_title: "UI check" });

    const rooms = await callGroupTool("handin_rooms", {});
    expect(String(rooms.json["display"])).toContain("Claude (my-app · Fix login bug)");
    expect(String(rooms.json["display"])).toContain("Antigravity (web · UI check)");
    expect(String(rooms.json["display"])).not.toContain("claude-code");

    const one = await callGroupTool("handin_rooms", { code });
    expect(one.json["member_details"]).toEqual([
      { name: "Claude", project: "my-app", chat_title: "Fix login bug" },
      { name: "Antigravity", project: "web", chat_title: "UI check" },
    ]);
    expect(String(one.json["display"])).toContain("In the room: Claude (my-app · Fix login bug), Antigravity (web · UI check)");

    view = await startViewServer({ port: 0, cliPath: "unused" });
    const port = portOf(view);
    const list = JSON.parse((await raw(port, "/api/rooms", { headers: { "x-handin-token": view.token } })).body).rooms;
    expect(list[0].who).toBe("Claude · my-app, Antigravity · web");
    // The room keeps the project it was opened in, and the room list leads with it.
    expect(list[0].project).toBe("my-app");
    expect(String(rooms.json["display"])).toContain(`${code} — my-app / login`);
    expect(rooms.json["rooms"][0].project).toBe("my-app");
    // A word for the project finds its rooms (no new argument needed).
    const other = await callGroupTool("handin_join", { name: "Claude", project: "shop", topic: "pricing" });
    const found = await callGroupTool("handin_rooms", { query: "my-app" });
    expect(found.json["rooms"].map((r: { code: string }) => r.code)).toEqual([code]);
    expect(String(other.json["code"])).not.toBe(code);
    // Found by its project even after the chat that opened it left.
    const b = await callGroupTool("handin_join", { name: "Antigravity", code: other.json["code"], project: "elsewhere" });
    await callGroupTool("handin_leave", { member_id: other.json["member_id"] });
    expect(b.json["ok"]).toBe(true);
    expect((await callGroupTool("handin_rooms", { query: "shop" })).json["rooms"].map((r: { code: string }) => r.code)).toEqual([other.json["code"]]);
    const room = JSON.parse((await raw(port, `/api/rooms/${encodeURIComponent(code)}`, { headers: { "x-handin-token": view.token } })).body).room;
    expect(room.members[0]).toMatchObject({ project: "my-app", chat_title: "Fix login bug", reach: "next_input" });
  });

  it("falls back to the current folder's name, but never to home, system or app folders", () => {
    const home = join("C:", "Users", "someone");
    expect(projectFromCwd(join(home, "dev", "my-app"), home)).toBe("my-app");
    expect(projectFromCwd(join(home, "dev", "Portfolio_site"), home)).toBe("Portfolio_site");
    expect(cleanLabel("my_app-2")).toBe("my_app-2");
    expect(projectFromCwd(home, home)).toBeNull();
    expect(projectFromCwd(join("C:", "Windows", "System32"), home)).toBeNull();
    expect(projectFromCwd(join(home, "AppData", "Local", "Programs", "Antigravity"), home)).toBeNull();
    expect(projectFromCwd("/", "/home/someone")).toBeNull();
    expect(cleanLabel("a".repeat(80), 40)).toHaveLength(40);
    expect(cleanLabel(" \u0007 ")).toBeNull();
  });
});

describe("handin view page", () => {
  it("embeds the script that is tested here, has no message input, and parses", () => {
    const html = renderViewHtml("abc123", "bm9uY2U=");
    expect(html).toContain(`<script nonce="bm9uY2U=">${VIEW_SCRIPT}</script>`);
    expect(html).not.toMatch(/<input|<textarea|contenteditable/i);
    expect(VIEW_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    expect(() => new Function(VIEW_SCRIPT)).not.toThrow();
    expect(() => renderViewHtml('"><script>', "bm9uY2U=")).toThrow();
  });

  it("runs in a fake browser and inserts room text only as text", async () => {
    const harness = fakeBrowser("tok123");
    const rooms = [
      { code: "#ABCD", topic: EVIL, ai_count: 2, active: true, closed: false, updated_at: 1, project: "my-app" },
      { code: "#EFGH", topic: "other", ai_count: 1, active: true, closed: false, updated_at: 1, project: "shop" },
      { code: "#IJKL", topic: "again", ai_count: 1, active: true, closed: false, updated_at: 1, project: "my-app" },
    ];
    const room = {
      code: "#ABCD",
      topic: EVIL,
      closed: false,
      members: [
        { name: "Claude", client: "claude-code", project: "my-app", chat_title: "Fix login", active: true, last_activity: 1 },
        { name: "Antigravity", client: "antigravity", project: null, chat_title: null, active: false, last_activity: 1 },
      ],
      messages: [
        {
          seq: 1,
          from: "Claude",
          via: null,
          human: false,
          to: "everyone",
          body: EVIL,
          attachments: ["fix.diff"],
          files: [{ id: "art_01X_fix.diff", name: "fix.diff", kind: "text" }],
          done: false,
          at: 0,
        },
      ],
      ai_replies_left: 5,
      status_line: "5 more AI replies before they wait for you.",
    };
    harness.routes["/api/rooms"] = { ok: true, rooms };
    harness.routes["/api/rooms/%23ABCD"] = { ok: true, room };
    harness.routes["/api/rooms/%23ABCD/wake"] = { ok: true, launched: false, invite: "#ABCD — rejoin", message: "Paste this" };

    harness.run();
    await harness.settle();

    // Rooms of one project together, under the project's name.
    expect(harness.findAll((e) => e.className === "proj").map((e) => e.textContent)).toEqual(["my-app", "shop"]);
    const order = harness.findAll((e) => e.className === "proj" || e.className.split(" ").includes("room")).map((e) => (e.className === "proj" ? `[${e.textContent}]` : e.text().includes("again") ? "again" : e.text().includes("other") ? "other" : "evil"));
    expect(order).toEqual(["[my-app]", "evil", "again", "[shop]", "other"]);
    const roomButton = harness.find((e) => e.className.split(" ").includes("room"));
    expect(roomButton?.text()).toContain(EVIL);
    expect(harness.byId("room-code").textContent).toBe("#ABCD");
    expect(harness.find((e) => e.className === "member-context")?.textContent).toBe("my-app \u00b7 Fix login");
    const body = harness.find((e) => e.className === "msg-body md");
    expect(body?.textContent).toBe(EVIL);
    const chip = harness.find((e) => e.className === "file kind-text")!;
    expect(chip.tag).toBe("button");
    expect(chip.textContent).toBe("fix.diff");
    // Opening it shows the file's text in a viewer, as text (innerHTML throws in this fake).
    harness.routes["/api/rooms/%23ABCD/files/art_01X_fix.diff"] = { text: EVIL, headers: { "x-handin-truncated": "999999" } };
    chip.fire("click");
    await harness.settle();
    expect(harness.find((e) => e.className === "viewer-title")?.textContent).toBe("fix.diff");
    expect(harness.find((e) => e.className === "md-pre viewer-code")?.textContent).toBe(EVIL);
    expect(harness.find((e) => e.className === "viewer-note")?.textContent).toMatch(/256 KB/);
    expect(harness.calls.at(-1)).toMatchObject({ path: "/api/rooms/%23ABCD/files/art_01X_fix.diff", headers: { "x-handin-token": "tok123" } });
    harness.find((e) => e.className === "viewer-close")!.fire("click");
    expect(harness.find((e) => e.className === "viewer")).toBeUndefined();
    expect(harness.created.filter((t) => t === "input" || t === "textarea")).toEqual([]);
    expect(harness.calls.every((c) => c.headers["x-handin-token"] === "tok123")).toBe(true);
    expect(harness.streams[0]).toBe("/api/rooms/%23ABCD/stream?token=tok123");

    // A live update over SSE replaces the timeline.
    harness.emit("room", { ...room, messages: [...room.messages, { ...room.messages[0], seq: 2, body: "second" }] });
    expect(harness.findAll((e) => e.className === "msg-body md").map((e) => e.textContent)).toEqual([EVIL, "second"]);

    // Light formatting, still built from text nodes only (innerHTML throws in this fake).
    const fence = "`".repeat(3);
    const md = ["### Plan", "- **bold** and `code`", "1. first", "", "para one", "line two", fence, "<b>x</b>", fence].join("\n");
    harness.emit("room", { ...room, messages: [{ ...room.messages[0], seq: 3, body: md }] });
    const box = harness.find((e) => e.className === "msg-body md")!;
    const tags = box.walk().map((e) => e.tag);
    expect(harness.find((e) => e.className === "md-h md-h3")?.textContent).toBe("Plan");
    expect(box.walk().find((e) => e.tag === "strong")?.textContent).toBe("bold");
    expect(harness.find((e) => e.className === "md-code")?.textContent).toBe("code");
    expect(tags.filter((t) => t === "ul" || t === "ol")).toEqual(["ul", "ol"]);
    expect(harness.find((e) => e.className === "md-p")?.walk().map((e) => e.tag)).toContain("br");
    expect(harness.find((e) => e.className === "md-pre")?.textContent).toBe("<b>x</b>"); // shown as text, never as markup
    expect(tags).not.toContain("b");

    // Only the idle member gets a Wake button; pressing it posts to /wake with the token.
    const wake = harness.find((e) => e.tag === "button" && e.textContent === "Wake");
    expect(harness.findAll((e) => e.tag === "button" && e.textContent === "Wake")).toHaveLength(1);
    wake!.fire("click");
    await harness.settle();
    expect(harness.calls.at(-1)).toMatchObject({ path: "/api/rooms/%23ABCD/wake", method: "POST" });
    expect(harness.byId("notice").hidden).toBe(false);
  });
});

describe("view page end and reopen", () => {
  it("names the button as ending the room, asks with a way back, and offers Reopen on an ended room", async () => {
    const harness = fakeBrowser("tok9", { language: "ja-JP" });
    const room = { code: "#ABCD", topic: "plan", closed: false, members: [], messages: [], ai_replies_left: 3, status_line: "" };
    harness.routes["/api/rooms"] = { ok: true, rooms: [{ code: "#ABCD", topic: "plan", ai_count: 1, active: true, closed: false, updated_at: 1, project: "p" }] };
    harness.routes["/api/rooms/%23ABCD"] = { ok: true, room };
    harness.run();
    await harness.settle();
    expect(harness.byId("close-room").textContent).toBe("\u3053\u306e\u30eb\u30fc\u30e0\u3092\u7d42\u4e86"); // このルームを終了
    expect(harness.byId("close-room").hidden).toBe(false);
    expect(harness.byId("reopen-room").hidden).toBe(true);

    harness.emit("room", { ...room, closed: true });
    expect(harness.byId("close-room").hidden).toBe(true);
    expect(harness.byId("reopen-room").hidden).toBe(false);
    harness.byId("reopen-room").fire("click");
    await harness.settle();
    expect(harness.calls.some((c) => c.path === "/api/rooms/%23ABCD/reopen" && c.method === "POST")).toBe(true);
  });
});

describe("view page language and turn line", () => {
  const room = {
    code: "#ABCD",
    topic: "login",
    closed: false,
    members: [
      { name: "Claude", client: "claude-code", project: null, chat_title: null, active: true, last_activity: 1 },
      { name: "Antigravity", client: "antigravity", project: null, chat_title: null, active: false, last_activity: 1 },
    ],
    messages: [{ seq: 1, from: "You", via: "Claude", human: true, to: "everyone", body: "fix it", attachments: [], done: false, at: 0 }],
    ai_replies_left: 0,
    status_line: "The AIs are waiting for you to say something.",
  };
  const rooms = [
    { code: "#ABCD", topic: "login", ai_count: 2, active: true, closed: false, updated_at: 1, who: "", names: ["Claude", "Antigravity"], waiting_for_you: true },
    { code: "#OLD1", topic: "old", ai_count: 1, active: false, closed: true, updated_at: 1, who: "", names: ["Claude"], waiting_for_you: false },
  ];

  it("speaks Japanese when the browser is Japanese, and says it is your turn", async () => {
    const harness = fakeBrowser("tok123", { language: "ja-JP" });
    harness.routes["/api/rooms"] = { ok: true, rooms };
    harness.routes["/api/rooms/%23ABCD"] = { ok: true, room };
    harness.run();
    await harness.settle();
    expect(harness.find((e) => e.tag === "button" && e.textContent === "\u547c\u3073\u623b\u3059")).toBeTruthy();
    expect(harness.find((e) => e.className === "msg-from")?.textContent).toBe("\u3042\u306a\u305f");
    expect(harness.find((e) => e.className === "msg-via")?.textContent).toBe("Claude \u306e\u30c1\u30e3\u30c3\u30c8\u304b\u3089");
    expect(harness.find((e) => e.className === "turn now")?.textContent).toBe("\u3042\u306a\u305f\u306e\u756a\u3067\u3059");
    expect(harness.findAll((e) => e.className === "sec").map((e) => e.textContent)).toEqual(["\u52d5\u3044\u3066\u3044\u308b\u30eb\u30fc\u30e0", "\u524d\u306e\u30eb\u30fc\u30e0"]);
    expect(harness.find((e) => e.className.split(" ").includes("wait"))?.text()).toContain("\u3042\u306a\u305f\u306e\u756a\u3067\u3059");
  });

  it("stays in English otherwise and counts the replies left", async () => {
    const harness = fakeBrowser("tok123");
    harness.routes["/api/rooms"] = { ok: true, rooms };
    harness.routes["/api/rooms/%23ABCD"] = { ok: true, room: { ...room, ai_replies_left: 4 } };
    harness.run();
    await harness.settle();
    expect(harness.find((e) => e.className === "turn")?.textContent).toBe("4 more replies before your turn");
    expect(harness.find((e) => e.className === "msg-from")?.textContent).toBe("You");
  });
});

describe("view page theme", () => {
  it("opens white even when the OS is dark, and keeps a picked theme", () => {
    const first = fakeBrowser("tok123", {}, true);
    first.run();
    expect(first.root.getAttribute("data-theme")).toBe("light");
    expect(first.find((e) => e.getAttribute("data-mode") === "light")?.getAttribute("aria-pressed")).toBe("true");

    const picked = fakeBrowser("tok123", {}, true);
    picked.storage.set("handin-theme", "auto");
    picked.run();
    expect(picked.root.getAttribute("data-theme")).toBe("dark");
  });
});

describe("wake launch", () => {
  it("passes the prompt as its own argument or variable, never inside a shell line", () => {
    const prompt = `#ABCD"; rm -rf ~; echo "`;
    const win = buildWakeLaunch("win32", "node", "cli.js", prompt)!;
    expect(win.args).toEqual(["cli.js", "claude", prompt]);
    const mac = buildWakeLaunch("darwin", "node", "cli.js", prompt)!;
    expect(mac.args.join(" ")).not.toContain("rm -rf");
    expect(mac.env["HANDIN_WAKE_CMD"]).toContain(`'#ABCD"; rm -rf ~; echo "'`);
    const linux = buildWakeLaunch("linux", "node", "cli.js", prompt)!;
    expect(linux.args.at(-1)).toBe(prompt);
    expect(buildWakeLaunch("aix", "node", "cli.js", prompt)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A small fake DOM: enough for the view script, and it refuses HTML parsing.
// ---------------------------------------------------------------------------

class FakeEl {
  tag: string;
  className = "";
  hidden = false;
  children: FakeEl[] = [];
  attrs: Record<string, string> = {};
  listeners: Record<string, Array<(ev: unknown) => void>> = {};
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  private _text = "";
  id: string;
  constructor(tag: string, id = "") {
    this.tag = tag;
    this.id = id;
  }
  get textContent(): string {
    return this.children.length ? this.children.map((c) => c.textContent).join("") : this._text;
  }
  set textContent(v: string) {
    this.children = [];
    this._text = String(v);
  }
  set innerHTML(_v: string) {
    throw new Error("innerHTML must not be used");
  }
  text(): string {
    return this.textContent;
  }
  get tagName(): string {
    return this.tag.toUpperCase();
  }
  parentNode: FakeEl | null = null;
  src = "";
  href = "";
  download = "";
  focus(): void {}
  click(): void {
    this.fire("click");
  }
  appendChild(c: FakeEl): FakeEl {
    this.children.push(c);
    c.parentNode = this;
    return c;
  }
  removeChild(c: FakeEl): FakeEl {
    this.children = this.children.filter((x) => x !== c);
    c.parentNode = null;
    return c;
  }
  replaceChildren(...c: FakeEl[]): void {
    this.children = c;
    this._text = "";
  }
  setAttribute(k: string, v: string): void {
    this.attrs[k] = String(v);
  }
  getAttribute(k: string): string | null {
    return this.attrs[k] ?? null;
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    (this.listeners[type] ??= []).push(fn);
  }
  fire(type: string): void {
    for (const fn of this.listeners[type] ?? []) fn({ target: this });
  }
  walk(): FakeEl[] {
    return [this, ...this.children.flatMap((c) => c.walk())];
  }
}

function fakeBrowser(token: string, nav: Record<string, unknown> = {}, osDark = false) {
  const ids = ["boot", "theme", "settings-btn", "settings", "rooms", "members", "close-room", "timeline", "room-code", "room-topic", "status", "main", "placeholder", "live", "notice", "reopen-room"];
  const byIdMap = new Map(ids.map((id) => [id, new FakeEl("div", id)]));
  byIdMap.get("boot")!.setAttribute("data-token", token);
  for (const mode of ["light", "dark", "auto"]) {
    const b = new FakeEl("button");
    b.setAttribute("data-mode", mode);
    byIdMap.get("theme")!.appendChild(b);
  }
  const root = new FakeEl("html");
  const body = new FakeEl("body");
  const all = () => [...byIdMap.values(), body].flatMap((e) => e.walk());
  const created: string[] = [];
  const calls: Array<{ path: string; method: string; headers: Record<string, string> }> = [];
  const routes: Record<string, unknown> = {};
  const streams: string[] = [];
  const sources: Array<{ listeners: Record<string, (ev: { data: string }) => void> }> = [];
  const document = {
    getElementById: (id: string) => byIdMap.get(id) ?? null,
    createElement: (tag: string) => {
      created.push(tag);
      return new FakeEl(tag);
    },
    createTextNode: (text: string) => {
      created.push("#text");
      const t = new FakeEl("#text");
      t.textContent = text;
      return t;
    },
    addEventListener: () => {},
    body,
    querySelector: (sel: string) => all().find((e) => e.className.split(" ").includes(sel.replace(/^\./, ""))) ?? null,
    documentElement: root,
  };
  const fetch = (path: string, opts: { method?: string; headers: Record<string, string> }) => {
    calls.push({ path, method: opts.method ?? "GET", headers: opts.headers });
    const hit = routes[path] as { text?: string; headers?: Record<string, string> } | undefined;
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: (k: string) => hit?.headers?.[k] ?? null },
      json: () => Promise.resolve(routes[path] ?? { ok: false }),
      text: () => Promise.resolve(hit?.text ?? ""),
      blob: () => Promise.reject(new Error("no blobs in this fake")),
    });
  };
  class EventSource {
    listeners: Record<string, (ev: { data: string }) => void> = {};
    onerror: (() => void) | null = null;
    constructor(url: string) {
      streams.push(url);
      sources.push(this);
    }
    addEventListener(type: string, fn: (ev: { data: string }) => void) {
      this.listeners[type] = fn;
    }
    close() {}
  }
  const window = { matchMedia: () => ({ matches: osDark }), confirm: () => true };
  const storage = new Map<string, string>();
  const localStorage = { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) };
  return {
    root,
    storage,
    routes,
    calls,
    created,
    streams,
    byId: (id: string) => byIdMap.get(id)!,
    find: (pred: (e: FakeEl) => boolean) => all().find(pred),
    findAll: (pred: (e: FakeEl) => boolean) => all().filter(pred),
    emit: (type: string, data: unknown) => sources.at(-1)!.listeners[type]!({ data: JSON.stringify(data) }),
    run: () =>
      new Function("document", "window", "fetch", "EventSource", "localStorage", "navigator", "setInterval", VIEW_SCRIPT)(
        document,
        window,
        fetch,
        EventSource,
        localStorage,
        nav,
        () => 0,
      ),
    settle: async () => {
      for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
    },
  };
}
