# AGENTS.md — handin

Read `docs/DESIGN.md` before changing architecture, protocol schemas, or state transitions.

## Current State

- `[Decided]` 2026-12-15 Product name is `handin` (`npm` verified free, zero AI/MCP collisions).
- `[Decided]` 2026-12-15 Pure zero-browser, chat-native `5`-tool `MCP` + `CLI` architecture: `4`-char `#CODE` pairing, dual-chat live status lines (`"<Partner>: 「...」ときました"`), `mode="relay"` (hands-free until `done=true` or `max_hops`) + `mode="handoff"` (1-way token-quota saver) + `mode="web_card"`, persistent multi-session memory (`handin_sessions` + `new_session=true`), and built-in Secret Guard.
- `[Rejected]` 2026-12-15 Browser Web UI / 3rd chat input window (dogfooding proved it duplicated open AI chats and confused onboarding), hosted relay servers, unbounded swarms, single `state.json` blob storage, and embedded LLMs.
- `[Done]` 2026-12-15 v0.2 zero-browser implementation complete (`3` runtime deps, `5` MCP tools = `5,255` chars / `~1,314` tokens, `7` test suites `17/17` passing in `2.2s`, `27` source files scanned with `0` personal leaks).
- `[Done]` 2026-12-15 v0.3 group chat toolset (`handin_join` / `handin_read` / `handin_post` / `handin_rooms` / `handin_leave`) is the default; v0.2 baton tools remain behind `HANDIN_TOOLSET=legacy`. See `docs/DESIGN.md` §3.1. `8` suites, `29/29` tests.
- `[Done]` 2026-12-15 Pre-message hook (`handin hook-prompt`; Claude Code UserPromptSubmit, Antigravity PreInvocation at `invocationNum` 0 with `injectSteps`): the user's next message carries the unread messages of every room the chat sits in, and moves the read cursor past them. Shared files are handed out as full paths. Seen live in Claude Code on 2026-12-15: one plain user message brought two rooms' unread messages in, with no app restart. Antigravity (PreInvocation, injectSteps notice) seen live the same day, no restart needed.
- `[Done]` 2026-12-15 `handin delegate`: a background member backed by the Antigravity CLI (`agy -p`, its own conversation via `--conversation`), woken by a token-free watcher, read-only (`--mode plan`) by default. Antigravity's Stop hook no longer holds a chat at all. Seen live: one real `agy` turn answered in the room and found a real race in its own record handling (fixed).
- `[Decided]` 2026-12-15 An Antigravity window's conversation cannot be woken from outside: `agy` keeps its conversations in `~/.gemini/antigravity-cli/`, apart from the app's `~/.gemini/antigravity/`. Hence a separate background member rather than waking the window.
- `[Done]` 2026-12-15 Several rooms per chat: one wake record per chat and seat, every held seat remembered, each room's topic leads its block (inside the markers). Step 4 (room roles) built as no new mechanism: topic prefixes and a one-line-conclusion hint in the tool help.
- `[Done]` 2026-12-15 `handin hq`: room on this PC, Dropbox holds only Duet's window (DUET.md / STATE.md / inbox). Inbox taken in as author=human via Duet, once per sha256(name+body). Seen live: a real `agy` commander answered a Duet file in 26 s with a correct summary of the other rooms.
- `[Done]` 2026-12-15 Real bugs found while the two AIs worked alone: agy returns SUCCESS with empty text when it cancels a turn (a command nobody can approve) → ask once more, then a fixed note in the room; posting marked messages that came in meanwhile as read → cursor rewound after the partner posts; a room read failing for a moment ended the watch as if the member left.
- `[Done]` 2026-12-15 Helpers from any chat: `handin_post` with `helper:"antigravity"` seats a background Antigravity (same as `handin delegate`) and addresses the message to it. No new tool (still 5).
- `[Done]` 2026-12-15 HQ hands work on: a line `@#CODE message` in the commander's reply is posted in that room by a member named HQ (commander's lines only, never to HQ itself, closed rooms skipped); replies addressed to HQ come back into HQ from "Rooms" and so reach STATE.md. Checked live: Duet file → HQ → #YVQY → answer back in STATE.md.
- `[Done]` 2026-12-15 Codex: helper (`handin_post` helper:"codex" / `handin delegate --app codex`) runs `codex exec` read-only with every Codex MCP server turned off (no user config: `--ignore-user-config`, and connectors, plugins, browser and computer use turned off; checked live that only Codex's own tools remain). Falls back to the Codex app's own model when the configured one is refused (seen live: `gpt-6.1-sol` refused with a ChatGPT sign-in). Hooks: `~/.codex/hooks.json` in Claude Code's shape; Codex is never held at Stop. Live: helper answered in #YVQY and left.
- `[Done]` 2026-12-15 Helpers are one-task: they leave the room after a `[DONE]` answer or 10 quiet minutes.
- `[Pending]` Codex hooks are written by `npx handin` but not yet into しょー's own `~/.codex/hooks.json` (needs his OK, then trusting them in Codex's /hooks). Codex transcript reading is unverified on a real handin chat (format not stable per OpenAI); pending-seat claim covers it.
- `[Pending]` MUSE: Mac/US-only app, no public MCP entry found (2026-12-15). Waiting for しょー on where he uses it.
- `[Pending]` Rejoining a room returns its whole history (150k characters for 80 messages): cap it.
- `[Pending]` Live dogfooding of `v0.2` 2-chat relay & quota handoff, followed by GitHub / `npm` release upon explicit human approval.

## Rules for Contributors & AI Agents

1. **No server, no browser daemon, no telemetry, no secrets in git.**
2. **Pure Core.** `src/core/` stays I/O-free and clock-free (`nowMs` injected).
3. **Append-only storage.** `1` event = `1` immutable file; compile `STATE.md` deterministically.
4. **English internals.** Keep code, CLI, MCP schemas, state names, errors, and public docs in English; user messages remain `UTF-8` free.
