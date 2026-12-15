# handin — Design Charter

A zero-browser, local-first, serverless open-source baton-relay hub (`5`-tool `MCP` + `CLI`) for pairing `2–3` AI coding chats (`Claude Code`, `Claude Desktop`, `Antigravity`, `Codex`, `Cursor`, and Web Chats) directly inside their native chat windows—without a third GUI, GitHub PR noise, manual copy-pasting, or cloud servers.

This document holds only settled design conclusions. When implementation and conversation disagree, **this document wins**.

---

## 1. What This Is

`handin` is built for developers who split one project across multiple AI tools to balance strengths and subscription quotas (for example, `Claude` for code/design and `Antigravity` for debugging/verification), without wanting a separate browser dashboard, `tmux` orchestrators, or cloud servers.

**`handin` is not a third chat app or autonomous swarm. It is a local-first baton protocol that connects the AI chat windows you already have open.**

Single decision criterion:

> **Does this change make it easier, cheaper in tokens, and safer for a developer to pair or switch AI chats without leaving their normal chat windows?**

---

## 2. Immovable Principles

1. **Zero servers, zero open ports, zero user data.** Every session lives in `.handin/` (or `.handin/sessions/<CODE>/`) on local disk (or a user's existing Dropbox/iCloud folder). No HTTP daemon, no listening ports, no telemetry, zero third-party privacy/abuse liability.
2. **Zero third chat UI.** Users already have `Claude` and `Antigravity` open; adding a browser composer duplicates the primary interface and creates confusion. Instead, both AI chats display concise live relay status lines (`"<Partner>: 「...」ときました。<次の作業>を進めます。"`).
3. **Never overwrite a shared state blob.** `1` event = `1` immutable append-only JSON file, deterministically compiled into `STATE.md`.
4. **Support both Hands-Free Relay AND Quota-Saving 1-Way Handoff.**
   - `mode="relay"`: Both chats bounce back and forth via local filesystem long-polling (`0` LLM tokens spent while waiting) until `done_criteria` is met (`done=true`) or `max_hops` (default `8`) pauses safely.
   - `mode="handoff"`: Sender writes compact progress + files to `#CODE` and ends its turn immediately (`0` further tokens) so another AI subscription takes over.
   - `mode="web_card"`: Emits a Secret-Guard-checked copy-paste prompt card for non-MCP free Web Chats.
5. **4-character `#CODE` pairing + multi-session memory.** First-time setup is `npx handin` once. Pairing two specific chat windows takes pasting `#K7M4` once. Returning weeks/months later recalls previous `#CODE` sessions via `handin_sessions` (preserving memory) or forks an isolated `#CODE` (`new_session=true`).
6. **Built-in Secret Guard & write leases.** Blocks `.env`, private keys, and API tokens before disk write; locks prevent concurrent edits to the same file.

### Considered and Rejected (Never Revive)

| Rejected Idea | Reason for Rejection |
|---|---|
| Separate browser Web UI / 3rd chat input box | **Duplicates the user's open AI chat windows**, confuses where to type, and cannot push-wake idle desktop GUI apps (dogfooded & rejected 2026-12-15). |
| Public shareable relay server | **Introduces abuse, IP metadata, and privacy liability** that breaks zero-liability OSS. |
| Unbounded autonomous swarms | **Burns subscription rate limits without a `done_criteria` or `max_hops` brake.** |
| Single `state.json` blob | **Last-write-wins overwrite corrupts concurrent or Dropbox-synced state.** |
| Mega-MCP (`20–47` tools) | **Bloats every connected agent's context window.** |

---

## 3. Architecture & `5`-Tool MCP Contract

| MCP Tool | Purpose |
|---|---|
| `handin_sessions` | List saved `#CODE` sessions (`partners`, `last_topic`, `done_criteria`, `last_summary`, `STATE.md`) so the AI asks whether to resume previous memory or fork `new_session=true`. |
| `handin_start` | Create/resume `#CODE` in `relay` (auto ping-pong), `handoff` (1-way quota saver), or `web_card` mode. |
| `handin_pickup` | Join `#CODE`, surface `announce_in_chat` (`"<Partner>: 「...」ときました"`), and claim the ready baton (auto-matching partner role slot). |
| `handin_reply` | Submit reply/artifacts (`done=true` finishes collaboration immediately; `done=false` spawns partner baton and auto-waits for bounce-back). |
| `handin_stop` | Cancel queued batons and pause active batons so waiting tools exit within `200ms`. |

---

## 3.1 v0.3 Group Chat (default toolset, 2026-12-15)

Dogfooding v0.2 showed the partner "auto-wake" answered from a separate background process, so nothing appeared in the chat the human had open, and two chats in one folder could steal each other's baton. v0.3 replaces the 2-role baton with a group timeline.

| Decision | Reason |
|---|---|
| Timeline of immutable events (`member_joined`, `message_posted`, `member_left`, `room_closed`) + per-member read cursors | 3+ members and human interruptions fit naturally; nothing is overwritten. |
| `member_id` from `handin_join`, passed on every call (`mb_<CODE>_<ULID>`) | Some apps share one MCP process across conversations, so "process = chat" cannot be assumed. The code inside the id means one id always finds its room. |
| Same display name from a different chat is refused; same `chat_ref`/`member_id` resumes | One chat = one member; separate products never mix. |
| `to` addressing + AI turn cap (`max_rounds_per_human` x active AI members per human message) | Stops 3 AIs from answering each other forever. |
| `author="human"` messages wake every waiting member at once | The human can interrupt from any chat. |
| Every result returns full, untruncated `display` text to paste verbatim | The human can follow the conversation in every chat. |
| No background auto-wake in v0.3 | Answers must come from the chat the human has open. |
| Default storage `~/.handin-global/rooms/<CODE>/`; `.handin/rooms/<CODE>/` only with `workspace_dir` | Sync engines (Dropbox) lock files in project folders. |

The v0.2 baton tools stay available with `HANDIN_TOOLSET=legacy` for existing sessions.

## 4. Measured Values

- `handin` on `registry.npmjs.org`: **FREE (`HTTP 404`, verified 2026-12-15)**.
- Runtime dependencies: **`3` packages** (`@modelcontextprotocol/sdk`, `ulid`, `zod`).
- MCP tool schema footprint: **`5` tools, `5,255` chars (`~1,314` approx tokens)**.
- Automated test suite: **`7` suites, `17/17` tests passing in `2.2s`** (including 2-process `stdio` `Claude ⇄ Antigravity` hands-free relay until `done=true`, 1-way `handoff`, `handin_sessions` memory resume vs `new_session=true`, `handin_stop` instant wakeup, and Secret Guard `.env` negative test).
