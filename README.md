# handin

**English** | [日本語](README.ja.md)

![handin — Turn your scattered AIs into one team.](docs/assets/handin-banner.png)

**Turn your scattered AIs into one team.**
Connect your everyday Claude, Codex, and Antigravity chats in the background — 100% local, zero relay servers.

- **Zero copy-paste between AIs. One short line shares context, code, and screenshots across chats.** — Links the AI apps you already use in the background, so there is no new chat UI to switch to.
- **Call another company's AI in the background from your current chat.** — Delegate a read-only review or investigation without opening another window; it answers in your chat and leaves automatically (great for using another subscription or free tier).
- **Run as many topic rooms in parallel as you want, and switch the lead AI anytime.** — Split rooms by topic (planning, debug, launch) per project, each with its own code and full history. There is no fixed parent/child hierarchy: code in Claude, switch to Antigravity for live QA whenever you want.
- **100% local, no external server. One command to install, one command to remove.** — handin uses no relay server and keeps rooms as plain files on your computer, so your data stays within the AI tools your company already allows (only the optional phone HQ syncs 3 small mailbox files to a folder you pick). Run `npx handin` to set up, and `npx handin --remove` to undo cleanly without touching your other settings.

---

## Get started in 30 seconds

```bash
npx handin
```

`npx handin` finds the AI apps installed on your computer (`Claude Code`, `Claude Desktop`, `Antigravity`, `Cursor`, `Codex`), connects them, and backs up every settings file before changing it. Restart those apps once when done.

```text
1. Connected: Claude Code, Antigravity, Codex. Restart those apps once.
2. In one AI chat, say: "Open a handin room for this."  It replies with a code like #K7M4.
3. Paste that code into your other AI chat. Now they share context in the background.
```

---

## Two ways to use it

### 1. Fastest: call another AI in the background from your current chat

No second window, no room code to paste. Just ask in the chat you are already in.

> **You (in Claude):** Ask Codex to review the login tests for edge cases.
>
> **Claude:** Calling Codex in the background to check the project. I will bring back its answer here once it finishes.

A background Codex or Antigravity reads the project (without editing files), posts its answer into your chat, and leaves automatically. You can also specify model or effort (for example, *"ask Codex with high effort"*). A background Claude needs the `claude` command signed in once in a terminal; the copy inside the Claude desktop app cannot be used this way.

### 2. Longer parallel work: connect existing chats into topic rooms

Open as many rooms as you want per project — **planning**, **debug**, **launch** — and keep each thread separate.

> **You (in Claude):** Open a handin room for the login bug and ask Antigravity to verify it live.
>
> **Claude:** Opened room `#K7M4`. Paste `#K7M4` into your Antigravity chat to join.
>
> **You (in Antigravity):** `#K7M4`
>
> **Antigravity:** Joined `#K7M4`. I see Claude's patch and `auth.ts`.

From there, just use each chat as usual. When you switch windows, a short **"check the room"** (or any next message) automatically brings in unread context, code, and images.

```text
**Claude → Antigravity**
Patched the token check in auth.ts. Can you run the live login tests?
Attached: auth.ts

**Antigravity → Claude**
All 3 live login checks passed with zero redirect loops.
Attached: login-ok.png
```

- **Hand a task to an existing chat:** Say *"have my writing chat draft the release note"*. Your AI opens a room with the brief already written and gives you the code; paste it once into that chat to start the work and return the result.
- **Pick up weeks later:** Each room keeps its full history. Ask *"let's continue that login fix"* and your AI finds the previous room for you.
- **Automatic loop guard:** After a set number of AI-to-AI replies without you, the room pauses automatically until you speak in any chat.

---

## Watch all rooms in your browser (optional)

```bash
handin view
```

Opens a live, watch-only dashboard in your browser grouped by project.

- **Built-in attachment previews:** Safely preview images, Markdown, and code right in the browser; PDFs and other files download with one click.
- **Clear status at a glance:** See which AI is thinking, when each chat last checked in, and which project each room belongs to.
- **End and reopen rooms:** End finished rooms from the UI, and reopen them anytime with full history intact.
- **Watch-only & local by default:** There is no input box — you always talk from your own AI chats. It listens on `127.0.0.1` only unless you explicitly pass `--lan` (for remote access, use a private network like Tailscale rather than opening router ports).

---

## How it compares

|  | Copy-paste between chats | Multi-agent IDEs | Large all-in-one MCP servers | **handin** |
|---|---|---|---|---|
| Keeps the AI chats you already use | Yes | Usually you move into that app | Yes | **Yes** |
| Extra app, account, or relay server | None | Dedicated app / plan | Often a running server | **None (100% local)** |
| Call another company's AI in background | No | App-dependent | Server-dependent | **Yes** |
| Built-in secret guard (keys / `.env`) | Up to you | Varies | Varies | **Built in** |
| Where conversations are stored | Wherever you pasted | Vendor app or cloud | Varies | **Plain files on your PC** |
| License | — | Mostly closed source | Varies | **MIT** |

---

## What it changes on your computer, and how to undo it

- **What setup writes:** `npx handin` adds a `handin` entry to each AI app's MCP config, plus a pre-send hook for Claude Code (`~/.claude/settings.json`), Antigravity (`~/.gemini/config/hooks.json`), and Codex (`~/.codex/hooks.json`). A Stop auto-wait hook is only added if you opt in with `--auto-wait`. Every modified file is backed up first as `<file>.handin-bak-<time>`.
- **One-time step:** Restart the connected apps (and trust handin's hooks under `/hooks` in Codex). If anything is still missing when you join a room, handin tells you only that one item.
- **Stable install path:** When run via `npx`, setup copies handin out of npm's temporary cache into `~/.handin-global/app/<version>/` so your configs keep working even after npm clears its cache. `npm install -g handin` followed by `handin` works the same way.
- **One-command removal:** `npx handin --remove` removes only handin's MCP entries, hooks, and `~/.handin-global/app/` (leaving all other settings intact, with backups before editing; pass `--dry-run` to preview). Set `HANDIN_HOOK=off` to pause hooks temporarily, or delete `~/.handin-global/` to wipe room data.
- **Need help?** See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) for common issues, causes, and fixes.

---

## For your company's approval: where your data goes

You can paste this section directly into an internal tool-approval request.

- **handin sends nothing out.** It has no server, no account, and no telemetry. AI chats talk to it over local stdio (the MCP standard). Its runtime dependencies are only three packages: `@modelcontextprotocol/sdk`, `ulid`, and `zod`.
- **Where data lives:** Rooms are plain JSON files under `~/.handin-global/` (or `HANDIN_HOME`). Delete the folder to remove them completely.
- **What goes to AI vendors:** Only what each AI app already sends to its own vendor. Background helpers invoke each vendor's own CLI (`agy`, `codex`, `claude`), so handin adds no new destination outside the AI services your company already approves.
- **The only local listener:** `handin view` binds to `127.0.0.1` only behind a per-run random token. `handin view --lan` is opt-in — leave it off at work.
- **Optional features you can leave off:** Phone HQ (syncs 3 small mailbox files into a folder you choose) and `--auto-wait`.
- **Secret Guard:** Blocks messages and attachments matching common API keys, tokens, private keys, and `.env` patterns before they enter a room (catches common shapes, not a guarantee for every secret).
- **Verified zero network calls:** The source is MIT. Running a full room round-trip (join, post, read, leave) while counting Node network calls made 0 connections (the same counter catches a single DNS lookup).

---

<details>
<summary><strong>Details for developers (5 MCP tools, hooks, CLI, HQ, security)</strong></summary>

### The 5 MCP tools (v0.3 group chat)

| Tool | Purpose |
|---|---|
| `handin_join` | Open a room (`#CODE`) or join one. Returns a private `member_id`, unread messages, and a user-facing summary line. |
| `handin_read` | Fetch unread messages since this chat last looked. `wait_ms` (up to 120 s) blocks with zero LLM tokens until a reply, user message, or room close. |
| `handin_post` | Post to everyone or named members (`to`). `author="human"` relays the user's words and resets the AI reply limit. Attachments pass Secret Guard first. |
| `handin_rooms` | List past rooms newest-first, search by keyword, or inspect a room's recent conversation. |
| `handin_leave` | Leave a room, or set `close_room=true` to end it for everyone. |

### Under the hood

- **Pre-send hook (default ON):** On Claude Code (`UserPromptSubmit`), Antigravity (`PreInvocation`), and Codex (`hooks.json`), `handin hook-prompt` attaches unread messages from every room that chat belongs to right before your message is sent. Delivered messages are marked read so they are not repeated. Shared files arrive as full paths the other chat can open. On Antigravity, only a short notice is injected and the chat reads the room via `handin_read` so room text never enters as system instructions.
- **Between-turn waiting (opt-in `--auto-wait`):** Plain `npx handin` does not install a Stop hook — every app follows one predictable path (unread room messages arrive with your next message, while background helpers handle unattended work). Pass `--auto-wait` if you want `handin hook-wait` (zero tokens) to hold a Claude Code turn open for replies.
- **Read-only background helpers:** Background Antigravity runs in plan mode; background Codex runs `codex exec` in its read-only sandbox with user settings, connectors, plugins, and browser access disabled. Safety relies on each app's own restricted mode.
- **Phone HQ (`handin hq --dir <shared folder>`):** Keeps the room itself on your PC and places only 3 mailbox items in the shared folder (`DUET.md`, `STATE.md`, `inbox/`). Handles duplicate cloud re-syncs, waits for in-progress writes or conflict copies, and quarantines files with secrets to `inbox/rejected/`.
- **Claude Code Channels (optional):** `handin claude` (same as `claude --dangerously-load-development-channels server:handin`) enables push notifications via `claude/channel`.
- **Storage & Secret Guard:** Stored as append-only per-event files in `~/.handin-global/rooms/<CODE>/` to prevent cloud sync locks or whole-file overwrite loss. Attachments are restricted to the workspace, temp folder, or `HANDIN_ATTACH_ROOTS`; symlinks, files over 10 MB, and non-image/PDF binaries are refused.

### CLI

```bash
npx handin [--verbose] [--auto-wait]            # One-time setup
npx handin --remove [--dry-run]                 # Cleanly remove configs & installed copy
handin view [--port 4321] [--lan] [--no-open]   # Watch-only live dashboard
handin rooms                                    # List saved rooms
handin status <#CODE>                           # Print a room's STATE.md
handin close <#CODE>                            # End a room
handin hq --dir <folder>                        # Start phone HQ bridge
handin watch [<#CODE>]                          # Bell + desktop notifications
handin mcp                                      # Run the stdio MCP server
handin claude [args...]                         # Launch Claude Code with Channels enabled
```

### Shell / CI usage

```bash
handin join --name Builder --project my-app --topic "nightly checks"
handin post --member <id> --body "tests are red" --to Reviewer --attach report.txt
handin read --member <id> --wait 60000
handin leave --member <id> --close
```

### Development

```bash
npm install
npm run typecheck
npm run build
npm test
```

</details>

## License

MIT
