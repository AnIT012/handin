import { access, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const START_MARKER = "<!-- handin:start -->";
const END_MARKER = "<!-- handin:end -->";

export function buildAgentsMdSnippet(roomName: string): string {
  return [
    START_MARKER,
    `## handin Pair Protocol (${roomName})`,
    "",
    "- When asked to work together with another AI again without a `#CODE`, call `handin_sessions` first and ask whether to resume the previous `#CODE` session (with preserved memory) or start a new one (`new_session=true`).",
    "- To collaborate back-and-forth until a completion criterion is met, call `handin_start(mode=\"relay\", role_split, done_criteria)`, show the `#CODE` to the user, and call `handin_pickup(code, wait_ms=120000)`. To hand off 1-way and save token quota, pass `mode=\"handoff\"` and end your turn immediately.",
    "- When the user gives a `#CODE` (e.g. `#K7M4`), call `handin_pickup(code)` immediately. Every time a partner message arrives, first print `<Partner>: 「...」ときました。<次の作業>を進めます。` in chat, do your work, and call `handin_reply` (`done=true` once `done_criteria` is satisfied). Never attach `.env` or secrets.",
    END_MARKER,
  ].join("\n");
}

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Idempotently inserts or updates the `handin` collaboration protocol snippet inside `AGENTS.md`.
 * Preserves all existing content outside the markers and writes atomically.
 */
export async function upsertAgentsMdSnippet(
  projectDir: string,
  roomName: string,
): Promise<{ path: string; created: boolean; updated: boolean }> {
  const targetPath = join(projectDir, "AGENTS.md");
  const snippet = buildAgentsMdSnippet(roomName);
  const existed = await fileExists(targetPath);

  if (!existed) {
    const content = `# AGENTS.md\n\n${snippet}\n`;
    const tmp = `${targetPath}.${process.pid}.tmp`;
    await writeFile(tmp, content, "utf8");
    await rename(tmp, targetPath);
    return { path: targetPath, created: true, updated: false };
  }

  const existing = await readFile(targetPath, "utf8");
  const startIdx = existing.indexOf(START_MARKER);
  const endIdx = existing.indexOf(END_MARKER);
  let nextContent: string;

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + END_MARKER.length);
    nextContent = `${before}${snippet}${after}`;
  } else {
    const sep = existing.endsWith("\n") ? "\n" : "\n\n";
    nextContent = `${existing}${sep}${snippet}\n`;
  }

  if (nextContent === existing) {
    return { path: targetPath, created: false, updated: false };
  }

  const tmp = `${targetPath}.${process.pid}.tmp`;
  await writeFile(tmp, nextContent, "utf8");
  await rename(tmp, targetPath);
  return { path: targetPath, created: false, updated: true };
}
