import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { upsertAgentsMdSnippet } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "handin-onboard-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d) await rm(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("1-command zero-browser onboarding helpers", () => {
  it("inserts AGENTS.md pair protocol without touching existing content and stays idempotent", async () => {
    const dir = await makeTempDir();
    const agentsPath = join(dir, "AGENTS.md");
    await writeFile(agentsPath, "# My Repo\n\nExisting custom rule.\n", "utf8");

    const first = await upsertAgentsMdSnippet(dir, "my-app");
    expect(first.created).toBe(false);
    expect(first.updated).toBe(true);

    const content1 = await readFile(agentsPath, "utf8");
    expect(content1).toContain("Existing custom rule.");
    expect(content1).toContain("## handin Group Chat Protocol (my-app)");
    expect(content1).toContain("handin_rooms");
    expect(content1).toContain("handin_join");

    const second = await upsertAgentsMdSnippet(dir, "my-app");
    expect(second.updated).toBe(false);
    const content2 = await readFile(agentsPath, "utf8");
    expect(content2.match(/<!-- handin:start -->/g)).toHaveLength(1);
  });
});
