import { describe, expect, it } from "vitest";
import {
  DEFAULT_POLICY,
  detectExpiredLeases,
  listReadyTasks,
  planCancelTask,
  planClaimTask,
  planSubmitTask,
  projectRoom,
  renderStateMarkdown,
  type RoomEvent,
} from "../src/index.js";

const T0 = 1_765_760_000_000;

function baseRoomEvents(maxHops = 5): RoomEvent[] {
  return [
    {
      event_id: "evt_001",
      kind: "room_created",
      actor: "human",
      at: T0,
      room_id: "rm_test",
      name: "demo-app",
      policy: { ...DEFAULT_POLICY, max_hops: maxHops },
    },
    {
      event_id: "evt_002",
      kind: "role_joined",
      actor: "coder",
      at: T0 + 10,
      role: "coder",
      client: "claude-code",
    },
    {
      event_id: "evt_003",
      kind: "role_joined",
      actor: "debugger",
      at: T0 + 20,
      role: "debugger",
      client: "antigravity",
    },
  ];
}

describe("Core state machine guardrails", () => {
  it("parallel split + join stays blocked until BOTH upstream tasks are done", () => {
    const events: RoomEvent[] = [
      ...baseRoomEvents(),
      {
        event_id: "evt_004",
        kind: "task_created",
        actor: "human",
        at: T0 + 100,
        task_id: "tsk_code",
        thread_id: "thr_launch",
        owner: "coder",
        after: [],
        next: "debugger",
        hop_count: 1,
        max_hops: 5,
        goal: "Implement signup form",
        constraints: [],
      },
      {
        event_id: "evt_005",
        kind: "task_created",
        actor: "human",
        at: T0 + 101,
        task_id: "tsk_ad",
        thread_id: "thr_launch",
        owner: "designer",
        after: [],
        next: "debugger",
        hop_count: 1,
        max_hops: 5,
        goal: "Generate launch ad banner",
        constraints: [],
      },
      {
        event_id: "evt_006",
        kind: "task_created",
        actor: "human",
        at: T0 + 102,
        task_id: "tsk_join",
        thread_id: "thr_launch",
        owner: "debugger",
        after: ["tsk_code", "tsk_ad"],
        next: "human",
        hop_count: 2,
        max_hops: 5,
        goal: "Verify signup page with launch banner",
        constraints: [],
      },
    ];

    // Before either completes, tsk_join is NOT claimable.
    let proj = projectRoom(events, T0 + 200);
    expect(listReadyTasks(proj, "debugger")).toHaveLength(0);
    const earlyClaim = planClaimTask(proj, {
      task_id: "tsk_join",
      role: "debugger",
      now_ms: T0 + 200,
      event_id: "evt_fail",
    });
    expect(earlyClaim.ok).toBe(false);
    if (!earlyClaim.ok) expect(earlyClaim.code).toBe("DEPENDENCIES_UNMET");

    // Complete only tsk_code — tsk_join must STILL wait for tsk_ad.
    events.push(
      {
        event_id: "evt_007",
        kind: "task_claimed",
        actor: "coder",
        at: T0 + 300,
        task_id: "tsk_code",
        role: "coder",
        lease_expires_at: T0 + 300 + DEFAULT_POLICY.lease_ttl_ms,
        locked_paths: ["src/signup.tsx"],
      },
      {
        event_id: "evt_008",
        kind: "task_submitted",
        actor: "coder",
        at: T0 + 400,
        task_id: "tsk_code",
        role: "coder",
        result_summary: "Implemented signup form",
        touched_files: ["src/signup.tsx"],
        artifacts: [],
        forced_human_reason: null,
        target_state: "done",
      },
    );
    proj = projectRoom(events, T0 + 400);
    expect(listReadyTasks(proj, "debugger")).toHaveLength(0);

    // Now complete tsk_ad — tsk_join unlocks immediately.
    events.push(
      {
        event_id: "evt_009",
        kind: "task_claimed",
        actor: "designer",
        at: T0 + 410,
        task_id: "tsk_ad",
        role: "designer",
        lease_expires_at: T0 + 410 + DEFAULT_POLICY.lease_ttl_ms,
        locked_paths: [],
      },
      {
        event_id: "evt_010",
        kind: "task_submitted",
        actor: "designer",
        at: T0 + 500,
        task_id: "tsk_ad",
        role: "designer",
        result_summary: "Banner exported",
        touched_files: [],
        artifacts: ["artifacts/art_banner.png"],
        forced_human_reason: null,
        target_state: "done",
      },
    );
    proj = projectRoom(events, T0 + 500);
    const ready = listReadyTasks(proj, "debugger");
    expect(ready.map((t) => t.id)).toEqual(["tsk_join"]);
  });

  it("forces awaiting_human when hop_count reaches max_hops even if next targets another AI", () => {
    const events: RoomEvent[] = [
      ...baseRoomEvents(2),
      {
        event_id: "evt_004",
        kind: "task_created",
        actor: "human",
        at: T0 + 100,
        task_id: "tsk_hop2",
        thread_id: "thr_bug",
        owner: "coder",
        after: [],
        next: "debugger",
        hop_count: 2,
        max_hops: 2,
        goal: "Apply final fix",
        constraints: [],
      },
      {
        event_id: "evt_005",
        kind: "task_claimed",
        actor: "coder",
        at: T0 + 200,
        task_id: "tsk_hop2",
        role: "coder",
        lease_expires_at: T0 + 200 + DEFAULT_POLICY.lease_ttl_ms,
        locked_paths: ["src/app.ts"],
      },
    ];

    const proj = projectRoom(events, T0 + 300);
    const plan = planSubmitTask(proj, {
      task_id: "tsk_hop2",
      role: "coder",
      result_summary: "Fixed null check",
      touched_files: ["src/app.ts"],
      next_goal: "Please re-verify in browser",
      now_ms: T0 + 300,
      make_event_id: () => "evt_006",
      make_task_id: () => "tsk_should_not_spawn",
    });

    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.value.submitted.target_state).toBe("awaiting_human");
      expect(plan.value.submitted.forced_human_reason).toBe("hop_limit");
      expect(plan.value.spawned_next).toBeNull();
    }
  });

  it("blocks simultaneous write locks on the same file path until released or expired", () => {
    const events: RoomEvent[] = [
      ...baseRoomEvents(),
      {
        event_id: "evt_004",
        kind: "task_created",
        actor: "human",
        at: T0 + 100,
        task_id: "tsk_1",
        thread_id: "thr_a",
        owner: "coder",
        after: [],
        next: "human",
        hop_count: 1,
        max_hops: 5,
        goal: "Edit auth callback",
        constraints: [],
      },
      {
        event_id: "evt_005",
        kind: "task_created",
        actor: "human",
        at: T0 + 101,
        task_id: "tsk_2",
        thread_id: "thr_b",
        owner: "debugger",
        after: [],
        next: "human",
        hop_count: 1,
        max_hops: 5,
        goal: "Also touch auth callback",
        constraints: [],
      },
      {
        event_id: "evt_006",
        kind: "task_claimed",
        actor: "coder",
        at: T0 + 200,
        task_id: "tsk_1",
        role: "coder",
        lease_expires_at: T0 + 200 + 60_000,
        locked_paths: ["./src/auth/callback.ts"],
      },
    ];

    // While lease is active, debugger cannot lock the same normalized path.
    const activeProj = projectRoom(events, T0 + 210);
    const conflict = planClaimTask(activeProj, {
      task_id: "tsk_2",
      role: "debugger",
      locked_paths: ["src\\auth\\callback.ts"],
      now_ms: T0 + 210,
      event_id: "evt_conflict",
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.code).toBe("FILE_LOCK_CONFLICT");

    // After lease expires (injected clock `nowMs`), lock is freed and crash detector fires.
    const expiredNow = T0 + 200 + 60_001;
    const expiredProj = projectRoom(events, expiredNow);
    const expiredEvents = detectExpiredLeases(expiredProj, expiredNow, () => "evt_exp");
    expect(expiredEvents).toHaveLength(1);
    expect(expiredEvents[0]?.task_id).toBe("tsk_1");

    const afterExpiry = planClaimTask(expiredProj, {
      task_id: "tsk_2",
      role: "debugger",
      locked_paths: ["src/auth/callback.ts"],
      now_ms: expiredNow,
      event_id: "evt_ok",
    });
    expect(afterExpiry.ok).toBe(true);
  });

  it("refuses direct cancel of an in_progress task until it is paused first", () => {
    const events: RoomEvent[] = [
      ...baseRoomEvents(),
      {
        event_id: "evt_004",
        kind: "task_created",
        actor: "human",
        at: T0 + 100,
        task_id: "tsk_run",
        thread_id: "thr_a",
        owner: "coder",
        after: [],
        next: "human",
        hop_count: 1,
        max_hops: 5,
        goal: "Refactor router",
        constraints: [],
      },
      {
        event_id: "evt_005",
        kind: "task_claimed",
        actor: "coder",
        at: T0 + 200,
        task_id: "tsk_run",
        role: "coder",
        lease_expires_at: T0 + 200 + 60_000,
        locked_paths: [],
      },
    ];

    const projRunning = projectRoom(events, T0 + 210);
    const directCancel = planCancelTask(projRunning, {
      task_id: "tsk_run",
      actor: "human",
      reason: "Accidental click",
      now_ms: T0 + 210,
      event_id: "evt_cancel_fail",
    });
    expect(directCancel.ok).toBe(false);
    if (!directCancel.ok) expect(directCancel.code).toBe("PAUSE_REQUIRED_BEFORE_CANCEL");

    // Pause first, then cancel succeeds.
    events.push({
      event_id: "evt_006",
      kind: "task_paused",
      actor: "human",
      at: T0 + 220,
      task_id: "tsk_run",
      reason: "human_paused",
      decision_prompt: "Confirm cancel or resume",
      target_state: "awaiting_human",
    });
    const projPaused = projectRoom(events, T0 + 230);
    const safeCancel = planCancelTask(projPaused, {
      task_id: "tsk_run",
      actor: "human",
      reason: "No longer needed",
      now_ms: T0 + 230,
      event_id: "evt_cancel_ok",
    });
    expect(safeCancel.ok).toBe(true);
  });

  it("rebinds a role cleanly 2 months later and renders compact STATE.md", () => {
    const twoMonthsMs = 60 * 24 * 60 * 60 * 1000;
    const events: RoomEvent[] = [
      ...baseRoomEvents(),
      {
        event_id: "evt_004",
        kind: "role_joined",
        actor: "coder",
        at: T0 + twoMonthsMs,
        role: "coder",
        client: "claude-code-fresh-session",
      },
    ];
    const proj = projectRoom(events, T0 + twoMonthsMs);
    expect(proj.roles["coder"]?.client).toBe("claude-code-fresh-session");
    expect(proj.roles["coder"]?.joined_at).toBe(T0 + 10);

    const md = renderStateMarkdown(proj);
    expect(md).toContain("# handin STATE — demo-app");
    expect(md).toContain("claude-code-fresh-session");
  });
});
