import {
  DEFAULT_POLICY,
  type ActiveLock,
  type GuardResult,
  type HandoffTarget,
  type LeaseExpiredEvent,
  type RoleName,
  type RoomEvent,
  type RoomProjection,
  type TaskClaimedEvent,
  type TaskCreatedEvent,
  type TaskRecord,
  type TaskSubmittedEvent,
} from "./types.js";

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

/**
 * Pure projection of immutable room events at a caller-supplied clock `nowMs`.
 * Core holds no wall clock (`Date.now()` is forbidden here) so timeouts and crash
 * recovery are deterministic under tests.
 */
export function projectRoom(
  events: readonly RoomEvent[],
  nowMs: number,
): RoomProjection {
  const projection: RoomProjection = {
    room_id: "",
    name: "",
    policy: { ...DEFAULT_POLICY },
    roles: {},
    tasks: {},
    task_order: [],
    active_locks: {},
    event_count: events.length,
    last_event_at: null,
  };

  for (const ev of events) {
    projection.last_event_at = ev.at;

    switch (ev.kind) {
      case "room_created": {
        projection.room_id = ev.room_id;
        projection.name = ev.name;
        projection.policy = { ...ev.policy };
        break;
      }

      case "role_joined": {
        const existing = projection.roles[ev.role];
        projection.roles[ev.role] = {
          role: ev.role,
          client: ev.client,
          joined_at: existing ? existing.joined_at : ev.at,
          last_seen_at: ev.at,
        };
        break;
      }

      case "task_created": {
        const record: TaskRecord = {
          id: ev.task_id,
          thread_id: ev.thread_id,
          owner: ev.owner,
          after: [...ev.after],
          next: ev.next,
          relay_with: ev.relay_with ?? null,
          state: "queued",
          hop_count: ev.hop_count,
          max_hops: ev.max_hops,
          goal: ev.goal,
          constraints: [...ev.constraints],
          touched_files: [],
          artifacts: [],
          result_summary: null,
          pause_reason: null,
          decision_prompt: null,
          lease: null,
          created_at: ev.at,
          updated_at: ev.at,
        };
        projection.tasks[ev.task_id] = record;
        projection.task_order.push(ev.task_id);
        break;
      }

      case "task_claimed": {
        const task = projection.tasks[ev.task_id];
        if (!task) break;
        task.state = "in_progress";
        task.lease = {
          holder: ev.role,
          claimed_at: ev.at,
          expires_at: ev.lease_expires_at,
          locked_paths: ev.locked_paths.map(normalizePath),
        };
        task.pause_reason = null;
        task.decision_prompt = null;
        task.updated_at = ev.at;
        break;
      }

      case "task_submitted": {
        const task = projection.tasks[ev.task_id];
        if (!task) break;
        task.state = ev.target_state;
        task.result_summary = ev.result_summary;
        task.touched_files = ev.touched_files.map(normalizePath);
        task.artifacts = [...ev.artifacts];
        task.pause_reason = ev.forced_human_reason;
        task.decision_prompt = ev.forced_human_reason
          ? "Review submitted handoff and approve or return with feedback."
          : null;
        task.lease = null;
        task.updated_at = ev.at;
        break;
      }

      case "task_paused": {
        const task = projection.tasks[ev.task_id];
        if (!task) break;
        task.state = ev.target_state;
        task.pause_reason = ev.reason;
        task.decision_prompt = ev.decision_prompt;
        task.lease = null;
        task.updated_at = ev.at;
        break;
      }

      case "task_approved": {
        const task = projection.tasks[ev.task_id];
        if (!task) break;
        task.state = "done";
        task.pause_reason = null;
        task.decision_prompt = null;
        if (ev.note) {
          task.result_summary = task.result_summary
            ? `${task.result_summary}\n[Human note] ${ev.note}`
            : `[Human note] ${ev.note}`;
        }
        task.lease = null;
        task.updated_at = ev.at;
        break;
      }

      case "task_retried": {
        const task = projection.tasks[ev.task_id];
        if (!task) break;
        task.state = "queued";
        if (ev.new_owner) {
          task.owner = ev.new_owner;
        }
        if (ev.note) {
          task.constraints = [...task.constraints, `Human feedback: ${ev.note}`];
        }
        task.pause_reason = null;
        task.decision_prompt = null;
        task.lease = null;
        task.updated_at = ev.at;
        break;
      }

      case "task_cancelled": {
        const task = projection.tasks[ev.task_id];
        if (!task) break;
        task.state = "cancelled";
        task.pause_reason = ev.reason;
        task.decision_prompt = null;
        task.lease = null;
        task.updated_at = ev.at;
        break;
      }

      case "lease_expired": {
        const task = projection.tasks[ev.task_id];
        if (!task) break;
        if (task.state === "in_progress") {
          task.state = "blocked";
          task.pause_reason = "lease_expired";
          task.decision_prompt =
            "Agent lease expired without submitting. Retry or restore snapshot.";
          task.lease = null;
          task.updated_at = ev.at;
        }
        break;
      }
    }
  }

  // Compute currently active (non-expired) write locks at `nowMs`.
  const activeLocks: Record<string, ActiveLock> = {};
  for (const id of projection.task_order) {
    const task = projection.tasks[id];
    if (!task || task.state !== "in_progress" || !task.lease) continue;
    if (task.lease.expires_at <= nowMs) continue;
    for (const p of task.lease.locked_paths) {
      activeLocks[p] = {
        path: p,
        task_id: task.id,
        holder: task.lease.holder,
        expires_at: task.lease.expires_at,
      };
    }
  }
  projection.active_locks = activeLocks;

  return projection;
}

export function areDependenciesSatisfied(
  projection: RoomProjection,
  task: TaskRecord,
): boolean {
  for (const depId of task.after) {
    const dep = projection.tasks[depId];
    if (!dep || dep.state !== "done") {
      return false;
    }
  }
  return true;
}

export function listReadyTasks(
  projection: RoomProjection,
  owner: HandoffTarget,
): TaskRecord[] {
  const ready: TaskRecord[] = [];
  for (const id of projection.task_order) {
    const task = projection.tasks[id];
    if (!task) continue;
    if (task.state !== "queued") continue;
    if (task.owner !== owner) continue;
    if (!areDependenciesSatisfied(projection, task)) continue;
    ready.push(task);
  }
  return ready;
}

export function detectExpiredLeases(
  projection: RoomProjection,
  nowMs: number,
  makeEventId: () => string,
): LeaseExpiredEvent[] {
  const expired: LeaseExpiredEvent[] = [];
  for (const id of projection.task_order) {
    const task = projection.tasks[id];
    if (!task || task.state !== "in_progress" || !task.lease) continue;
    if (task.lease.expires_at <= nowMs) {
      expired.push({
        event_id: makeEventId(),
        kind: "lease_expired",
        actor: "system",
        at: nowMs,
        task_id: task.id,
        expired_at: task.lease.expires_at,
      });
    }
  }
  return expired;
}

export interface ClaimPlanInput {
  task_id: string;
  role: RoleName;
  locked_paths?: string[];
  now_ms: number;
  event_id: string;
}

export function planClaimTask(
  projection: RoomProjection,
  input: ClaimPlanInput,
): GuardResult<TaskClaimedEvent> {
  const task = projection.tasks[input.task_id];
  if (!task) {
    return { ok: false, code: "TASK_NOT_FOUND", message: `Task ${input.task_id} not found.` };
  }
  if (task.state !== "queued") {
    return {
      ok: false,
      code: "INVALID_STATE",
      message: `Task ${task.id} is '${task.state}', expected 'queued'.`,
    };
  }
  if (task.owner !== input.role) {
    return {
      ok: false,
      code: "OWNER_MISMATCH",
      message: `Task ${task.id} belongs to '${task.owner}', not '${input.role}'.`,
    };
  }
  if (!areDependenciesSatisfied(projection, task)) {
    const pending = task.after.filter((id) => projection.tasks[id]?.state !== "done");
    return {
      ok: false,
      code: "DEPENDENCIES_UNMET",
      message: `Task ${task.id} is waiting on: ${pending.join(", ")}.`,
    };
  }

  const normalizedPaths = (input.locked_paths ?? []).map(normalizePath).filter(Boolean);
  for (const p of normalizedPaths) {
    const existing = projection.active_locks[p];
    if (existing && existing.task_id !== task.id) {
      return {
        ok: false,
        code: "FILE_LOCK_CONFLICT",
        message: `Path '${p}' is locked by '${existing.holder}' (task ${existing.task_id}).`,
      };
    }
  }

  return {
    ok: true,
    value: {
      event_id: input.event_id,
      kind: "task_claimed",
      actor: input.role,
      at: input.now_ms,
      task_id: task.id,
      role: input.role,
      lease_expires_at: input.now_ms + projection.policy.lease_ttl_ms,
      locked_paths: normalizedPaths,
    },
  };
}

export interface SubmitPlanInput {
  task_id: string;
  role: RoleName;
  result_summary: string;
  done?: boolean;
  touched_files?: string[];
  artifacts?: string[];
  next_goal?: string;
  now_ms: number;
  make_event_id: () => string;
  make_task_id: () => string;
}

export interface SubmitPlanOutput {
  submitted: TaskSubmittedEvent;
  spawned_next: TaskCreatedEvent | null;
}

/**
 * Plans a task submission and enforces the hard hop cap (`max_hops`).
 * Even if `task.next` targets another AI role, hitting `hop_count >= max_hops`
 * forces the task into `awaiting_human` instead of spawning an unbounded chain.
 */
export function planSubmitTask(
  projection: RoomProjection,
  input: SubmitPlanInput,
): GuardResult<SubmitPlanOutput> {
  const task = projection.tasks[input.task_id];
  if (!task) {
    return { ok: false, code: "TASK_NOT_FOUND", message: `Task ${input.task_id} not found.` };
  }
  if (task.state !== "in_progress") {
    return {
      ok: false,
      code: "INVALID_STATE",
      message: `Task ${task.id} is '${task.state}', expected 'in_progress'.`,
    };
  }
  if (!task.lease || task.lease.holder !== input.role) {
    return {
      ok: false,
      code: "LEASE_MISMATCH",
      message: `Role '${input.role}' does not hold the lease for task ${task.id}.`,
    };
  }
  if (task.lease.expires_at <= input.now_ms) {
    return {
      ok: false,
      code: "LEASE_EXPIRED",
      message: `Lease for task ${task.id} expired at ${task.lease.expires_at}.`,
    };
  }

  const touched = (input.touched_files ?? []).map(normalizePath).filter(Boolean);
  const artifacts = [...(input.artifacts ?? [])];

  // Explicit completion (`done: true` — collaboration met `done_criteria`):
  // Finish immediately as `done` without spawning another relay turn.
  if (input.done === true) {
    return {
      ok: true,
      value: {
        submitted: {
          event_id: input.make_event_id(),
          kind: "task_submitted",
          actor: input.role,
          at: input.now_ms,
          task_id: task.id,
          role: input.role,
          result_summary: input.result_summary.trim(),
          touched_files: touched,
          artifacts,
          forced_human_reason: null,
          target_state: "done",
        },
        spawned_next: null,
      },
    };
  }

  const nextIsHuman = task.next === "human";
  const hopCapReached = !nextIsHuman && task.hop_count >= task.max_hops;

  if (nextIsHuman || hopCapReached) {
    const forcedReason = hopCapReached ? "hop_limit" : "human_review";
    return {
      ok: true,
      value: {
        submitted: {
          event_id: input.make_event_id(),
          kind: "task_submitted",
          actor: input.role,
          at: input.now_ms,
          task_id: task.id,
          role: input.role,
          result_summary: input.result_summary.trim(),
          touched_files: touched,
          artifacts,
          forced_human_reason: forcedReason,
          target_state: "awaiting_human",
        },
        spawned_next: null,
      },
    };
  }

  // Next is another AI role and within hop cap: mark done and optionally spawn next baton.
  const submitted: TaskSubmittedEvent = {
    event_id: input.make_event_id(),
    kind: "task_submitted",
    actor: input.role,
    at: input.now_ms,
    task_id: task.id,
    role: input.role,
    result_summary: input.result_summary.trim(),
    touched_files: touched,
    artifacts,
    forced_human_reason: null,
    target_state: "done",
  };

  let spawnedNext: TaskCreatedEvent | null = null;
  const hasExistingDownstream = projection.task_order.some((id) =>
    projection.tasks[id]?.after.includes(task.id),
  );
  const cleanBaseGoal = task.goal.replace(
    /^(Continue collaboration with [^:]+:\s*|Follow up on [^:]+:\s*)+/i,
    "",
  );
  const autoRelayGoal =
    input.next_goal?.trim() ||
    (task.relay_with
      ? `Continue collaboration with ${input.role}: ${cleanBaseGoal}`
      : !hasExistingDownstream
        ? `Follow up on ${input.role}: ${cleanBaseGoal}`
        : "");

  if (autoRelayGoal.length > 0) {
    // If relay_with is active, ping-pong back to the current role until max_hops is reached!
    const bounceNext: HandoffTarget = task.relay_with ? input.role : "human";
    const bouncePartner: RoleName | null = task.relay_with ? input.role : null;
    spawnedNext = {
      event_id: input.make_event_id(),
      kind: "task_created",
      actor: input.role,
      at: input.now_ms,
      task_id: input.make_task_id(),
      thread_id: task.thread_id,
      owner: task.next,
      after: [task.id],
      next: bounceNext,
      relay_with: bouncePartner,
      hop_count: task.hop_count + 1,
      max_hops: task.max_hops,
      goal: autoRelayGoal,
      constraints: [...task.constraints],
    };
  }

  return { ok: true, value: { submitted, spawned_next: spawnedNext } };
}

/**
 * Dangerous transition guard (`states-before-screens` Rule 2):
 * An `in_progress` task cannot be cancelled directly; it must pass through
 * `awaiting_human` or `blocked` (pause) first so accidental clicks never kill work.
 */
export function planCancelTask(
  projection: RoomProjection,
  input: { task_id: string; actor: string; reason: string; now_ms: number; event_id: string },
): GuardResult<RoomEvent> {
  const task = projection.tasks[input.task_id];
  if (!task) {
    return { ok: false, code: "TASK_NOT_FOUND", message: `Task ${input.task_id} not found.` };
  }
  if (task.state === "in_progress") {
    return {
      ok: false,
      code: "PAUSE_REQUIRED_BEFORE_CANCEL",
      message: `Pause task ${task.id} before cancelling so active agent work is not abruptly killed.`,
    };
  }
  if (task.state === "done" || task.state === "cancelled") {
    return {
      ok: false,
      code: "ALREADY_TERMINAL",
      message: `Task ${task.id} is already '${task.state}'.`,
    };
  }
  return {
    ok: true,
    value: {
      event_id: input.event_id,
      kind: "task_cancelled",
      actor: input.actor,
      at: input.now_ms,
      task_id: task.id,
      reason: input.reason.trim() || "Cancelled by human",
    },
  };
}
