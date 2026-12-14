# handin

**English** | [日本語](README.ja.md)

![handin — Let your open AI chats talk to each other.](docs/assets/handin-banner.jpg)

Let the AI chats you already have open talk to each other, and step in whenever you want.

Claude in one window, Antigravity in another, maybe Codex in a third: open one shared room, and they read each other's messages in their own chats. You see the whole conversation in every window, and anything you say in any of them reaches everyone.

- **No copy-pasting** between AI chats.
- **Nothing new to open.** No website, no account, no server. Everything stays on your computer.
- **It stops on its own.** After a few AI-to-AI replies, the AIs wait for you before going on.
- **Secrets stay out.** Messages and files that look like passwords, keys or `.env` files are not sent.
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

Weeks later, say *"let's continue that login fix with Antigravity"*. Your AI asks:

> Last time (3 weeks ago) you talked about "login bug" with Claude and Antigravity in room #K7M4. Continue there, or open a new room?

## Works with

Claude Code, Claude Desktop, Antigravity, Cursor and Codex. `npx handin` finds the ones on your computer, connects them, and keeps a backup of each settings file it changes.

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

Every result has `display` (to paste into the chat as is) and usually `say_to_user` (to tell the user in their language). The server instructions tell AIs never to show member ids, tool names or JSON to the user.

### Limits and safety

- **AI reply limit:** `max_rounds_per_human` (default `3`) × the number of AI members. After that, posts are refused until the user speaks.
- **Addressing:** `to` decides who is expected to answer; a waiting AI wakes only for messages to it, messages to everyone, messages from the user, or the room closing.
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
```

### Claude Code Channels (optional)

handin declares the `claude/channel` capability and pushes new room messages into an open Claude Code session:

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
