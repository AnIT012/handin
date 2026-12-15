import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { npxCacheModules, stableCliEntry } from "../src/cli/stable-install.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "handin-stable-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function fakeNpxInstall(version = "0.3.0"): Promise<string> {
  const modules = join(root, "npm-cache", "_npx", "a1b2c3", "node_modules");
  const pkg = join(modules, "handin");
  await mkdir(join(pkg, "dist", "cli"), { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "handin", version }), "utf8");
  await writeFile(join(pkg, "dist", "cli", "index.js"), "// cli", "utf8");
  await mkdir(join(modules, "zod"), { recursive: true });
  await writeFile(join(modules, "zod", "index.js"), "// dep", "utf8");
  return join(pkg, "dist", "cli", "index.js");
}

const exists = (p: string) => access(p).then(() => true, () => false);

describe("setup never writes npx's temporary cache into settings", () => {
  it("copies the package and its dependencies out of the npx cache, once per version", async () => {
    const entry = await fakeNpxInstall();
    expect(npxCacheModules(entry)).toBe(join(root, "npm-cache", "_npx", "a1b2c3", "node_modules"));
    const home = join(root, "home");

    const dry = await stableCliEntry(entry, { dryRun: true, home });
    expect(dry.entry).toBe(join(home, "app", "0.3.0", "node_modules", "handin", "dist", "cli", "index.js"));
    expect(dry.note).toMatch(/would copy/);
    expect(await exists(join(home, "app"))).toBe(false); // a dry run writes nothing

    const first = await stableCliEntry(entry, { home });
    expect(first.entry).toBe(dry.entry);
    expect(first.entry).not.toContain("_npx");
    expect(await readFile(first.entry, "utf8")).toBe("// cli");
    expect(await exists(join(home, "app", "0.3.0", "node_modules", "zod", "index.js"))).toBe(true);
    expect(first.note).toMatch(/copied itself/);

    // npm clears its cache: the copy keeps working, and setup again reuses it without a note.
    await rm(join(root, "npm-cache"), { recursive: true, force: true });
    expect(await exists(first.entry)).toBe(true);
    const again = await stableCliEntry(await fakeNpxInstall(), { home });
    expect(again).toEqual({ entry: first.entry, copiedTo: join(home, "app", "0.3.0", "node_modules"), note: null });
  });

  it("leaves a global or local install as it is, and says how to fix it when the copy fails", async () => {
    const globalEntry = join(root, "npm", "node_modules", "handin", "dist", "cli", "index.js");
    expect(await stableCliEntry(globalEntry, { home: join(root, "home") })).toEqual({ entry: globalEntry, copiedTo: null, note: null });

    // No package.json beside it: the copy cannot be made, so the old path is kept with a clear way out.
    const broken = join(root, "npm-cache", "_npx", "zz", "node_modules", "handin", "dist", "cli", "index.js");
    const res = await stableCliEntry(broken, { home: join(root, "home") });
    expect(res.entry).toBe(broken);
    expect(res.note).toMatch(/npm install -g handin/);
  });
});
