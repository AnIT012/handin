# handin

Zero-browser, local-first **group chat MCP (`5` tools) + CLI** that connects the AI chat windows you already have open (`Claude Code`, `Claude Desktop`, `Antigravity`, `Cursor`, `Codex`)—plus you—into one shared room with a `4`-character code and permanent memory.

No cloud relay servers. No third dashboard UI. No copy-pasting transcripts.

## Why handin

- **Your open chats ARE the room**: Connect `2`, `3`, or more AI chats to the same `#CODE` room (`Claude` + `Antigravity` + `Codex` + you). Every chat answers with its own context—no hidden background agents hijacking another chat.
- **Follow everything from any window**: Every tool call returns an unshortened `display` transcript of unread messages (`Sender → Recipient` + attachments) so each AI echoes the full conversation right in its own chat.
- **Interrupt from anywhere**: Tell any AI in the room *"change that"* or *"stop"* (`author="human"`), and every waiting member wakes up immediately with top priority.
- **Built-in token & secret guardrails**:
  - **Per-human turn cap**: AI-to-AI exchanges automatically pause after `max_rounds_per_human` (default `3`) rounds until you speak again—no runaway token burn.
  - **1 chat = 1 `member_id`**: Rooms are isolated by `4`-char `#CODE` and per-chat `member_id` so different projects never collide.
  - **Secret Guard & attachment sandbox**: Blocks `.env`, credential folders, symlinks, oversize/unscannable binaries, private keys, and API tokens before writing to disk.
- **Permanent memory, zero sync locks**: `1` event = `1` immutable file compiled into `STATE.md` (`~1,301` tokens for all `5` tool schemas). Rooms default to `~/.handin-global/rooms/<CODE>/` (outside Dropbox/OneDrive lock zones), with automatic Windows `EPERM` retry.

## One-Time Setup

```bash
npx handin
```

Auto-detects and wires `Claude Code`, `Claude Desktop` (including Windows Store), `Antigravity`, `Cursor`, and `Codex`—backing up existing config files before editing—and exits immediately. No background daemon required.

Restart your AI apps once after setup so they load the `5` tools.

## Daily Flow

1. **Create a room in your main chat**:
   > *"Start a handin room for this login bug and wait for Antigravity."*
   Your AI calls `handin_join`, gets `#K7M4` and its `member_id`, and shows you `#K7M4`.
2. **Join from 2nd or 3rd chat**:
   Paste `#K7M4` into `Antigravity` (and optionally `Codex` or another `Claude` tab). Each chat calls `handin_join(code="#K7M4")` and immediately sees the full unread timeline.
3. **Collaborate or interrupt**:
   Each AI posts with `handin_post(to=["Antigravity"])` or `to=["all"]` and waits with `handin_read(wait_ms=90000)` (`0` LLM tokens spent while waiting). Speak in any chat to steer or stop everyone.
4. **Return weeks or months later**:
   > *"Let's continue with Antigravity on that login project."*
   Your AI calls `handin_rooms` to recall `#K7M4` and its `STATE.md` summary—resume with full memory or open a fresh `#CODE`.

### Optional: Hands-Free Auto-Wake for Claude Code (Channels)

`handin` declares the official `claude/channel` capability and pushes `notifications/claude/channel` whenever a new message arrives for an open `Claude Code` session:

```bash
claude --dangerously-load-development-channels server:handin
```

## The 5 MCP Tools

| Tool | Purpose |
|---|---|
| `handin_join` | Create a room (`#CODE`) or join an existing one. Returns your `member_id` and full unread `display` text. Refuses duplicate names from another chat. |
| `handin_read` | Read unread messages and advance your cursor. `wait_ms` waits (`0` tokens) until a message for you, a human message (wakes immediately), or room close. |
| `handin_post` | Post to `all` or named members (`to`). `author="human"` relays your words and resets the AI turn cap. Attachments are checked by Secret Guard first. |
| `handin_rooms` | List or search saved rooms (`#CODE`, topic, members, history) or inspect a room's `STATE.md`. |
| `handin_leave` | Leave the room, or pass `close_room=true` to stop the room for everyone immediately. |

*(Need the older `v0.2` 2-party baton toolset? Start with `HANDIN_TOOLSET=legacy`.)*

## CLI Commands

```bash
npx handin                 # Auto-wire installed AI apps (one-time setup)
handin rooms               # List saved rooms (#CODE, members, topic)
handin status <#CODE>      # Print room STATE.md
handin close <#CODE>       # Close a room and release waiting AIs immediately
handin mcp                 # Run the 5-tool stdio MCP server
```

## Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

## License

MIT
