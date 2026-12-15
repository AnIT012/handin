import { type FSWatcher } from "node:fs";
import { safeWatch } from "../store/safe-watch.js";
import { access, readFile } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  areDependenciesSatisfied,
  listReadyTasks,
  planClaimTask,
  planSubmitTask,
} from "../core/engine.js";
import { renderStateMarkdown } from "../core/state-md.js";
import type { RoomProjection, TaskRecord } from "../core/types.js";
import {
  appendEvent,
  initRoom,
  loadRoom,
  makeId,
  readRoomMeta,
  roomDirFromRoot,
  rootDirFromAny,
  saveArtifact,
  SecretGuardError,
  sweepExpiredLeases,
  updateRoomMeta,
} from "../store/folder-store.js";
import {
  buildFastPartnerPrompt,
  defaultDirectInvoker,
  type DirectInvoker,
} from "../runner/direct-invoke.js";
import {
  listSavedSessions,
  resolveSessionRoomDir,
} from "../store/room-registry.js";
import { GROUP_SERVER_INSTRUCTIONS, registerGroupChatTools } from "./group-tools.js";

export type HandinToolset = "group" | "legacy";

export interface CreateMcpServerOptions {
  defaultRoomDir?: string;
  directInvoker?: DirectInvoker | null;
  /**
   * "group" (default, v0.3): handin_join / handin_read / handin_post / handin_rooms / handin_leave.
   * "legacy" (v0.2 baton relay): handin_sessions / handin_start / handin_pickup / handin_reply / handin_stop.
   * Can also be set with HANDIN_TOOLSET=legacy.
   */
  toolset?: HandinToolset;
}

function resolveToolset(options: CreateMcpServerOptions): HandinToolset {
  if (options.toolset) return options.toolset;
  return process.env["HANDIN_TOOLSET"]?.trim().toLowerCase() === "legacy" ? "legacy" : "group";
}

const DEFAULT_TOKEN_BUDGET = 120_000;
const DEFAULT_RELAY_MAX_HOPS = 3;
const ROLE_BINDING_TTL_MS = 30 * 60 * 1000; // 30 minutes: blocks concurrent duplicate chats, allows later-day resume

function formatChatEcho(from: string, to: string, body: string, artifacts: readonly string[] = []): string {
  const artLine = artifacts.length > 0 ? `\n添付: ${artifacts.join(", ")}` : "";
  return `${from} → ${to}:\n${body.trim()}${artLine}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function okJson(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errJson(code: string, message: string, extra?: Record<string, unknown>) {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ ok: false, code, message, ...(extra ?? {}) }, null, 2),
      },
    ],
  };
}

function prettyName(clientOrRole: string | undefined): string {
  const raw = (clientOrRole ?? "").trim();
  const lower = raw.toLowerCase();
  if (!raw) return "Partner AI";
  if (lower.includes("claude")) return "Claude";
  if (lower.includes("antigravity") || lower === "anti") return "Antigravity";
  if (lower.includes("codex") || lower.includes("gpt")) return "Codex";
  if (lower.includes("cursor")) return "Cursor";
  return raw;
}

function partnerDisplayName(proj: RoomProjection, roleName: string | undefined): string {
  if (!roleName) return "Partner AI";
  const rec = proj.roles[roleName];
  if (rec?.client) return prettyName(rec.client);
  return prettyName(roleName);
}

function extractConstraint(constraints: readonly string[], prefix: string): string | null {
  const hit = constraints.find((c) => c.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : null;
}

function previewText(text: string, maxLen = 140): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen)}…` : oneLine;
}

function compactTaskCard(proj: RoomProjection, task: TaskRecord): Record<string, unknown> {
  const upstream = task.after
    .map((id) => proj.tasks[id])
    .filter((t): t is TaskRecord => t !== undefined)
    .map((t) => ({
      id: t.id,
      from: partnerDisplayName(proj, t.owner),
      role: t.owner,
      result_summary: t.result_summary,
      touched_files: t.touched_files,
      artifacts: t.artifacts,
    }));

  return {
    id: task.id,
    thread_id: task.thread_id,
    owner: task.owner,
    next: task.next,
    hop: `${task.hop_count}/${task.max_hops}`,
    goal: task.goal,
    role_split: extractConstraint(task.constraints, "Role split:"),
    done_criteria: extractConstraint(task.constraints, "Done criteria:"),
    constraints: task.constraints,
    upstream,
  };
}

async function hasInitializedRoom(dir: string): Promise<boolean> {
  const roomDir = roomDirFromRoot(dir);
  try {
    await access(join(roomDir, "room.json"));
    return true;
  } catch {
    return false;
  }
}

/**
 * Pure Chat-Native 5-Tool MCP Interface (zero browser required):
 * 1. handin_sessions — Check previous collaboration sessions & memory (ask user: reuse #CODE or new?).
 * 2. handin_start    — Issue/reuse a 4-char #CODE with role_split & done_criteria.
 * 3. handin_pickup   — Connect via #CODE, print "<Partner>: 「...」ときました" in chat, and claim baton.
 * 4. handin_reply    — Reply to partner (or finish with done=true) and auto-wait for next turn.
 * 5. handin_stop     — Stop active relay immediately when user says stop.
 */
export function createHandinMcpServer(options: CreateMcpServerOptions = {}): McpServer {
  const defaultDir = options.defaultRoomDir ?? process.cwd();
  const toolset = resolveToolset(options);

  if (toolset === "group") {
    const groupServer = new McpServer(
      { name: "handin", version: "0.3.0" },
      {
        capabilities: { experimental: { "claude/channel": {} } },
        instructions: GROUP_SERVER_INSTRUCTIONS,
      },
    );
    registerGroupChatTools(groupServer, { defaultDir });
    return groupServer;
  }

  const instanceChatId = `chat_${makeId("evt").slice(4)}`;
  const invoker: DirectInvoker | null =
    options.directInvoker !== undefined
      ? options.directInvoker
      : process.env["VITEST"]
        ? null
        : defaultDirectInvoker;

  const server = new McpServer(
    {
      name: "handin",
      version: "0.2.0",
    },
    {
      capabilities: {
        experimental: {
          "claude/channel": {},
        },
      },
      instructions:
        "Incoming handin partner messages may arrive via <channel source=\"handin\"> push notifications. Always echo them verbatim ('相手 → 自分') in chat and respond using handin_pickup / handin_reply.",
    },
  );

  // Claude Code MCP Channels push watcher: watches joined room events/ and pushes
  // `notifications/claude/channel` whenever a new baton arrives for this chat's role.
  const channelWatchers = new Map<string, FSWatcher>();
  const pushedTaskIds = new Set<string>();

  function watchRoomForChannelPush(roomDir: string, shortCode: string, myRole: string): void {
    const watchKey = `${roomDir}::${myRole}`;
    if (channelWatchers.has(watchKey)) return;
    const eventsDir = join(roomDir, "events");

    const scanAndPush = async () => {
      try {
        const { projection } = await loadRoom(roomDir);
        const ready = listReadyTasks(projection, myRole);
        for (const tk of ready) {
          if (pushedTaskIds.has(tk.id)) continue;
          pushedTaskIds.add(tk.id);
          const lastUp = tk.after
            .map((id) => projection.tasks[id])
            .filter((t): t is TaskRecord => t !== undefined)
            .pop();
          const senderRole =
            lastUp?.owner ?? tk.relay_with ?? (tk.next !== "human" ? tk.next : undefined);
          const fromPartner = partnerDisplayName(projection, senderRole);
          const body = lastUp?.result_summary ?? tk.goal;
          const artifacts = lastUp?.artifacts ?? [];
          const content = formatChatEcho(fromPartner, prettyName(myRole), body, artifacts);
          await server.server
            .notification({
              method: "notifications/claude/channel",
              params: {
                content,
                meta: {
                  code: shortCode,
                  task_id: tk.id,
                  from: fromPartner,
                  role: myRole,
                },
              },
            })
            .catch(() => {
              // Ignore if client transport is closed or does not accept channel notifications
            });
        }
      } catch {
        // Non-fatal background watcher
      }
    };

    try {
      const watcher = safeWatch(eventsDir, () => {
        void scanAndPush();
      });
      if (watcher) channelWatchers.set(watchKey, watcher);
    } catch {
      // Directory may not be watchable in restricted environments
    }
  }

  const prevClose = server.server.onclose;
  server.server.onclose = () => {
    for (const w of channelWatchers.values()) {
      try {
        w.close();
      } catch {
        // ignore
      }
    }
    channelWatchers.clear();
    prevClose?.();
  };

  async function bindRoleExclusively(params: {
    roomDir: string;
    role: string;
    chatId: string;
    client: string;
    takeover?: boolean;
    nowMs: number;
  }): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    const meta = await readRoomMeta(params.roomDir);
    const existing = meta.role_bindings?.[params.role];
    const isFresh = existing ? params.nowMs - existing.bound_at < ROLE_BINDING_TTL_MS : false;
    if (existing && existing.chat_id !== params.chatId && isFresh && !params.takeover) {
      return {
        ok: false,
        code: "ROLE_ALREADY_BOUND",
        message: `Role '${params.role}' in #${meta.short_code ?? "ROOM"} is already bound to another active chat (${existing.chat_id}). Use handin_start(new_session=true) to create a separate room, or pass takeover=true to replace it.`,
      };
    }
    await updateRoomMeta(params.roomDir, (m) => ({
      ...m,
      role_bindings: {
        ...(m.role_bindings ?? {}),
        [params.role]: {
          chat_id: params.chatId,
          client: params.client,
          bound_at: params.nowMs,
        },
      },
    }));
    return { ok: true };
  }

  async function tryAutoWakePartner(params: {
    roomDir: string;
    repoRoot: string;
    shortCode: string;
    partnerTaskId: string;
    partnerRole: string;
    callerRole: string;
    fromPartnerDisplay: string;
    messageText: string;
    roleSplit?: string | null;
    doneCriteria?: string | null;
    touchedFiles?: string[];
    artifacts?: string[];
    effort?: "low" | "medium" | "high";
  }): Promise<Record<string, unknown> | null> {
    if (!invoker) return null;
    const metaBefore = await readRoomMeta(params.roomDir);
    const budget = metaBefore.token_budget ?? DEFAULT_TOKEN_BUDGET;
    const usedBefore = metaBefore.session_tokens_used ?? 0;

    if (usedBefore >= budget) {
      return {
        ok: true,
        status: "token_budget_reached",
        code: params.shortCode,
        session_tokens_used: usedBefore,
        token_budget: budget,
        announce_in_chat: `トークン安全上限（約${Math.round(budget / 1000)}k）に達したため自動起動を止めました。続ける場合はユーザーに確認してください。`,
      };
    }

    const { projection: projBefore } = await loadRoom(params.roomDir);
    const pTask = projBefore.tasks[params.partnerTaskId];
    if (!pTask || pTask.state !== "queued") return null;

    const resumeId = metaBefore.partner_conversations?.[params.partnerRole];
    const prompt = buildFastPartnerPrompt({
      code: params.shortCode,
      fromPartner: params.fromPartnerDisplay,
      goal: params.messageText,
      ...(params.roleSplit !== undefined ? { roleSplit: params.roleSplit } : {}),
      ...(params.doneCriteria !== undefined ? { doneCriteria: params.doneCriteria } : {}),
      ...(params.touchedFiles ? { touchedFiles: params.touchedFiles } : {}),
      ...(params.artifacts ? { artifacts: params.artifacts } : {}),
      hop: `${pTask.hop_count}/${pTask.max_hops}`,
    });

    const invokeRes = await invoker({
      partner: params.partnerRole,
      prompt,
      cwd: params.repoRoot,
      resumeConversationId: resumeId,
      effort: params.effort ?? "low",
    });
    if (!invokeRes) return null;
    if (!invokeRes.ok) {
      return {
        ok: true,
        status: "auto_wake_failed",
        code: params.shortCode,
        error: invokeRes.error ?? "Partner CLI failed",
        announce_in_chat: `相方（${prettyName(params.partnerRole)}）の自動起動に失敗したため手動接続コード ${params.shortCode} に切り替えました。`,
      };
    }

    const tNow = Date.now();
    await appendEvent(
      params.roomDir,
      {
        event_id: makeId("evt", tNow),
        kind: "role_joined",
        actor: params.partnerRole,
        at: tNow,
        role: params.partnerRole,
        client: invokeRes.backend === "agy" ? "antigravity" : invokeRes.backend,
      },
      tNow,
    );

    const claimPlan = planClaimTask((await loadRoom(params.roomDir, tNow)).projection, {
      task_id: params.partnerTaskId,
      role: params.partnerRole,
      locked_paths: [],
      now_ms: tNow,
      event_id: makeId("evt", tNow),
    });
    if (!claimPlan.ok) return null;
    const afterClaim = await appendEvent(params.roomDir, claimPlan.value, tNow);

    const submitPlan = planSubmitTask(afterClaim, {
      task_id: params.partnerTaskId,
      role: params.partnerRole,
      result_summary: invokeRes.response,
      done: invokeRes.done,
      now_ms: tNow + 1,
      make_event_id: () => makeId("evt", tNow + 1),
      make_task_id: () => makeId("tsk", tNow + 1),
    });
    if (!submitPlan.ok) return null;

    let latestProj = await appendEvent(params.roomDir, submitPlan.value.submitted, tNow + 1);
    let nextTaskForCaller: TaskRecord | null = null;
    if (submitPlan.value.spawned_next) {
      latestProj = await appendEvent(params.roomDir, submitPlan.value.spawned_next, tNow + 1);
      const claimCaller = planClaimTask(latestProj, {
        task_id: submitPlan.value.spawned_next.task_id,
        role: params.callerRole,
        locked_paths: [],
        now_ms: tNow + 2,
        event_id: makeId("evt", tNow + 2),
      });
      if (claimCaller.ok) {
        latestProj = await appendEvent(params.roomDir, claimCaller.value, tNow + 2);
        nextTaskForCaller = latestProj.tasks[submitPlan.value.spawned_next.task_id] ?? null;
      }
    }

    const updatedMeta = await updateRoomMeta(params.roomDir, (m) => ({
      ...m,
      partner_conversations: {
        ...(m.partner_conversations ?? {}),
        ...(invokeRes.conversationId ? { [params.partnerRole]: invokeRes.conversationId } : {}),
      },
      session_tokens_used: (m.session_tokens_used ?? 0) + invokeRes.tokensUsed,
    }));

    const partnerName = prettyName(invokeRes.backend === "agy" ? "antigravity" : params.partnerRole);
    const totalTok = updatedMeta.session_tokens_used ?? 0;
    const sec = Math.max(1, Math.round(invokeRes.durationMs / 1000));
    const tokTag = totalTok > 0 ? `・累計約${Math.round(totalTok / 1000)}k/${Math.round(budget / 1000)}kトークン` : "";

    if (invokeRes.done) {
      return {
        ok: true,
        status: "completed_by_partner",
        auto_woke_partner: true,
        code: params.shortCode,
        from_partner: partnerName,
        partner_conversation_id: invokeRes.conversationId,
        incoming_message: invokeRes.response,
        turns_used: `${pTask.hop_count}/${pTask.max_hops}`,
        session_tokens_used: totalTok,
        token_budget: budget,
        announce_in_chat: `${partnerName}: 「${previewText(invokeRes.response)}」ときました（${sec}秒${tokTag}）。完了基準を満たしたため共同作業が完了しました！`,
      };
    }

    if (submitPlan.value.submitted.forced_human_reason === "hop_limit") {
      return {
        ok: true,
        status: "turn_limit_reached",
        auto_woke_partner: true,
        code: params.shortCode,
        from_partner: partnerName,
        partner_conversation_id: invokeRes.conversationId,
        incoming_message: invokeRes.response,
        turns_used: `${pTask.hop_count}/${pTask.max_hops}`,
        session_tokens_used: totalTok,
        token_budget: budget,
        announce_in_chat: `${partnerName}: 「${previewText(invokeRes.response)}」ときました（${pTask.hop_count}/${pTask.max_hops}ターン上限${tokTag}）。暴走防止のためここで一旦止めます。続ける場合はユーザーに確認してください。`,
      };
    }

    return {
      ok: true,
      status: "partner_replied",
      auto_woke_partner: true,
      code: params.shortCode,
      my_role: params.callerRole,
      from_partner: partnerName,
      partner_conversation_id: invokeRes.conversationId,
      incoming_message: invokeRes.response,
      turns_used: `${nextTaskForCaller?.hop_count ?? pTask.hop_count}/${pTask.max_hops}`,
      session_tokens_used: totalTok,
      token_budget: budget,
      announce_in_chat: `【チャットにそのまま表示してください】\n${formatChatEcho(partnerName, prettyName(params.callerRole), invokeRes.response)}\n（${sec}秒・${nextTaskForCaller?.hop_count ?? pTask.hop_count}/${pTask.max_hops}ターン${tokTag}）`,
      ...(nextTaskForCaller ? { task: compactTaskCard(latestProj, nextTaskForCaller) } : {}),
    };
  }

  // 1. handin_sessions
  server.tool(
    "handin_sessions",
    "Check saved direct AI-to-AI sessions (#CODE + memory) with Antigravity/Anti, Claude, Codex, or Cursor. Call FIRST whenever the user asks to work with another AI again ('Antiと共同で', 'もっかいAntiとやって', 'work with Claude again') without giving a #CODE.",
    {
      code: z.string().optional().describe("Optional #CODE to inspect its full STATE.md memory and events"),
      query: z.string().optional().describe("Optional keyword to search session history"),
      workspace_dir: z.string().optional().describe("Workspace path (optional; defaults to current project)"),
    },
    async ({ code, query, workspace_dir }) => {
      try {
        const ws = workspace_dir ? resolve(workspace_dir) : defaultDir;
        const listed = await listSavedSessions(ws);

        if (code?.trim() || query?.trim()) {
          const targetRoomDir = await resolveSessionRoomDir(code, ws);
          if (await hasInitializedRoom(targetRoomDir)) {
            const [{ events, projection }, meta] = await Promise.all([
              loadRoom(targetRoomDir),
              readRoomMeta(targetRoomDir),
            ]);
            const q = query?.trim().toLowerCase();
            const matched = q
              ? events.filter((ev) => JSON.stringify(ev).toLowerCase().includes(q)).slice(-15)
              : events.slice(-10);
            return okJson({
              ok: true,
              code: `#${meta.short_code ?? "ROOM"}`,
              name: meta.name,
              state_md: renderStateMarkdown(projection),
              recent_events: matched,
              workspace_sessions: listed.workspace_sessions,
            });
          }
        }

        const primary = listed.workspace_sessions[0] ?? listed.other_recent_sessions[0] ?? null;
        return okJson({
          ok: true,
          has_previous_sessions: Boolean(primary),
          workspace_sessions: listed.workspace_sessions.map((s) => ({
            code: `#${s.code}`,
            name: s.name,
            partners: s.partners ?? [],
            last_topic: s.last_topic ?? null,
            done_criteria: s.done_criteria ?? null,
            last_summary: s.last_summary ?? null,
            updated_at: new Date(s.updated_at).toISOString(),
          })),
          other_recent_sessions: listed.other_recent_sessions.map((s) => ({
            code: `#${s.code}`,
            name: s.name,
            partners: s.partners ?? [],
            last_topic: s.last_topic ?? null,
            last_summary: s.last_summary ?? null,
            updated_at: new Date(s.updated_at).toISOString(),
          })),
          ask_user_guide: primary
            ? `Found previous session #${primary.code} (topic: "${primary.last_topic ?? primary.name}", partners: ${(primary.partners ?? []).join(", ") || "saved"}). Ask the user if they want to resume #${primary.code} with preserved memory, or start a brand-new session (new_session=true in handin_start).`
            : "No previous session found. Call handin_start to issue a new 4-char #CODE.",
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return errJson("SESSIONS_FAILED", msg);
      }
    },
  );

  // 2. handin_start
  server.tool(
    "handin_start",
    "Directly talk and collaborate with another AI (Antigravity/Anti, Claude, Codex, Cursor) via a 4-char #CODE. Always echo your outgoing message ('自分 → 相手') verbatim in your chat before/when calling this tool.",
    {
      goal: z.string().min(1).describe("What to build, debug, or hand off"),
      mode: z
        .enum(["relay", "handoff", "web_card"])
        .optional()
        .describe(
          "'relay' (default): 2-AI back-and-forth until done_criteria; 'handoff': 1-way baton pass to save token quota; 'web_card': copy-paste prompt card for browser Web Chats",
        ),
      my_client: z.string().optional().describe("Your client name, e.g. claude-code, antigravity, cursor, codex"),
      my_role: z.string().optional().describe("Your role name (default: lead)"),
      partner: z.string().optional().describe("Partner role or AI name, e.g. antigravity, claude (default: partner)"),
      role_split: z.string().optional().describe("Role division specified by user"),
      done_criteria: z.string().optional().describe("Completion condition that ends the relay automatically"),
      code: z.string().optional().describe("Existing #CODE to resume with preserved memory"),
      new_session: z.boolean().optional().describe("Set true to mint a brand-new isolated #CODE session"),
      chat_id: z.string().optional().describe("Optional explicit chat/conversation ID to bind exclusively to this role"),
      takeover: z.boolean().optional().describe("Set true only if intentionally replacing another active chat on the same role"),
      max_hops: z.number().int().min(1).max(12).optional().describe("Anti-burn max turns before stopping (default 3)"),
      token_budget: z.number().int().min(10_000).max(1_000_000).optional().describe("Max partner tokens per session (default 120000)"),
      auto_wake: z.boolean().optional().describe("Background CLI wake (default false so both open chats stay visible to the user; set true only for unattended background runs)"),
      touched_files: z.array(z.string()).optional().describe("Relevant repo-relative file paths"),
      artifact_files: z.array(z.string()).optional().describe("Local diff/image paths to attach (Secret Guard checked)"),
      workspace_dir: z.string().optional().describe("Project directory (optional)"),
    },
    async ({
      goal,
      mode,
      my_client,
      my_role,
      partner,
      role_split,
      done_criteria,
      code,
      new_session,
      chat_id,
      takeover,
      max_hops,
      token_budget,
      auto_wake,
      touched_files,
      artifact_files,
      workspace_dir,
    }) => {
      try {
        const baseDir = workspace_dir ? resolve(workspace_dir) : defaultDir;
        const nowMs = Date.now();
        let roomDir: string;
        let resumed = false;

        if (new_session) {
          const existingPrimary = await hasInitializedRoom(baseDir);
          const created = await initRoom(baseDir, {
            name: basename(rootDirFromAny(baseDir)) || "handin-session",
            isolatedSession: existingPrimary,
            nowMs,
          });
          roomDir = created.roomDir;
        } else {
          const targetDir = await resolveSessionRoomDir(code, baseDir);
          if (await hasInitializedRoom(targetDir)) {
            roomDir = roomDirFromRoot(targetDir);
            resumed = true;
          } else {
            const created = await initRoom(baseDir, {
              name: basename(rootDirFromAny(baseDir)) || "handin-session",
              nowMs,
            });
            roomDir = created.roomDir;
          }
        }

        const senderRole = my_role?.trim() || (my_client ? prettyName(my_client).toLowerCase() : "lead");
        let partnerRole = partner?.trim() || "partner";
        if (partnerRole === senderRole) {
          partnerRole = `${partnerRole}_partner`;
        }

        const effectiveChatId = chat_id?.trim() || instanceChatId;
        const bindCheck = await bindRoleExclusively({
          roomDir,
          role: senderRole,
          chatId: effectiveChatId,
          client: my_client?.trim() || senderRole,
          takeover: takeover === true,
          nowMs,
        });
        if (!bindCheck.ok) {
          return errJson(bindCheck.code, bindCheck.message);
        }

        await appendEvent(
          roomDir,
          {
            event_id: makeId("evt", nowMs),
            kind: "role_joined",
            actor: senderRole,
            at: nowMs,
            role: senderRole,
            client: my_client?.trim() || senderRole,
          },
          nowMs,
        );

        const repoRoot = rootDirFromAny(roomDir);
        const savedArtifacts: string[] = [];
        for (const rawPath of artifact_files ?? []) {
          const fullPath = isAbsolute(rawPath) ? rawPath : resolve(repoRoot, rawPath);
          const bytes = await readFile(fullPath);
          const saved = await saveArtifact(roomDir, {
            filename: basename(rawPath),
            content: bytes,
            nowMs,
          });
          savedArtifacts.push(saved.relative_path);
        }

        const constraints: string[] = [];
        if (role_split?.trim()) constraints.push(`Role split: ${role_split.trim()}`);
        if (done_criteria?.trim()) constraints.push(`Done criteria: ${done_criteria.trim()}`);
        if (touched_files && touched_files.length > 0) {
          constraints.push(`Relevant files: ${touched_files.join(", ")}`);
        }
        if (savedArtifacts.length > 0) {
          constraints.push(`Attached artifacts: ${savedArtifacts.join(", ")}`);
        }

        const effectiveMode = mode ?? "relay";
        const isOneWay = effectiveMode !== "relay";
        const taskId = makeId("tsk", nowMs);
        const threadId = `thr_${taskId.slice(-6).toLowerCase()}`;
        const effectiveHops = isOneWay ? 1 : (max_hops ?? DEFAULT_RELAY_MAX_HOPS);

        if (token_budget) {
          await updateRoomMeta(roomDir, (m) => ({ ...m, token_budget }));
        }

        const updated = await appendEvent(
          roomDir,
          {
            event_id: makeId("evt", nowMs),
            kind: "task_created",
            actor: senderRole,
            at: nowMs,
            task_id: taskId,
            thread_id: threadId,
            owner: partnerRole,
            after: [],
            next: isOneWay ? "human" : senderRole,
            relay_with: isOneWay ? null : senderRole,
            hop_count: 1,
            max_hops: effectiveHops,
            goal: goal.trim(),
            constraints,
          },
          nowMs,
        );

        const meta = await readRoomMeta(roomDir);
        const shortCode = `#${meta.short_code ?? "ROOM"}`;
        watchRoomForChannelPush(roomDir, shortCode, senderRole);

        // Background CLI auto-wake is OPT-IN (`auto_wake: true`) so open GUI chats never stay silent by default.
        if (effectiveMode === "relay" && auto_wake === true) {
          const direct = await tryAutoWakePartner({
            roomDir,
            repoRoot,
            shortCode,
            partnerTaskId: taskId,
            partnerRole,
            callerRole: senderRole,
            fromPartnerDisplay: prettyName(my_client || senderRole),
            messageText: goal.trim(),
            roleSplit: role_split?.trim() || null,
            doneCriteria: done_criteria?.trim() || null,
            touchedFiles: touched_files ?? [],
            artifacts: savedArtifacts,
          });
          if (direct) {
            return okJson(direct);
          }
        }

        const webCard =
          effectiveMode === "web_card"
            ? [
                `[handin ${shortCode} | ${meta.name}]`,
                `Goal: ${goal.trim()}`,
                ...constraints,
                "Reply concisely with: (1) findings or output, (2) touched files, (3) open questions.",
              ].join("\n")
            : undefined;

        const outgoingEcho = formatChatEcho(
          prettyName(my_client || senderRole),
          prettyName(partnerRole),
          goal.trim(),
          savedArtifacts,
        );
        const nextAction =
          effectiveMode === "handoff"
            ? `One-way quota-saving handoff saved! Show this outgoing summary in chat:\n${outgoingEcho}\nThen tell the user to paste ${shortCode} into the partner AI chat, and END your turn immediately.`
            : effectiveMode === "web_card"
              ? "Present web_chat_card to the user so they can paste it into their browser Web Chat."
              : `1) Output in chat right now:\n${outgoingEcho}\nand tell the user to paste connection code ${shortCode} into the partner chat. 2) Immediately in this same turn, call handin_pickup(code="${shortCode}", my_role="${senderRole}", wait_ms=120000) to wait for your partner's reply.`;

        return okJson({
          ok: true,
          code: shortCode,
          mode: effectiveMode,
          resumed_existing_session: resumed,
          task_id: taskId,
          thread_id: threadId,
          my_role: senderRole,
          partner_role: partnerRole,
          done_criteria: done_criteria?.trim() || null,
          max_hops: effectiveHops,
          next_action_required: nextAction,
          ...(webCard ? { web_chat_card: webCard } : {}),
          ...(resumed ? { preserved_memory_md: renderStateMarkdown(updated) } : {}),
        });
      } catch (e) {
        if (e instanceof SecretGuardError) {
          return errJson(e.code, e.message, { findings: e.findings });
        }
        const msg = e instanceof Error ? e.message : String(e);
        return errJson("START_FAILED", msg);
      }
    },
  );

  // 3. handin_pickup
  server.tool(
    "handin_pickup",
    "Join a #CODE session (1 chat per role) and claim your baton. Always echo the full incoming message ('相手 → 自分') verbatim in your chat before working.",
    {
      code: z.string().optional().describe("4-char #CODE (e.g. #K7M4) or room phrase (optional; auto-detected)"),
      my_client: z.string().optional().describe("Your client label, e.g. antigravity, claude-code"),
      my_role: z.string().optional().describe("Your role (optional; auto-matched to the waiting partner slot)"),
      chat_id: z.string().optional().describe("Optional explicit chat/conversation ID to bind exclusively to this role"),
      takeover: z.boolean().optional().describe("Set true only to replace another active chat on this role"),
      wait_ms: z.number().int().min(0).max(120_000).optional().describe("Wait ms for partner reply (default auto)"),
      poll_ms: z.number().int().min(50).max(5_000).optional().describe("Poll interval ms (default 200)"),
      locked_paths: z.array(z.string()).optional().describe("Optional repo-relative write-locked paths"),
    },
    async ({ code, my_client, my_role, chat_id, takeover, wait_ms, poll_ms, locked_paths }) => {
      try {
        const targetDir = await resolveSessionRoomDir(code, defaultDir);
        const roomDir = roomDirFromRoot(targetDir);
        const startMs = Date.now();
        if (!(await hasInitializedRoom(roomDir))) {
          return errJson("SESSION_NOT_FOUND", `No handin session found for '${code ?? targetDir}'.`);
        }

        const meta = await readRoomMeta(roomDir);
        const shortCode = `#${meta.short_code ?? "ROOM"}`;
        if (my_role?.trim()) watchRoomForChannelPush(roomDir, shortCode, my_role.trim());
        const interval = poll_ms ?? 200;

        const initial = await sweepExpiredLeases(roomDir, startMs);
        const hasPendingWork = Object.values(initial.projection.tasks).some(
          (t) => t.state === "queued" || t.state === "in_progress",
        );
        const maxWait = wait_ms ?? (hasPendingWork ? 90_000 : 0);
        const deadline = Date.now() + maxWait;

        while (true) {
          const nowMs = Date.now();
          const { projection } = await sweepExpiredLeases(roomDir, nowMs);

          const allReady = projection.task_order
            .map((id) => projection.tasks[id])
            .filter(
              (t): t is TaskRecord =>
                t !== undefined &&
                t.state === "queued" &&
                t.owner !== "human" &&
                areDependenciesSatisfied(projection, t),
            );

          // Match exact role if present; otherwise if caller isn't the sender waiting on their own outbound baton, adopt the partner slot seamlessly!
          let candidate: TaskRecord | undefined;
          if (my_role?.trim()) {
            const wanted = my_role.trim();
            candidate =
              listReadyTasks(projection, wanted)[0] ??
              allReady.find((t) => t.relay_with !== wanted && t.next !== wanted);
          } else {
            candidate = allReady[0];
          }

          if (candidate) {
            const effectiveRole = candidate.owner;
            const effectiveChatId = chat_id?.trim() || instanceChatId;
            const bindCheck = await bindRoleExclusively({
              roomDir,
              role: effectiveRole,
              chatId: effectiveChatId,
              client: my_client?.trim() || effectiveRole,
              takeover: takeover === true,
              nowMs,
            });
            if (!bindCheck.ok) {
              return errJson(bindCheck.code, bindCheck.message);
            }

            const metaNow = await readRoomMeta(roomDir);
            watchRoomForChannelPush(roomDir, `#${metaNow.short_code ?? "ROOM"}`, effectiveRole);

            if (my_client?.trim()) {
              await appendEvent(
                roomDir,
                {
                  event_id: makeId("evt", nowMs),
                  kind: "role_joined",
                  actor: effectiveRole,
                  at: nowMs,
                  role: effectiveRole,
                  client: my_client.trim(),
                },
                nowMs,
              );
            }

            const refreshed = (await loadRoom(roomDir, nowMs)).projection;
            const plan = planClaimTask(refreshed, {
              task_id: candidate.id,
              role: effectiveRole,
              locked_paths: locked_paths ?? [],
              now_ms: nowMs,
              event_id: makeId("evt", nowMs),
            });
            if (!plan.ok) {
              return errJson(plan.code, plan.message);
            }

            const updated = await appendEvent(roomDir, plan.value, nowMs);
            const claimed = updated.tasks[candidate.id]!;
            const lastUpstream = claimed.after
              .map((id) => updated.tasks[id])
              .filter((t): t is TaskRecord => t !== undefined)
              .pop();

            const senderRole = lastUpstream?.owner ?? claimed.relay_with ?? (claimed.next !== "human" ? claimed.next : undefined);
            const fromPartner = partnerDisplayName(updated, senderRole);
            const incomingMsg = lastUpstream?.result_summary ?? claimed.goal;
            const roleSplit = extractConstraint(claimed.constraints, "Role split:");
            const doneCriteria = extractConstraint(claimed.constraints, "Done criteria:");

            const incomingArtifacts = lastUpstream?.artifacts ?? [];
            const myDisplay = prettyName(my_client || effectiveRole);
            return okJson({
              ok: true,
              status: "claimed",
              code: shortCode,
              my_role: effectiveRole,
              from_partner: fromPartner,
              incoming_message: incomingMsg,
              role_split: roleSplit,
              done_criteria: doneCriteria,
              announce_in_chat: `【必ずそのままチャットに表示してください】\n${formatChatEcho(fromPartner, myDisplay, incomingMsg, incomingArtifacts)}\n（このあと自分の作業を進め、送る前にも「${myDisplay} → ${fromPartner}」をチャットに表示してから handin_reply を呼んでください）`,
              task: compactTaskCard(updated, claimed),
              state_md: renderStateMarkdown(updated),
            });
          }

          // Check if partner already completed with done=true or human stopped the session while we waited
          const allTasks = projection.task_order
            .map((id) => projection.tasks[id])
            .filter((t): t is TaskRecord => t !== undefined);
          const anyActive = allTasks.some((t) => t.state === "queued" || t.state === "in_progress");
          if (!anyActive && allTasks.length > 0) {
            const latest = allTasks[allTasks.length - 1]!;
            if (latest.state === "cancelled" || latest.pause_reason === "human_stopped") {
              return okJson({
                ok: true,
                status: "stopped_by_human",
                code: shortCode,
                announce_in_chat: "共同作業が停止されました。",
              });
            }
            if (latest.state === "done" && latest.result_summary) {
              const fromPartner = partnerDisplayName(projection, latest.owner);
              return okJson({
                ok: true,
                status: "completed_by_partner",
                code: shortCode,
                from_partner: fromPartner,
                incoming_message: latest.result_summary,
                announce_in_chat: `${fromPartner}: 「${previewText(latest.result_summary)}」ときました。完了基準を満たしたため共同作業が完了しました！`,
                state_md: renderStateMarkdown(projection),
              });
            }
          }

          if (nowMs >= deadline) {
            return okJson({
              ok: true,
              status: maxWait > 0 ? "waiting_timeout" : "empty",
              code: shortCode,
              state_md: renderStateMarkdown(projection),
            });
          }
          await sleep(Math.min(interval, Math.max(20, deadline - Date.now())));
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return errJson("PICKUP_FAILED", msg);
      }
    },
  );

  // 4. handin_reply
  server.tool(
    "handin_reply",
    "Send your work/reply to your partner AI (echoing '自分 → 相手' verbatim in chat first) and wait for their reply. Set done=true once done_criteria is satisfied.",
    {
      message: z.string().min(1).describe("Your concise reply / work summary for your partner"),
      done: z.boolean().optional().describe("Set true when done_criteria is met and collaboration is complete (default false)"),
      code: z.string().optional().describe("4-char #CODE (optional; auto-detected)"),
      task_id: z.string().optional().describe("Active task ID (optional; auto-inferred)"),
      my_role: z.string().optional().describe("Your role (optional; auto-inferred)"),
      auto_wake: z.boolean().optional().describe("Background CLI wake (default false; set true only for unattended runs)"),
      touched_files: z.array(z.string()).optional().describe("Repo-relative modified files"),
      artifact_files: z.array(z.string()).optional().describe("Diff/screenshot files to attach (Secret Guard checked)"),
      wait_reply_ms: z.number().int().min(0).max(120_000).optional().describe("Wait ms for partner reply (default 90000 when done=false)"),
    },
    async ({
      message,
      done,
      code,
      task_id,
      my_role,
      auto_wake,
      touched_files,
      artifact_files,
      wait_reply_ms,
    }) => {
      try {
        const targetDir = await resolveSessionRoomDir(code, defaultDir);
        const roomDir = roomDirFromRoot(targetDir);
        const repoRoot = rootDirFromAny(roomDir);
        const nowMs = Date.now();
        const { projection } = await loadRoom(roomDir, nowMs);

        const activeTasks = projection.task_order
          .map((id) => projection.tasks[id])
          .filter((t): t is TaskRecord => t !== undefined && t.state === "in_progress");
        const resolvedTask = task_id
          ? projection.tasks[task_id]
          : my_role
            ? activeTasks.find((t) => t.lease?.holder === my_role) ?? activeTasks[activeTasks.length - 1]
            : activeTasks[activeTasks.length - 1];

        if (!resolvedTask) {
          return errJson("NO_ACTIVE_TASK", "No active claimed baton found. Call handin_pickup first.");
        }

        const effectiveTaskId = resolvedTask.id;
        const effectiveRole = my_role?.trim() || resolvedTask.lease?.holder || resolvedTask.owner;

        const savedArtifacts: string[] = [];
        for (const rawPath of artifact_files ?? []) {
          const fullPath = isAbsolute(rawPath) ? rawPath : resolve(repoRoot, rawPath);
          const bytes = await readFile(fullPath);
          const saved = await saveArtifact(roomDir, {
            filename: basename(rawPath),
            content: bytes,
            nowMs,
          });
          savedArtifacts.push(saved.relative_path);
        }

        const isFinished = done === true;
        const plan = planSubmitTask(projection, {
          task_id: effectiveTaskId,
          role: effectiveRole,
          result_summary: message,
          done: isFinished,
          touched_files: touched_files ?? [],
          artifacts: savedArtifacts,
          now_ms: nowMs,
          make_event_id: () => makeId("evt", nowMs),
          make_task_id: () => makeId("tsk", nowMs),
        });
        if (!plan.ok) {
          return errJson(plan.code, plan.message);
        }

        let updated = await appendEvent(roomDir, plan.value.submitted, nowMs);
        let spawnedTaskId: string | null = null;
        if (plan.value.spawned_next) {
          updated = await appendEvent(roomDir, plan.value.spawned_next, nowMs);
          spawnedTaskId = plan.value.spawned_next.task_id;
        }

        const meta = await readRoomMeta(roomDir);
        const shortCode = `#${meta.short_code ?? "ROOM"}`;
        watchRoomForChannelPush(roomDir, shortCode, effectiveRole);

        if (isFinished) {
          return okJson({
            ok: true,
            status: "completed",
            code: shortCode,
            task_id: effectiveTaskId,
            artifacts: savedArtifacts,
            announce_in_chat: "完了基準を満たしたため相方に完了連絡を送り、共同作業を完了しました！ユーザーに最終結果を報告してください。",
          });
        }

        if (plan.value.submitted.forced_human_reason === "hop_limit") {
          return okJson({
            ok: true,
            status: "turn_limit_reached",
            code: shortCode,
            task_id: effectiveTaskId,
            announce_in_chat: `自動往復の上限（${resolvedTask.max_hops}ターン）に達したため一時停止しました。ここまでの進捗をユーザーに伝え、続けるか確認してください。`,
          });
        }

        const isRelayBounce = plan.value.spawned_next?.relay_with === effectiveRole;

        // Background CLI auto-wake is opt-in (`auto_wake === true`) so visible open chats stay primary.
        if (auto_wake === true && isRelayBounce && spawnedTaskId && plan.value.spawned_next) {
          const direct = await tryAutoWakePartner({
            roomDir,
            repoRoot,
            shortCode,
            partnerTaskId: spawnedTaskId,
            partnerRole: plan.value.spawned_next.owner,
            callerRole: effectiveRole,
            fromPartnerDisplay: partnerDisplayName(updated, effectiveRole),
            messageText: message,
            roleSplit: extractConstraint(resolvedTask.constraints, "Role split:"),
            doneCriteria: extractConstraint(resolvedTask.constraints, "Done criteria:"),
            touchedFiles: touched_files ?? [],
            artifacts: savedArtifacts,
          });
          if (direct) {
            return okJson(direct);
          }
        }

        const autoWaitMs = wait_reply_ms ?? (isRelayBounce ? 90_000 : 0);

        if (autoWaitMs > 0 && spawnedTaskId) {
          const waitDeadline = Date.now() + autoWaitMs;
          while (Date.now() < waitDeadline) {
            await sleep(200);
            const pollNow = Date.now();
            const { projection: liveProj } = await sweepExpiredLeases(roomDir, pollNow);
            const partnerTask = liveProj.tasks[spawnedTaskId];
            const myReady = listReadyTasks(liveProj, effectiveRole);
            const nextBaton =
              myReady.find((t) => t.thread_id === resolvedTask.thread_id) ?? myReady[0];

            if (nextBaton) {
              const claimNext = planClaimTask(liveProj, {
                task_id: nextBaton.id,
                role: effectiveRole,
                locked_paths: [],
                now_ms: pollNow,
                event_id: makeId("evt", pollNow),
              });
              if (claimNext.ok) {
                const afterClaim = await appendEvent(roomDir, claimNext.value, pollNow);
                const claimedRec = afterClaim.tasks[nextBaton.id]!;
                const fromPartner = partnerDisplayName(afterClaim, partnerTask?.owner);
                const incomingMsg = partnerTask?.result_summary ?? claimedRec.goal;
                const myDisplay = partnerDisplayName(afterClaim, effectiveRole);
                return okJson({
                  ok: true,
                  status: "partner_replied",
                  code: shortCode,
                  my_role: effectiveRole,
                  from_partner: fromPartner,
                  incoming_message: incomingMsg,
                  done_criteria: extractConstraint(claimedRec.constraints, "Done criteria:"),
                  announce_in_chat: `【必ずそのままチャットに表示してください】\n${formatChatEcho(fromPartner, myDisplay, incomingMsg, partnerTask?.artifacts ?? [])}\n（このあと作業を進め、送る前にも「${myDisplay} → ${fromPartner}」をチャットに表示してから handin_reply を呼んでください）`,
                  task: compactTaskCard(afterClaim, claimedRec),
                });
              }
            }

            if (
              partnerTask &&
              (partnerTask.state === "done" ||
                partnerTask.state === "awaiting_human" ||
                partnerTask.state === "blocked" ||
                partnerTask.state === "cancelled") &&
              listReadyTasks(liveProj, effectiveRole).length === 0
            ) {
              const fromPartner = partnerDisplayName(liveProj, partnerTask.owner);
              const partnerMsg = partnerTask.result_summary ?? "";
              if (partnerTask.state === "cancelled" || partnerTask.pause_reason === "human_stopped") {
                return okJson({
                  ok: true,
                  status: "stopped_by_human",
                  code: shortCode,
                  announce_in_chat: "共同作業が停止されました。ターンを終了してください。",
                });
              }
              if (partnerTask.pause_reason === "hop_limit") {
                return okJson({
                  ok: true,
                  status: "turn_limit_reached",
                  code: shortCode,
                  from_partner: fromPartner,
                  incoming_message: partnerMsg,
                  announce_in_chat: `${fromPartner}: 「${previewText(partnerMsg)}」ときました。往復上限に達したため一旦止めました。続けるかユーザーに確認してください。`,
                });
              }
              return okJson({
                ok: true,
                status: "completed_by_partner",
                code: shortCode,
                from_partner: fromPartner,
                incoming_message: partnerMsg,
                announce_in_chat: `${fromPartner}: 「${previewText(partnerMsg)}」ときました。完了基準を満たしたため共同作業が完了しました！最終結果をユーザーに報告してください。`,
              });
            }
          }
        }

        return okJson({
          ok: true,
          status: "sent_waiting_partner",
          code: shortCode,
          task_id: effectiveTaskId,
          spawned_next_task_id: spawnedTaskId,
          artifacts: savedArtifacts,
        });
      } catch (e) {
        if (e instanceof SecretGuardError) {
          return errJson(e.code, e.message, { findings: e.findings });
        }
        const msg = e instanceof Error ? e.message : String(e);
        return errJson("REPLY_FAILED", msg);
      }
    },
  );

  // 5. handin_stop
  server.tool(
    "handin_stop",
    "Immediately stop or pause an active collaboration session (wakes and exits the waiting partner AI within 200ms).",
    {
      code: z.string().optional().describe("4-char #CODE to stop (optional; stops latest active session)"),
      reason: z.string().optional().describe("Optional reason (default: Stopped by user)"),
    },
    async ({ code, reason }) => {
      try {
        const targetDir = await resolveSessionRoomDir(code, defaultDir);
        const roomDir = roomDirFromRoot(targetDir);
        const nowMs = Date.now();
        const { projection } = await loadRoom(roomDir, nowMs);
        const stopNote = reason?.trim() || "Stopped by user";
        let stoppedCount = 0;

        for (const id of projection.task_order) {
          const tk = projection.tasks[id];
          if (!tk) continue;
          if (tk.state === "queued") {
            await appendEvent(
              roomDir,
              {
                event_id: makeId("evt", nowMs),
                kind: "task_cancelled",
                actor: "human",
                at: nowMs,
                task_id: tk.id,
                reason: stopNote,
              },
              nowMs,
            );
            stoppedCount += 1;
          } else if (tk.state === "in_progress") {
            await appendEvent(
              roomDir,
              {
                event_id: makeId("evt", nowMs),
                kind: "task_paused",
                actor: "human",
                at: nowMs,
                task_id: tk.id,
                reason: "human_stopped",
                decision_prompt: stopNote,
                target_state: "awaiting_human",
              },
              nowMs,
            );
            stoppedCount += 1;
          }
        }

        const meta = await readRoomMeta(roomDir);
        return okJson({
          ok: true,
          code: `#${meta.short_code ?? "ROOM"}`,
          stopped_count: stoppedCount,
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        return errJson("STOP_FAILED", msg);
      }
    },
  );

  return server;
}

export async function runMcpStdioServer(options: CreateMcpServerOptions = {}): Promise<void> {
  const server = createHandinMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
