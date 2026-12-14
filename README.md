# handin

Zero-browser, local-first baton-relay `MCP` (`5` tools) + `CLI` for pairing `Claude Code`, `Claude Desktop`, `Antigravity`, `Cursor`, `Codex`, and Web Chats directly inside your normal AI chat windows—with a `4`-character connection code, dual-chat live status lines, token-quota-saving `1`-way handoffs, and persistent session memory.

## Why handin

- **No third UI, no browser, no background servers**: Stay inside the two AI chats you already have open. Both chats print concise live relay lines (`Antigravity: "..." — starting next step`) as they collaborate.
- **Two modes built for real subscription quotas**:
  - **Collaborative Relay (`mode="relay"`)**: Give roles and a completion criterion (`done_criteria`). Your AI issues a `4`-char `#CODE` (e.g. `#K7M4`); paste it once into the partner chat and both AIs relay hands-free until `done=true` (zero LLM tokens burned while waiting).
  - **Quota-Saving 1-Way Handoff (`mode="handoff"`)**: Running low on `Claude` usage? Drop a compact summary + touched files into `#K7M4` and stop `Claude` immediately (`0` further tokens) so `Antigravity` or `Codex` picks up cleanly.
- **Persistent memory across weeks or months**: Every event is `1` immutable append-only file compiled into `STATE.md` (`~1,314` tokens for all `5` tool schemas). Ask *"work with Anti again"* weeks later and your AI recalls the previous `#CODE`, topic, and memory—or forks a brand-new `#CODE` (`new_session=true`) if you want a fresh chat/model.
- **Built-in guardrails**: Secret Guard blocks `.env`, private keys, and API tokens before disk write; hard turn caps (`max_hops`, default `8`) and `handin_stop` prevent runaway loops.

## One-Time Setup

```bash
npx handin
```

Auto-detects and wires `Claude Code`, `Claude Desktop`, `Antigravity`, `Cursor`, and `Codex` (backing up existing config files automatically) and exits in `< 0.2s`. No daemon ever needs to run.

## Daily Flow

1. **Start together**: Tell your main AI *"Work on this with Anti; Claude implements, Anti verifies in browser; done when all login tests pass."* -> It replies with a `4`-char code like `#K7M4` and waits.
2. **Connect partner**: Paste `#K7M4` into your partner AI chat -> Both chats relay automatically until `done=true` and report back.
3. **Save quota (`handoff`)**: Tell your AI *"My Claude quota is low—hand off current progress to Anti and stop."* -> Drops `#K7M4` and ends immediately.
4. **Days / months later**: Say *"Work with Anti again"* -> Your AI checks `handin_sessions` and asks whether to resume `#K7M4` (with full memory) or mint a fresh `#CODE`.

## The 5 MCP Tools

| Tool | Purpose |
|---|---|
| `handin_sessions` | Recall saved `#CODE` sessions (partner, topic, summary, `STATE.md` memory) or search archived events. |
| `handin_start` | Start/resume a `#CODE` session (`mode`: `"relay"` \| `"handoff"` \| `"web_card"`, `role_split`, `done_criteria`, `new_session`). |
| `handin_pickup` | Join a `#CODE` session, announce incoming partner message in chat, and claim the baton. |
| `handin_reply` | Send work/reply to partner (or finish collaboration with `done=true`) and auto-wait for next turn. |
| `handin_stop` | Immediately stop an active relay (wakes and exits the waiting partner within `200ms`). |

## License

MIT
