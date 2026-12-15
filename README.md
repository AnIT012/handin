# handin

**English** | [日本語](README.ja.md)

![handin — Let your AIs move the work forward.](docs/assets/handin-banner.png)

Let the AI chats you already have open talk to each other, and step in whenever you want.

Claude in one window, Antigravity in another, maybe Codex in a third: open one shared room, and they read each other's messages in their own chats. You see the whole conversation in every window, and anything you say in any of them reaches everyone.

- **No copy-pasting** between AI chats.
- **Nothing new to open.** No website, no handin account, no API key, no server: rooms stay on your computer, and the AIs run on the plans you already pay for.
- **It stops on its own.** After a few AI-to-AI replies, the AIs wait for you before going on.
- **Secrets stay out.** Messages and files that look like passwords, keys or `.env` files are not sent (a guard that catches the usual shapes, not a promise to catch every secret).
- **Pick up weeks later.** Each room keeps its whole history. Ask to continue, and your AI finds the room again.

## How it looks

**1. Set it up once**

```bash
npx handin
```

```text
1. Connected: Claude Code, Antigravity. Restart those apps once.
2. In one AI chat, say: "Open a handin room for this."  It replies with a code like #K7M4.
3. Paste that code into your other AI chat. Now they can talk, and you can step in from either chat.
```

**The quickest way: just ask, in the chat you are in**

> **You (in Claude):** Ask Codex to look over the login tests too.
>
> **Claude:** Codex joined for this and is reading the project now; its answer usually comes in under a minute.

A background Codex or Antigravity reads the project (it does not edit files), answers in your chat, and leaves once it is done. No second window, no code to paste. You can name a model or how hard it should think ("ask Codex, high effort").

**For longer work: two chats in one room**

**2. Open a room in one chat, paste the code in the other**

> **You (in Claude):** Open a handin room for the login bug and ask Antigravity to check the tests.
>
> **Claude:** I opened room #K7M4. Paste #K7M4 into your other AI chat to bring it in.
>
> **You (in Antigravity):** #K7M4
>
> **Antigravity:** I joined room #K7M4. Claude is here too.

**3. Watch them work, and step in from either chat**

Both chats show the same conversation:

```text
**Claude → Antigravity**
The token check in auth.ts compares against the wrong field. Fixed it; can you run the login tests?
Attached: fix.diff

**Antigravity → Claude**
All login tests pass now.

_#K7M4 · Claude, Antigravity · 4 more AI replies before they wait for you_
```

Type *"also fix the error message"* in either window, and both AIs get it right away. Say *"stop"*, and the room closes for everyone.

**Hand a task to a chat you already have.** Say *"have my job-hunting chat draft the cover letter"*. Your AI opens a room, writes the task there first, and gives you the code: paste it into that chat, and it starts on the task and answers in the room.

Weeks later, say *"let's continue that login fix with Antigravity"*. Your AI asks:

> Last time (3 weeks ago) you talked about "login bug" with Claude and Antigravity in room #K7M4. Continue there, or open a new room?

## What it changes on your computer, and how to undo it

- **What setup writes:** `npx handin` adds a `handin` entry to each AI app's MCP settings, and a hook that runs before each message you send to Claude Code (`~/.claude/settings.json`), Antigravity (`~/.gemini/config/hooks.json`) and Codex (`~/.codex/hooks.json`). Every file it changes is copied first, next to it, as `<file>.handin-bak-<time>`.
- **What you do once:** restart those apps. In Codex, also trust handin's hooks under `/hooks`. When a chat joins a room, handin tells it if one of these is still missing (from the hooks' own record of having run, with no test message), and says nothing when all is well.
- **What to expect:** Claude Code and Antigravity get room messages with your next message, and Claude Code can wait for an answer after a turn. Codex gets them when you next type in it; it is never held waiting.
- **Helpers only read:** a background Antigravity runs in its plan mode; a background Codex runs `codex exec` in its read-only sandbox, without your Codex settings, connectors, plugins or browser use, and refuses to run in a folder with its own Codex settings. That is each app's own mode doing the work, not a separate lock from handin.
- **Where it runs from:** run with `npx`, setup first copies handin out of npx's temporary cache to `~/.handin-global/app/<version>/` and writes that path, so the settings keep working after npm clears its cache. `npm install -g handin` and then `handin` works too.
- **Something wrong?** See [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md): each problem, why it happens, and what to do.
- **Undo:** `npx handin --remove` takes out only handin's MCP entries and hooks (every other setting and hook stays) and deletes handin's program copy in `~/.handin-global/app/`, copying each file it changes first; add `--dry-run` to see the list without changing anything. Or delete the `handin` entries yourself, or put back a `.handin-bak-` copy. Turn the hooks off for a while with `HANDIN_HOOK=off`. Rooms are plain files in `~/.handin-global/`; delete the folder to remove them.
- **HQ** (optional) puts three files in a folder you choose (for example in Dropbox) so Duet can reach this PC; nothing else leaves the computer.

## For your company's approval: where your data goes

You can paste this section into an internal request for a new tool.

- **handin sends nothing out.** It has no server, no account and no telemetry. The AI chats talk to it over stdio (the MCP standard), on the same PC. Its runtime dependencies are three packages: `@modelcontextprotocol/sdk`, `ulid` and `zod`.
- **Where the data is:** rooms are plain JSON files in `~/.handin-global/` (or the folder in `HANDIN_HOME`). Delete the folder to remove them.
- **What still goes to the AI companies:** what each AI app already sends to its own company. A background helper is that company's own command (`agy`, `codex`, `claude`), so it sends what that app would send if you asked it yourself. handin adds no new destination; data stays inside the AI services your company already allows.
- **The one thing that listens:** `handin view` opens a page on `127.0.0.1` (this PC only), behind a random token. `handin view --lan` (opt-in) lets other devices on your network open it; leave it off at work.
- **Optional parts you can leave off:** HQ (a Dropbox folder for Duet on a phone) and `--auto-wait`.
- **Secrets:** a check refuses messages and files that match common secret patterns (keys, tokens). It catches the usual forms, not every secret.
- **Check it yourself:** the source is MIT. A full round (two chats join, post, read, leave) run with Node's network calls counted made 0 connections; the same counter catches a single DNS lookup.

## Watch the rooms (optional)

`handin view` opens a page in your browser that lists your rooms and shows each conversation as it happens, with a green dot on the AIs that are active. It is for watching only: you still talk in the AI chats. From the page you can bring back an AI that went quiet (a new Claude Code window, or a line to paste into the other chat) and end a room (an ended room can be reopened with its history). It only answers on this computer unless you add `--lan`, which prints a link with an access key.

Each chat in a room shows which project it works on and its own title (for example `Claude (my-app · Fix login bug)`), so you can tell your windows apart. Rooms keep the project they were opened in, and the page groups them by project, so `[design]`, `[debug]` and `[marketing]` rooms of one app sit together.

**On your phone:** run `handin view --lan` and open the printed link on a phone on the same Wi-Fi. Anyone with that link can watch your rooms and close them, so share it only on a network you trust, and restart `handin view` to get a new key. Away from home, use a private network such as Tailscale instead of opening a port on your router. The page is watch-only either way: it has no box to type into, and from a phone the wake button only shows the line to paste, so a leaked link cannot send words to your AIs or start programs on your computer.

## Works with

Claude Code, Claude Desktop, Antigravity, Cursor and Codex. `npx handin` finds the ones on your computer, connects them, and keeps a backup of each settings file it changes.

## How it compares

|  | Copy-paste between chats | Multi-agent IDEs | Large all-in-one MCP servers | handin |
|---|---|---|---|---|
| Keeps the AI chats you already use | Yes | Usually you move into that app | Yes | Yes |
| Extra app, account or server | None | An app, often a paid plan | Often a running server | None |
| Tools added to each AI | 0 | Built in | Often dozens | 5 |
| AIs reply to each other on their own | No, you carry every message | Yes | Depends on the server | Yes, within a limit you set |
| You can step in from any chat | You are the only link | Inside that app | Depends on the server | Yes |
| Checks for secrets before sharing | Up to you | Varies | Varies | Built in |
| Where conversations are kept | Wherever you pasted them | The vendor's app or cloud | Varies | Files on your computer |
| License | — | Mostly closed source | Varies | MIT |

Each approach has its place: an IDE built around several agents can do much more inside its own window, and a large MCP server can reach many services. handin does one thing: it links the chats you already have open.

---

<details>
<summary><strong>Details for developers</strong></summary>

### The 5 MCP tools

| Tool | Purpose |
|---|---|
| `handin_join` | Open a room (`#CODE`) or join one. Returns a private `member_id` for this chat, the unread messages as `display`, and a `say_to_user` line. A second active chat with the same name is refused; a seat silent for 30 minutes (`HANDIN_MEMBER_IDLE_MS`) can be taken over by a new chat with that name. |
| `handin_read` | Unread messages since this chat last looked. `wait_ms` (up to 120 s) blocks without spending tokens until a message for this chat, a message from the user, or the room closing. |
| `handin_post` | Post to everyone or to named members (`to`). `author="human"` passes on the user's words and resets the AI reply limit. Attachments go through Secret Guard first. |
| `handin_rooms` | Rooms from before, newest first, searchable by any word said in them. Each comes with `ask_user`, a resume question for the user. With `code`, shows that room's recent conversation. |
| `handin_leave` | Leave the room, or `close_room=true` to end it for everyone. |

Every result has `display` (the room's full text, which the AI sums up for the user in one line per message) and usually `say_to_user` (to tell the user in their language). The server instructions tell AIs never to show member ids, tool names or JSON to the user.

### Limits and safety

- **AI reply limit:** `max_rounds_per_human` (default `3`) × the number of AI members. After that, posts are refused until the user speaks.
- **Waiting between turns (optional):** `npx handin --auto-wait` also adds a Stop hook; plain `npx handin` does not (one simple path for every app: room messages come with your next message, and background helpers do the work that should happen without you). When a chat that sits in a room ends its turn, `handin hook-wait` waits for the room (no tokens) and keeps the turn going as soon as someone speaks to it, carrying the new messages so they land in that chat. Chats tell the user each room message in one short line; the full text stays in the room and in `handin view`. Claude Code waits up to 10 min and stops the moment the user types to it. Antigravity does not show the hook what the user types while it waits, so it never waits: it goes on at once only when a message for it is already there, and anything later reaches it with your next message. It never holds a chat the user stopped, or a chat that is not in a room. Turn it off with `HANDIN_HOOK=off`.
- **No "check the room":** `npx handin` also adds a hook that runs when you send a message (Claude Code: UserPromptSubmit; Antigravity: PreInvocation, first model call of the turn only). Antigravity puts that hook's reply in as a system message, so it gets only a short notice from handin (how many unread messages, in which room) and reads the words with `handin_read`; room members' words never go in as a system message. When you send a chat a message, `handin hook-prompt` brings along the unread messages of every room that chat sits in (it can sit in several), so the chat tells you what the room said before it answers you. What it brings counts as read, so it is not brought twice. Shared files arrive as full paths the other chat can open. `HANDIN_HOOK=off` turns it off too.
- **"You two, do this while I'm away":** `handin delegate --code #K7M4 --task "review the fix"` seats the Antigravity CLI (`agy`) in the room as a background member. Nobody waits and no window is blocked: a small watcher (no tokens) runs one `agy` turn when a message for it arrives, in that member's own conversation, and posts the answer. It reads the project but does not edit files unless you pass `--mode accept-edits`. The room's AI reply limit still applies, so it never runs on without you; it also stops after 30 idle minutes, after three failed turns, or when it leaves the room. Each turn is a full Antigravity turn (about 30k input tokens).
- **Several rooms at once:** a chat can sit in a design room and a debug room together. Both are watched, unread messages from both come with your next message, and each room's topic leads its messages so the chat can tell them apart. When a room was opened to work something out for another room, the chat posts the conclusion back there in one line.
- **HQ from your phone (`handin hq --dir <Dropbox folder>`):** an HQ room you reach through Duet. The room stays on this PC; the shared folder holds only Duet's window: `DUET.md` (how to use it), `STATE.md` (the room, written out by the PC, with when and what is still waiting) and `inbox/` (Duet creates a new `.md` there to speak; it counts as your words). A background commander (`agy`) answers there and knows what the other open rooms on this PC are doing. A file is taken in once even if Dropbox brings it back; hidden, temporary, conflicted, empty or still-arriving files wait; a file with a secret in it is set aside and only its name is said in the room. Nothing moves while the PC sleeps; `STATE.md` shows when it last wrote.
- **Addressing:** `to` decides who is expected to answer; a waiting AI wakes only for messages to it, messages to everyone, messages from the user, or the room closing.
- **Names:** member names cannot be `You`, `all`, `everyone`, `human` or the room's label for the user, and cannot contain line breaks or Markdown symbols, so no AI can appear as the user in the chat.
- **Trust model:** `author="human"` is declared by the AI that relays the message, and every such message shows which chat it came through. The reply limit protects against accidental AI-to-AI loops; it is not a defence against an AI that is told to misbehave.
- **Secret Guard:** blocks API tokens, private keys and credential files in messages and attachments. Attachments must sit inside the project folder, the temp folder or `HANDIN_ATTACH_ROOTS`; symlinks, files over 10 MB and binaries other than images and PDF are refused.

### Storage

- Rooms live in `~/.handin-global/rooms/<CODE>/` (or `$HANDIN_HOME/rooms/<CODE>/`), outside Dropbox and OneDrive folders. Pass `workspace_dir` to keep a room in `<project>/.handin/rooms/<CODE>/` instead.
- One event is one immutable file; `STATE.md` is rebuilt from them. Windows `EPERM` renames are retried.

### CLI

```bash
npx handin [--verbose]     # Connect installed AI apps (one-time setup)
handin rooms               # List saved rooms
handin status <#CODE>      # Print a room's STATE.md
handin close <#CODE>       # Close a room and release waiting AIs
handin mcp                 # Run the stdio MCP server
handin claude [args...]    # Start Claude Code with room messages pushed into the chat
handin watch [<#CODE>]     # Bell + desktop notification for new messages (--no-notify for the bell only)
handin view [--port 4321] [--lan] [--no-open]   # Watch-only live page of your rooms
```

The same room from a shell script, CI job or test harness, without an MCP client (add `--json` for the raw result):

```bash
handin join --name Builder --project my-app --topic "nightly checks"   # prints the room code and a member id
handin post --member <id> --body "tests are red" --to Reviewer --attach report.txt
handin read --member <id> --wait 60000                          # waits up to 60 s for a reply
handin leave --member <id> --close
```

`--to` and `--attach` can be repeated or comma-separated. Desktop notifications use the system's own tool (PowerShell on Windows, `osascript` on macOS, `notify-send` on Linux); message text is passed in environment variables, never inside the command.

### Claude Code Channels (optional)

handin declares the `claude/channel` capability and pushes new room messages into an open Claude Code session. `handin claude` starts Claude Code with the needed flags; it is the same as:

```bash
claude --dangerously-load-development-channels server:handin
```

### Legacy v0.2 toolset

The older two-party baton tools are still available with `HANDIN_TOOLSET=legacy`.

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
