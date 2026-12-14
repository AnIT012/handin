import type { RoomProjection, TaskRecord } from "./types.js";

function formatIso(ms: number | null): string {
  if (ms === null) return "none";
  return new Date(ms).toISOString();
}

function summarizeTask(t: TaskRecord): string {
  const deps = t.after.length > 0 ? ` after=[${t.after.join(",")}]` : "";
  const files = t.touched_files.length > 0 ? ` files=[${t.touched_files.join(",")}]` : "";
  const reason = t.pause_reason ? ` reason=${t.pause_reason}` : "";
  return `- \`${t.id}\` [${t.state}] (${t.thread_id}) owner=\`${t.owner}\` next=\`${t.next}\` hop=${t.hop_count}/${t.max_hops}${deps}${reason}${files} — ${t.goal}`;
}

/**
 * Compiles a compact, deterministic `STATE.md` snapshot from room projection.
 * Designed so a fresh AI session returning 2 months later reads this single small
 * file instead of replaying months of raw event history.
 */
export function renderStateMarkdown(projection: RoomProjection): string {
  const lines: string[] = [];
  lines.push(`# handin STATE — ${projection.name || projection.room_id}`);
  lines.push("");
  lines.push(
    `- room_id: \`${projection.room_id}\` | events: \`${projection.event_count}\` | updated: \`${formatIso(projection.last_event_at)}\``,
  );
  lines.push(
    `- policy: \`max_hops=${projection.policy.max_hops}\`, \`lease_ttl_ms=${projection.policy.lease_ttl_ms}\`, \`secret_guard=${projection.policy.secret_guard}\``,
  );
  lines.push("");

  const roleEntries = Object.values(projection.roles).sort((a, b) =>
    a.role.localeCompare(b.role),
  );
  lines.push("## Roles");
  if (roleEntries.length === 0) {
    lines.push("- (none joined yet)");
  } else {
    for (const r of roleEntries) {
      lines.push(
        `- \`${r.role}\` (client: \`${r.client}\`, last_seen: \`${formatIso(r.last_seen_at)}\`)`,
      );
    }
  }
  lines.push("");

  const tasks = projection.task_order
    .map((id) => projection.tasks[id])
    .filter((t): t is TaskRecord => t !== undefined);

  const awaiting = tasks.filter((t) => t.state === "awaiting_human");
  const active = tasks.filter((t) => t.state === "in_progress");
  const queued = tasks.filter((t) => t.state === "queued");
  const blocked = tasks.filter((t) => t.state === "blocked");
  const doneRecent = tasks.filter((t) => t.state === "done").slice(-5);

  lines.push("## Awaiting Human");
  if (awaiting.length === 0) {
    lines.push("- (none)");
  } else {
    for (const t of awaiting) {
      lines.push(summarizeTask(t));
      if (t.result_summary) {
        lines.push(`  - summary: ${t.result_summary.replace(/\s+/g, " ").slice(0, 240)}`);
      }
    }
  }
  lines.push("");

  lines.push("## In Progress");
  if (active.length === 0) {
    lines.push("- (none)");
  } else {
    for (const t of active) lines.push(summarizeTask(t));
  }
  lines.push("");

  lines.push("## Queued");
  if (queued.length === 0) {
    lines.push("- (none)");
  } else {
    for (const t of queued) lines.push(summarizeTask(t));
  }
  lines.push("");

  lines.push("## Blocked");
  if (blocked.length === 0) {
    lines.push("- (none)");
  } else {
    for (const t of blocked) lines.push(summarizeTask(t));
  }
  lines.push("");

  lines.push("## Recent Completed (latest 5)");
  if (doneRecent.length === 0) {
    lines.push("- (none)");
  } else {
    for (const t of doneRecent) {
      lines.push(summarizeTask(t));
      if (t.result_summary) {
        lines.push(`  - result: ${t.result_summary.replace(/\s+/g, " ").slice(0, 200)}`);
      }
    }
  }
  lines.push("");

  const locks = Object.values(projection.active_locks).sort((a, b) =>
    a.path.localeCompare(b.path),
  );
  lines.push("## Active Write Locks");
  if (locks.length === 0) {
    lines.push("- (none)");
  } else {
    for (const l of locks) {
      lines.push(
        `- \`${l.path}\` held by \`${l.holder}\` (\`${l.task_id}\`, until \`${formatIso(l.expires_at)}\`)`,
      );
    }
  }
  lines.push("");

  return lines.join("\n");
}
