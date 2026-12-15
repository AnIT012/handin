import { access, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const START_MARKER = "<!-- handin:start -->";
const END_MARKER = "<!-- handin:end -->";

export function buildAgentsMdSnippet(roomName: string): string {
  return [
    START_MARKER,
    `## handin Group Chat Protocol (${roomName})`,
    "",
    "- When asked to work with another AI again without a `#CODE`, call `handin_rooms` first and ask whether to resume a saved `#CODE` room (with preserved memory) or open a new room.",
    "- Call `handin_join` to create or join a room, keep the returned `member_id`, and pass `member_id` on every `handin_read`, `handin_post`, and `handin_leave` call.",
    "- Tell the user each new room message in one short line (who wrote and the gist); do not paste the room's full text, which stays in the room and in `handin view`. Relay user messages meant for the room with `handin_post(author=\"human\")`. Never attach `.env` or secret keys.",
    "- Talk to the user in plain words: only the room code (like `#K7M4`), who is in the room and what was said. Never show member ids, tool names or JSON to the user.",
    END_MARKER,
  ].join("\n");
}

/** Japanese when the PC is set to Japanese (LANG on macOS/Linux, the system locale on Windows). */
export function prefersJapanese(env: NodeJS.ProcessEnv = process.env): boolean {
  const lang = env["LC_ALL"] || env["LC_MESSAGES"] || env["LANG"] || "";
  if (lang) return /^ja/i.test(lang);
  try {
    return /^ja/i.test(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return false;
  }
}

/**
 * The whole first-run experience: three lines, no paths, no jargon. Asking another AI from the chat
 * you are in comes first: in QA it was what felt useful within a minute, while a room needs a second
 * chat to be poked before its answers arrive.
 */
export function firstRunGuide(wiredLabels: readonly string[], ja = prefersJapanese(), helpers: readonly string[] = []): string[] {
  // Only a helper that can really run on this PC is named: naming one that is not installed would
  // make the very first ask fail. With none, the guide is about rooms only.
  const other = helpers[0];
  if (ja) {
    if (wiredLabels.length === 0) {
      return [
        "この PC に対応する AI アプリが見つかりませんでした（Claude・Antigravity・Cursor・Codex）。",
        "どれかを入れてから、もう一度 `npx handin` を実行してください。",
        "詳しく見る：`npx handin --verbose`",
      ];
    }
    return [
      `1. つなぎました：${wiredLabels.join("、")}。それぞれ一度だけ開き直してください。` +
        (wiredLabels.includes("Codex") ? "Codex では、/hooks で handin のフックを一度だけ許可してください。" : ""),
      ...(other
        ? [
            `2. 例えば今のチャットで「${other} にも、このエラーの原因を見てもらって」と頼むと、${other} がこのフォルダのファイルを読み、1 分ほどで同じチャットに答えが届きます。${other} の画面は開かなくて大丈夫です。`,
            "3. 2 つのチャットで話し合わせたい時は「handin のルームを開いて」と言い、出てきた #K7M4 のようなコードをもう片方のチャットに貼ります。",
          ]
        : [
            "2. 片方の AI チャットで「handin のルームを開いて」と言うと、#K7M4 のようなコードが返ってきます。",
            "3. そのコードをもう片方の AI チャットに貼ると、2 つが話せるようになり、あなたもどちらからでも加われます。",
          ]),
    ];
  }
  if (wiredLabels.length === 0) {
    return [
      "No supported AI app was found on this computer (Claude, Antigravity, Cursor, Codex).",
      "Install one of them, then run `npx handin` again.",
      "Details: `npx handin --verbose`",
    ];
  }
  return [
    // Codex runs a new hook only after the user trusts it, and says nothing when one is waiting.
    `1. Connected: ${wiredLabels.join(", ")}. Restart those apps once.` +
      (wiredLabels.includes("Codex") ? " In Codex, also trust handin's hook once under /hooks." : ""),
    ...(other
      ? [
          `2. For example, say in the chat you are in: "Ask ${other} to look at what causes this error too." ${other} reads the files in this folder and its answer arrives in the same chat in about a minute. You do not need to open ${other}.`,
          '3. To have two chats talk it over, say "Open a handin room for this" and paste the code it gives (like #K7M4) into your other chat.',
        ]
      : [
          '2. In one AI chat, say: "Open a handin room for this."  It replies with a code like #K7M4.',
          "3. Paste that code into your other AI chat. Now they can talk, and you can step in from either chat.",
        ]),
  ];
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
