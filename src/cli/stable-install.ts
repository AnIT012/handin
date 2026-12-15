/**
 * `npx handin` runs from npm's temporary cache (`.../_npx/<hash>/node_modules/handin/...`). Setup
 * writes the running file's path into each app's MCP settings and hooks, and npm may clear that
 * cache later, which silently breaks them. So when setup runs from that cache, it first copies the
 * package (with its dependencies) to a folder of its own and writes that path instead.
 */
import { access, cp, mkdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";

export interface StableEntry {
  /** The path to write into settings. */
  entry: string;
  /** Set when the entry was (or, in a dry run, would be) copied out of npx's cache. */
  copiedTo: string | null;
  /** One line for the user, or null when there is nothing to say. */
  note: string | null;
}

export function handinHome(): string {
  return process.env["HANDIN_HOME"]?.trim() || join(homedir(), ".handin-global");
}

/** The `node_modules` folder of an npx cache install that holds `cliEntry`, or null if it is not one. */
export function npxCacheModules(cliEntry: string): string | null {
  const parts = resolve(cliEntry).split(/[\\/]/);
  if (!parts.includes("_npx")) return null;
  // <cache>/_npx/<hash>/node_modules/handin/dist/cli/index.js
  const modules = resolve(dirname(cliEntry), "..", "..", "..");
  return basename(modules) === "node_modules" ? modules : null;
}

export async function stableCliEntry(cliEntry: string, opts: { dryRun?: boolean; home?: string } = {}): Promise<StableEntry> {
  const modules = npxCacheModules(cliEntry);
  if (!modules) return { entry: cliEntry, copiedTo: null, note: null };
  const fallback = (why: string): StableEntry => ({
    entry: cliEntry,
    copiedTo: null,
    note:
      `handin is running from npx's temporary cache and could not copy itself to a lasting folder (${why}). ` +
      "The settings point into that cache, which npm may clear later. To make them last, run `npm install -g handin`, then `handin`.",
  });
  try {
    const pkg = JSON.parse(await readFile(resolve(dirname(cliEntry), "..", "..", "package.json"), "utf8")) as { version?: string };
    const version = String(pkg.version ?? "0").replace(/[^0-9A-Za-z.+-]/g, "_");
    const target = join(opts.home ?? handinHome(), "app", version, "node_modules");
    const entry = join(target, relative(modules, cliEntry));
    const note = `handin copied itself out of npx's temporary cache to ${dirname(target)}, so the settings keep working after npm clears that cache.`;
    if (opts.dryRun) return { entry, copiedTo: target, note: note.replace("handin copied itself", "handin would copy itself") };
    // The same version is already there (a second setup, or another app wired earlier): use it as it is.
    if (await exists(entry)) return { entry, copiedTo: target, note: null };
    // Copy beside the target first and move it into place, so a cut-off copy is never used.
    const tmp = `${target}.tmp-${process.pid}`;
    await rm(tmp, { recursive: true, force: true });
    await mkdir(dirname(target), { recursive: true });
    await cp(modules, tmp, { recursive: true, dereference: true });
    await rename(tmp, target);
    return { entry, copiedTo: target, note };
  } catch (e) {
    return fallback(e instanceof Error ? e.message : String(e));
  }
}

async function exists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}
