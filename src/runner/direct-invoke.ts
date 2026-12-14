import { execFile } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DirectInvokeRequest {
  partner: string;
  prompt: string;
  cwd: string;
  resumeConversationId?: string | undefined;
  effort?: "low" | "medium" | "high";
  timeoutMs?: number;
}

export interface DirectInvokeResult {
  ok: boolean;
  response: string;
  conversationId: string | null;
  tokensUsed: number;
  durationMs: number;
  done: boolean;
  backend: "agy" | "claude" | "codex" | "custom";
  error?: string;
}

export type DirectInvoker = (req: DirectInvokeRequest) => Promise<DirectInvokeResult | null>;

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

let cachedAgyPath: string | null | undefined;

export async function findAgyBinary(): Promise<string | null> {
  if (cachedAgyPath !== undefined) return cachedAgyPath;
  const home = homedir();
  const localAppData = process.env["LOCALAPPDATA"] || join(home, "AppData", "Local");
  const candidates =
    process.platform === "win32"
      ? [join(localAppData, "agy", "bin", "agy.exe")]
      : ["agy"];

  for (const c of candidates) {
    if (c === "agy") {
      try {
        await execFileAsync("agy", ["--version"], { timeout: 2_000 });
        cachedAgyPath = "agy";
        return cachedAgyPath;
      } catch {
        continue;
      }
    } else if (await fileExists(c)) {
      cachedAgyPath = c;
      return cachedAgyPath;
    }
  }
  cachedAgyPath = null;
  return null;
}

function isAntigravityPartner(partner: string): boolean {
  const lower = partner.toLowerCase();
  return lower.includes("antigravity") || lower === "anti" || lower === "agy" || lower === "debugger";
}

function parseAgyJsonOutput(stdout: string): {
  response: string;
  conversationId: string | null;
  tokensUsed: number;
} {
  const trimmed = stdout.trim();
  const lines = trimmed.split(/\r?\n/).reverse();
  for (const line of lines) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as {
        conversation_id?: string;
        response?: string;
        usage?: { total_tokens?: number };
      };
      if (typeof parsed.response === "string") {
        return {
          response: parsed.response.trim(),
          conversationId: typeof parsed.conversation_id === "string" ? parsed.conversation_id : null,
          tokensUsed: typeof parsed.usage?.total_tokens === "number" ? parsed.usage.total_tokens : 0,
        };
      }
    } catch {
      // Keep scanning lines
    }
  }
  return { response: trimmed, conversationId: null, tokensUsed: 0 };
}

/**
 * Directly invokes a local CLI-capable partner (`agy.exe -p --effort low [--resume <id>]`)
 * for a SINGLE fast turn (never an unbounded loop) so the human doesn't need to touch the
 * partner window or paste `#CODE` manually.
 */
export const defaultDirectInvoker: DirectInvoker = async (
  req: DirectInvokeRequest,
): Promise<DirectInvokeResult | null> => {
  if (process.env["HANDIN_DISABLE_AUTO_WAKE"] === "1") return null;
  if (!isAntigravityPartner(req.partner)) return null;

  const agyBin = await findAgyBinary();
  if (!agyBin) return null;

  const args: string[] = [
    "--effort",
    req.effort ?? "low",
    "--output-format",
    "json",
    "--disable-slash-commands",
  ];
  if (req.resumeConversationId) {
    args.push("--resume", req.resumeConversationId);
  }
  args.push("-p", req.prompt);

  const startedAt = Date.now();
  try {
    const { stdout } = await execFileAsync(agyBin, args, {
      cwd: req.cwd,
      timeout: req.timeoutMs ?? 60_000,
      maxBuffer: 4_000_000,
    });
    const parsed = parseAgyJsonOutput(stdout);
    const done = /^\[DONE\]/i.test(parsed.response);
    const cleanResponse = parsed.response.replace(/^\[DONE\]\s*/i, "").trim();
    return {
      ok: true,
      response: cleanResponse || "(Completed)",
      conversationId: parsed.conversationId,
      tokensUsed: parsed.tokensUsed,
      durationMs: Date.now() - startedAt,
      done,
      backend: "agy",
    };
  } catch (e) {
    return {
      ok: false,
      response: "",
      conversationId: req.resumeConversationId ?? null,
      tokensUsed: 0,
      durationMs: Date.now() - startedAt,
      done: false,
      backend: "agy",
      error: e instanceof Error ? e.message : String(e),
    };
  }
};

export function buildFastPartnerPrompt(params: {
  code: string;
  fromPartner: string;
  goal: string;
  roleSplit?: string | null;
  doneCriteria?: string | null;
  touchedFiles?: string[];
  artifacts?: string[];
  hop: string;
}): string {
  const lines = [
    `[handin ${params.code} | Turn ${params.hop} | From: ${params.fromPartner}]`,
    `Message: ${params.goal}`,
  ];
  if (params.roleSplit) lines.push(`Role split: ${params.roleSplit}`);
  if (params.doneCriteria) lines.push(`Done criteria: ${params.doneCriteria}`);
  if (params.touchedFiles && params.touchedFiles.length > 0) {
    lines.push(`Touched files: ${params.touchedFiles.join(", ")}`);
  }
  if (params.artifacts && params.artifacts.length > 0) {
    lines.push(`Attached files (in .handin/): ${params.artifacts.join(", ")}`);
  }
  lines.push(
    "Reply concisely (under 200 words) with what you did/found and your next concrete action. If done criteria is already satisfied, start your reply with [DONE].",
  );
  return lines.join("\n").slice(0, 2_400);
}
