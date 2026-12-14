export type TaskState =
  | "queued"
  | "in_progress"
  | "awaiting_human"
  | "done"
  | "blocked"
  | "cancelled";

export type RoleName = string;
export type HandoffTarget = RoleName | "human";

export interface RoomPolicy {
  max_hops: number;
  lease_ttl_ms: number;
  secret_guard: boolean;
}

export const DEFAULT_POLICY: RoomPolicy = {
  max_hops: 5,
  lease_ttl_ms: 10 * 60 * 1000, // 10 minutes (provisional; unmeasured in real GUI use)
  secret_guard: true,
};

export interface RoleRecord {
  role: RoleName;
  client: string;
  joined_at: number;
  last_seen_at: number;
}

export interface TaskLease {
  holder: RoleName;
  claimed_at: number;
  expires_at: number;
  locked_paths: string[];
}

export interface TaskRecord {
  id: string;
  thread_id: string;
  owner: HandoffTarget;
  after: string[];
  next: HandoffTarget;
  relay_with?: RoleName | null;
  state: TaskState;
  hop_count: number;
  max_hops: number;
  goal: string;
  constraints: string[];
  touched_files: string[];
  artifacts: string[];
  result_summary: string | null;
  pause_reason: string | null;
  decision_prompt: string | null;
  lease: TaskLease | null;
  created_at: number;
  updated_at: number;
}

export interface RoomEventBase {
  event_id: string;
  actor: string;
  at: number;
}

export interface RoomCreatedEvent extends RoomEventBase {
  kind: "room_created";
  room_id: string;
  name: string;
  policy: RoomPolicy;
}

export interface RoleJoinedEvent extends RoomEventBase {
  kind: "role_joined";
  role: RoleName;
  client: string;
}

export interface TaskCreatedEvent extends RoomEventBase {
  kind: "task_created";
  task_id: string;
  thread_id: string;
  owner: HandoffTarget;
  after: string[];
  next: HandoffTarget;
  relay_with?: RoleName | null;
  hop_count: number;
  max_hops: number;
  goal: string;
  constraints: string[];
}

export interface TaskClaimedEvent extends RoomEventBase {
  kind: "task_claimed";
  task_id: string;
  role: RoleName;
  lease_expires_at: number;
  locked_paths: string[];
}

export interface TaskSubmittedEvent extends RoomEventBase {
  kind: "task_submitted";
  task_id: string;
  role: RoleName;
  result_summary: string;
  touched_files: string[];
  artifacts: string[];
  forced_human_reason: string | null;
  target_state: "done" | "awaiting_human";
}

export interface TaskPausedEvent extends RoomEventBase {
  kind: "task_paused";
  task_id: string;
  reason: string;
  decision_prompt: string;
  target_state: "awaiting_human" | "blocked";
}

export interface TaskApprovedEvent extends RoomEventBase {
  kind: "task_approved";
  task_id: string;
  note: string | null;
}

export interface TaskRetriedEvent extends RoomEventBase {
  kind: "task_retried";
  task_id: string;
  new_owner: HandoffTarget | null;
  note: string | null;
}

export interface TaskCancelledEvent extends RoomEventBase {
  kind: "task_cancelled";
  task_id: string;
  reason: string;
}

export interface LeaseExpiredEvent extends RoomEventBase {
  kind: "lease_expired";
  task_id: string;
  expired_at: number;
}

export type RoomEvent =
  | RoomCreatedEvent
  | RoleJoinedEvent
  | TaskCreatedEvent
  | TaskClaimedEvent
  | TaskSubmittedEvent
  | TaskPausedEvent
  | TaskApprovedEvent
  | TaskRetriedEvent
  | TaskCancelledEvent
  | LeaseExpiredEvent;

export interface ActiveLock {
  path: string;
  task_id: string;
  holder: RoleName;
  expires_at: number;
}

export interface RoomProjection {
  room_id: string;
  name: string;
  policy: RoomPolicy;
  roles: Record<RoleName, RoleRecord>;
  tasks: Record<string, TaskRecord>;
  task_order: string[];
  active_locks: Record<string, ActiveLock>;
  event_count: number;
  last_event_at: number | null;
}

export type GuardResult<T> =
  | { ok: true; value: T }
  | { ok: false; code: string; message: string };
