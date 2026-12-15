import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendEvent,
  initRoom,
  loadRoom,
  makeId,
  saveArtifact,
  SecretGuardError,
  sweepExpiredLeases,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "handin-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

describe("Append-only folder store guardrails", () => {
  it("stores every event as a separate immutable file and compiles STATE.md", async () => {
    const dir = await makeTempDir();
    const t0 = 1_765_760_000_000;
    const { roomDir } = await initRoom(dir, { name: "my-saas", nowMs: t0 });

    await appendEvent(
      dir,
      {
        event_id: makeId("evt", t0 + 10),
        kind: "role_joined",
        actor: "coder",
        at: t0 + 10,
        role: "coder",
        client: "claude-code",
      },
      t0 + 10,
    );

    const taskId = makeId("tsk", t0 + 20);
    await appendEvent(
      dir,
      {
        event_id: makeId("evt", t0 + 20),
        kind: "task_created",
        actor: "human",
        at: t0 + 20,
        task_id: taskId,
        thread_id: "thr_main",
        owner: "coder",
        after: [],
        next: "human",
        hop_count: 1,
        max_hops: 5,
        goal: "Build dark mode toggle",
        constraints: [],
      },
      t0 + 20,
    );

    const files = (await readdir(join(roomDir, "events"))).filter((f) => f.endsWith(".json"));
    expect(files).toHaveLength(3);

    const { projection } = await loadRoom(dir, t0 + 30);
    expect(projection.event_count).toBe(3);
    expect(projection.tasks[taskId]?.goal).toBe("Build dark mode toggle");

    const stateMd = await readFile(join(roomDir, "STATE.md"), "utf8");
    expect(stateMd).toContain("# handin STATE — my-saas");
    expect(stateMd).toContain("Build dark mode toggle");
  });

  it("refuses to write events or artifacts containing secrets (0 files written on block)", async () => {
    const dir = await makeTempDir();
    const t0 = 1_765_760_000_000;
    const { roomDir } = await initRoom(dir, { name: "secret-test", nowMs: t0 });

    const beforeEvents = await readdir(join(roomDir, "events"));
    const beforeArtifacts = await readdir(join(roomDir, "artifacts"));

    await expect(
      appendEvent(
        dir,
        {
          event_id: makeId("evt", t0 + 10),
          kind: "task_created",
          actor: "human",
          at: t0 + 10,
          task_id: makeId("tsk", t0 + 10),
          thread_id: "thr_leak",
          owner: "coder",
          after: [],
          next: "human",
          hop_count: 1,
          max_hops: 5,
          goal: "Use key sk-ant-api03-1234567890abcdefghij1234567890",
          constraints: [],
        },
        t0 + 10,
      ),
    ).rejects.toThrow(SecretGuardError);

    await expect(
      saveArtifact(dir, {
        filename: ".env.local",
        content: "PORT=3000",
        nowMs: t0 + 20,
      }),
    ).rejects.toThrow(SecretGuardError);

    expect(await readdir(join(roomDir, "events"))).toEqual(beforeEvents);
    expect(await readdir(join(roomDir, "artifacts"))).toEqual(beforeArtifacts);
  });

  it("saves clean binary PNG artifacts and sweeps expired agent leases cleanly", async () => {
    const dir = await makeTempDir();
    const t0 = 1_765_760_000_000;
    await initRoom(dir, {
      name: "media-test",
      policy: { lease_ttl_ms: 5_000 },
      nowMs: t0,
    });

    // Minimal PNG header + NUL bytes
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const saved = await saveArtifact(dir, {
      filename: "ad-banner.png",
      content: pngBytes,
      nowMs: t0 + 10,
    });
    expect(saved.relative_path).toMatch(/^artifacts\/art_.*_ad-banner\.png$/);
    expect(saved.bytes).toBe(pngBytes.length);

    const taskId = makeId("tsk", t0 + 20);
    await appendEvent(
      dir,
      {
        event_id: makeId("evt", t0 + 20),
        kind: "task_created",
        actor: "human",
        at: t0 + 20,
        task_id: taskId,
        thread_id: "thr_crash",
        owner: "debugger",
        after: [],
        next: "human",
        hop_count: 1,
        max_hops: 5,
        goal: "Inspect UI screenshot",
        constraints: [],
      },
      t0 + 20,
    );
    await appendEvent(
      dir,
      {
        event_id: makeId("evt", t0 + 30),
        kind: "task_claimed",
        actor: "debugger",
        at: t0 + 30,
        task_id: taskId,
        role: "debugger",
        lease_expires_at: t0 + 5_030,
        locked_paths: ["src/banner.tsx"],
      },
      t0 + 30,
    );

    const swept = await sweepExpiredLeases(dir, t0 + 6_000);
    expect(swept.expiredCount).toBe(1);
    expect(swept.projection.tasks[taskId]?.state).toBe("blocked");
    expect(swept.projection.tasks[taskId]?.pause_reason).toBe("lease_expired");
    expect(Object.keys(swept.projection.active_locks)).toHaveLength(0);
  });
});
