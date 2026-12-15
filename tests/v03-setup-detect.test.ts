import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { detectClients } from "../src/cli/clients.js";
import { firstRunGuide } from "../src/cli/onboarding.js";

const made: string[] = [];
afterEach(async () => { for (const d of made.splice(0)) await rm(d, { recursive: true, force: true }); });

describe("setup on a PC where an app has never had an MCP server added", () => {
  it("still finds the app by its own folder", async () => {
    const home = await mkdtemp(join(tmpdir(), "handin-detect-"));
    made.push(home);
    const saved = { APPDATA: process.env["APPDATA"], LOCALAPPDATA: process.env["LOCALAPPDATA"] };
    process.env["APPDATA"] = join(home, "AppData", "Roaming");
    process.env["LOCALAPPDATA"] = join(home, "AppData", "Local");
    try {
      // Seen: Cursor installed with ~/.cursor but no mcp.json, so setup said nothing about it.
      await mkdir(join(home, ".cursor"), { recursive: true });
      await mkdir(join(home, ".codex"), { recursive: true });
      let found = await detectClients(home);
      const by = (id: string) => found.find((c) => c.id === id)!;
      expect(by("cursor").installed).toBe(true);
      expect(by("codex").installed).toBe(true);
      // Not there at all: not found. Claude Code needs its own ~/.claude.json, not just a home folder.
      expect(by("claude-code").installed).toBe(false);
      expect(by("claude-desktop").installed).toBe(false);
      await writeFile(join(home, ".claude.json"), "{}", "utf8");
      found = await detectClients(home);
      expect(found.find((c) => c.id === "claude-code")!.installed).toBe(true);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  it("tells Codex users the one extra step, and only them", () => {
    expect(firstRunGuide(["Claude Code", "Codex"])[0]).toContain("/hooks");
    expect(firstRunGuide(["Claude Code", "Antigravity"])[0]).not.toContain("/hooks");
  });
});
