import { mkdtemp, rm } from "node:fs/promises";
import { watch } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { safeWatch } from "../src/store/safe-watch.js";

describe("safeWatch", () => {
  it("survives the error a watched folder raises on Windows when it is removed, where a bare fs.watch would throw", async () => {
    const dir = await mkdtemp(join(tmpdir(), "handin-watch-"));
    try {
      const bare = watch(dir, () => {});
      expect(() => bare.emit("error", Object.assign(new Error("EPERM"), { code: "EPERM" }))).toThrow();
      bare.close();
      const w = safeWatch(dir, () => {});
      expect(w).not.toBeNull();
      expect(() => w!.emit("error", Object.assign(new Error("EPERM"), { code: "EPERM" }))).not.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it("returns null instead of throwing for a folder that cannot be watched", () => {
    expect(safeWatch(join(tmpdir(), "handin-no-such-folder-" + Date.now()), () => {})).toBeNull();
  });
});
