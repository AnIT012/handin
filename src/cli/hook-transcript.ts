import { open, stat } from "node:fs/promises";

/**
 * Reading a chat's own transcript for the Stop hook, in the two layouts we know:
 *
 * - Claude Code: one JSON object per line. The role is `type` ("user" / "assistant") or
 *   `message.role` (request-log lines). Content blocks are `text`, `tool_use` {id, name, input}
 *   and `tool_result` {tool_use_id, content}.
 * - Antigravity: one JSON object per line with `type` PLANNER_RESPONSE (`content`, `tool_calls`
 *   [{name, args}]), GENERIC (a tool's return, `content`), USER_INPUT and SYSTEM_MESSAGE.
 *
 * - Codex: one JSON object per line, `{type, payload}`. `response_item` payloads are `message`
 *   (role user / assistant), `function_call` {name, arguments, call_id} with its
 *   `function_call_output`, and `custom_tool_call` "exec" {input: JavaScript that calls tools}
 *   with its `custom_tool_call_output`. The Codex app calls MCP tools from inside that script.
 *
 * All are flattened into the same small list of events. Only structure is trusted: text inside
 * messages is never searched for ids.
 */
export type TranscriptLayout = "claude-code" | "antigravity" | "codex";

export type TranscriptEvent =
  | { k: "user" }
  | { k: "call"; name: string; input: Record<string, unknown>; id: string | null }
  | { k: "result"; callName: string | null; text: string }
  | { k: "say"; text: string };

const TAIL_BYTES = 4 * 1024 * 1024;
export const MEMBER_ID_RE = /^mb_[0-9A-Z]{4}_[0-9A-Z]{20,32}$/;
const HANDIN_TOOL_RE = /(?:^|__)(handin_(?:join|read|post|leave))$/;

/** The tail of the transcript file, or undefined when it cannot be read. */
export async function readTranscriptTail(path: string): Promise<string | undefined> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return undefined;
  }
  const start = Math.max(0, size - TAIL_BYTES);
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    return buf.toString("utf8");
  } finally {
    await fh.close();
  }
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function parseObj(v: unknown): Record<string, unknown> | null {
  if (typeof v !== "string") return obj(v);
  try {
    return obj(JSON.parse(v));
  } catch {
    return null;
  }
}

/**
 * Antigravity 2.0 writes each string argument JSON-encoded (`"ToolName": "\"handin_read\""`).
 * Seen in a real transcript: without decoding, no handin call was found at all.
 */
function decodeArgs(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "string" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try {
        const d = JSON.parse(v) as unknown;
        out[k] = typeof d === "string" ? d : v;
        continue;
      } catch {
        // not an encoded string after all
      }
    }
    out[k] = v;
  }
  return out;
}

/** Antigravity 2.0 starts a tool's output with "Created At: …" / "Completed At: …" lines. */
function stripStepTimes(text: string): string {
  return text.replace(/^(?:(?:Created|Completed) At: [^\n]*\r?\n)+/, "");
}

/** The handin tool a call is, or null. Antigravity may call it through a generic MCP tool. */
export function handinToolOf(name: string, input: Record<string, unknown>): string | null {
  const direct = HANDIN_TOOL_RE.exec(name);
  if (direct) return direct[1]!;
  for (const v of Object.values(input)) {
    if (typeof v === "string") {
      const m = HANDIN_TOOL_RE.exec(v.trim());
      if (m) return m[1]!;
    }
  }
  return null;
}

/** The arguments a handin call was given (Antigravity's generic MCP tool nests them). */
function handinArgs(input: Record<string, unknown>): Record<string, unknown> {
  return parseObj(input["Arguments"]) ?? parseObj(input["arguments"]) ?? input;
}

/**
 * A handin CLI command the chat ran itself (`handin post --member mb_…`), for apps that reach
 * handin through their shell. Only the `--member` argument of a command that runs handin.
 */
const CLI_RE = /(?:^|[\s"'\/\\])handin(?:[\/\\]dist[\/\\]cli[\/\\]index)?(?:\.js)?["']?\s+(join|read|post|leave)\b[^\n]*?--member[=\s]+["']?(mb_[0-9A-Z]{4}_[0-9A-Z]{20,32})\b/;

function handinCli(input: Record<string, unknown>): { tool: string; memberId: string } | null {
  for (const key of ["CommandLine", "command", "cmd"]) {
    const v = input[key];
    if (typeof v !== "string") continue;
    const m = CLI_RE.exec(v);
    if (m) return { tool: `handin_${m[1]}`, memberId: m[2]! };
  }
  return null;
}

function blockText(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((p) => (typeof obj(p)?.["text"] === "string" ? (obj(p)!["text"] as string) : "")).join("");
  return "";
}

function claudeEvents(lines: Array<Record<string, unknown>>): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  const callNames = new Map<string, string>();
  const seenCalls = new Set<string>();
  const seenResults = new Set<string>();
  for (const entry of lines) {
    const message = obj(entry["message"]);
    if (!message) continue;
    const role = entry["type"] === "user" || entry["type"] === "assistant" ? entry["type"] : message["role"];
    const content = message["content"];
    if (role === "user") {
      const blocks = Array.isArray(content) ? content.map(obj).filter((b): b is Record<string, unknown> => b !== null) : [];
      const results = blocks.filter((b) => b["type"] === "tool_result");
      if (results.length === 0) {
        out.push({ k: "user" });
        continue;
      }
      for (const b of results) {
        const id = typeof b["tool_use_id"] === "string" ? b["tool_use_id"] : "";
        if (id && seenResults.has(id)) continue; // the same result logged twice
        if (id) seenResults.add(id);
        out.push({ k: "result", callName: callNames.get(id) ?? null, text: blockText(b["content"]) });
      }
    } else if (role === "assistant" && Array.isArray(content)) {
      for (const raw of content) {
        const b = obj(raw);
        if (!b) continue;
        if (b["type"] === "text" && typeof b["text"] === "string") out.push({ k: "say", text: b["text"] });
        if (b["type"] === "tool_use" && typeof b["name"] === "string") {
          const id = typeof b["id"] === "string" ? b["id"] : null;
          if (id && seenCalls.has(id)) continue;
          if (id) seenCalls.add(id);
          const input = obj(b["input"]) ?? {};
          const tool = handinToolOf(b["name"], input);
          if (id) callNames.set(id, tool ?? b["name"]);
          out.push({ k: "call", name: tool ?? b["name"], input: tool ? handinArgs(input) : input, id });
        }
      }
    }
  }
  return out;
}

/** A handin call written in a Codex "exec" script: `handin_post({ member_id: "mb_…", … })`. */
const CODE_CALL_RE = /\b(?:[A-Za-z0-9]+__)*(handin_(?:join|read|post|leave))\s*\(\s*\{([^}]*)\}/g;
const CODE_MEMBER_RE = /\bmember_id\s*:\s*["'`](mb_[0-9A-Z]{4}_[0-9A-Z]{20,32})["'`]/;
const OUTPUT_MEMBER_RE = /"member_id"\s*:\s*"(mb_[0-9A-Z]{4}_[0-9A-Z]{20,32})"/;

function codexOutputText(o: unknown): string {
  if (typeof o === "string") return o;
  const rec = obj(o);
  if (rec && "content" in rec) return blockText(rec["content"]);
  return blockText(o);
}

function codexEvents(lines: Array<Record<string, unknown>>): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  const callNames = new Map<string, string | null>();
  for (const entry of lines) {
    if (entry["type"] !== "response_item") continue;
    const p = obj(entry["payload"]);
    if (!p) continue;
    const kind = p["type"];
    if (kind === "message") {
      if (p["role"] === "user") out.push({ k: "user" });
      else if (p["role"] === "assistant") out.push({ k: "say", text: blockText(p["content"]) });
    } else if (kind === "function_call" && typeof p["name"] === "string") {
      const input = parseObj(p["arguments"]) ?? {};
      const tool = handinToolOf(p["name"], input);
      if (typeof p["call_id"] === "string") callNames.set(p["call_id"], tool);
      out.push({ k: "call", name: tool ?? p["name"], input, id: typeof p["call_id"] === "string" ? p["call_id"] : null });
    } else if (kind === "custom_tool_call" && typeof p["input"] === "string") {
      // Only what the script passes to a handin tool, never other text in it.
      const tools: string[] = [];
      for (const m of p["input"].matchAll(CODE_CALL_RE)) {
        const tool = m[1]!;
        tools.push(tool);
        const id = CODE_MEMBER_RE.exec(m[2]!)?.[1];
        out.push({ k: "call", name: tool, input: id ? { member_id: id } : {}, id: null });
      }
      if (typeof p["call_id"] === "string") callNames.set(p["call_id"], tools.length === 1 ? tools[0]! : null);
    } else if ((kind === "function_call_output" || kind === "custom_tool_call_output") && typeof p["call_id"] === "string") {
      const callName = callNames.get(p["call_id"]) ?? null;
      let text = codexOutputText(p["output"]);
      if (callName === "handin_join" && !parseObj(text)) {
        // The script's output wraps the tool's JSON in its own lines; keep only the seat it got.
        const id = OUTPUT_MEMBER_RE.exec(text)?.[1];
        text = id ? JSON.stringify({ member_id: id }) : text;
      }
      out.push({ k: "result", callName, text });
    }
  }
  return out;
}

function antigravityEvents(lines: Array<Record<string, unknown>>): TranscriptEvent[] {
  const out: TranscriptEvent[] = [];
  let lastCalls: string[] = [];
  for (const entry of lines) {
    const type = entry["type"];
    if (type === "USER_INPUT") {
      out.push({ k: "user" });
    } else if (type === "PLANNER_RESPONSE") {
      const calls = Array.isArray(entry["tool_calls"]) ? entry["tool_calls"].map(obj).filter((c): c is Record<string, unknown> => c !== null) : [];
      if (typeof entry["content"] === "string" && entry["content"].trim()) out.push({ k: "say", text: entry["content"] });
      lastCalls = [];
      for (const c of calls) {
        if (typeof c["name"] !== "string") continue;
        const input = decodeArgs(parseObj(c["args"]) ?? {});
        const tool = handinToolOf(c["name"], input);
        const cli = tool ? null : handinCli(input);
        // A CLI run's output is plain text, not a handin result: it is not read as one.
        lastCalls.push(tool ?? c["name"]);
        if (cli) out.push({ k: "call", name: cli.tool, input: { member_id: cli.memberId, via_cli: true }, id: null });
        else out.push({ k: "call", name: tool ?? c["name"], input: tool ? handinArgs(input) : input, id: null });
      }
    } else if (type === "GENERIC") {
      // Returns follow their calls in order; with several calls in one step we cannot tell which.
      out.push({ k: "result", callName: lastCalls.length === 1 ? lastCalls[0]! : null, text: stripStepTimes(blockText(entry["content"])) });
      lastCalls = lastCalls.slice(1);
    }
  }
  return out;
}

export function transcriptEvents(text: string, layout: TranscriptLayout): TranscriptEvent[] {
  const lines: Array<Record<string, unknown>> = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const v = obj(JSON.parse(line));
      if (v) lines.push(v);
    } catch {
      // the tail may start mid-line
    }
  }
  if (layout === "codex") return codexEvents(lines);
  return layout === "claude-code" ? claudeEvents(lines) : antigravityEvents(lines);
}

const isHandin = (name: string | null): boolean => name !== null && /^handin_(?:join|read|post|leave)$/.test(name);

/**
 * member_ids this chat itself used, in order: the `member_id` argument of its own handin calls,
 * and the `member_id` its handin_join calls returned.
 */
export function memberIdsFromEvents(events: readonly TranscriptEvent[]): string[] {
  const out: string[] = [];
  for (const e of events) {
    if (e.k === "call" && isHandin(e.name)) {
      const id = e.input["member_id"];
      if (typeof id === "string" && MEMBER_ID_RE.test(id)) out.push(id);
    } else if (e.k === "result" && e.callName === "handin_join") {
      const id = parseObj(e.text)?.["member_id"];
      if (typeof id === "string" && MEMBER_ID_RE.test(id)) out.push(id);
    }
  }
  return out;
}

export function memberIdsFromTranscript(text: string, layout: TranscriptLayout = "claude-code"): string[] {
  return memberIdsFromEvents(transcriptEvents(text, layout));
}

export interface RoomLine {
  code: string;
  seq: number;
  from: string;
  to: string[];
  body: string;
  attachments: string[];
}

/** Text compared loosely: quotes, markdown marks, entities and all spacing do not matter. */
function loose(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/[*_`#>\\|]/g, "")
    .replace(/\s+/g, "");
}

function wasShown(line: RoomLine, shownLoose: string): boolean {
  const parts = line.body
    .split(/\r?\n/)
    .map(loose)
    .filter((p) => p.length >= 2);
  return parts.every((p) => shownLoose.includes(p));
}

function collectStrings(v: unknown, out: string[]): void {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => collectStrings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach((x) => collectStrings(x, out));
}

/**
 * Room messages from others that this chat received in its current turn (from its handin tool
 * results, plus `delivered`, the ones a wake-up carried) but never put in front of the user:
 * not in its replies, nor in what it sent through another tool. The turn starts at the last
 * message from the user's side.
 */
export function unshownRoomLines(events: readonly TranscriptEvent[], delivered: readonly RoomLine[] = []): RoomLine[] {
  let start = 0;
  events.forEach((e, i) => {
    if (e.k === "user") start = i + 1;
  });
  const received: Array<{ at: number; line: RoomLine }> = delivered.map((line) => ({ at: start - 1, line }));
  const shown: Array<{ at: number; text: string }> = [];
  for (let i = start; i < events.length; i++) {
    const e = events[i]!;
    if (e.k === "say") shown.push({ at: i, text: e.text });
    else if (e.k === "call" && !isHandin(e.name)) {
      const strs: string[] = [];
      collectStrings(e.input, strs);
      shown.push({ at: i, text: strs.join("\n") });
    } else if (e.k === "result" && isHandin(e.callName)) {
      // Only a return we can tie to this chat's own handin call; anything else could be made up.
      const r = parseObj(e.text);
      const you = r?.["you"];
      const code = r?.["code"];
      const msgs = r?.["messages"];
      if (typeof you !== "string" || typeof code !== "string" || !Array.isArray(msgs)) continue;
      for (const raw of msgs) {
        const m = obj(raw);
        if (!m || typeof m["body"] !== "string" || typeof m["seq"] !== "number") continue;
        if (m["from"] === you || m["via"] === you) continue; // its own words, or the user's words typed in this chat
        received.push({
          at: i,
          line: {
            code,
            seq: m["seq"],
            from: String(m["from"] ?? ""),
            to: Array.isArray(m["to"]) ? m["to"].map(String) : [],
            body: m["body"],
            attachments: Array.isArray(m["attachments"]) ? m["attachments"].map(String) : [],
          },
        });
      }
    }
  }
  // A message may arrive twice (carried by the wake-up, then read): it counts from the first time.
  const first = new Map<string, { at: number; line: RoomLine }>();
  for (const r of received) {
    const key = `${r.line.code}:${r.line.seq}`;
    const had = first.get(key);
    if (!had || r.at < had.at) first.set(key, r);
  }
  const missing: RoomLine[] = [];
  for (const { at, line } of first.values()) {
    const after = loose(shown.filter((s) => s.at > at).map((s) => s.text).join("\n"));
    if (!wasShown(line, after)) missing.push(line);
  }
  return missing.sort((a, b) => (a.code === b.code ? a.seq - b.seq : a.code.localeCompare(b.code)));
}
