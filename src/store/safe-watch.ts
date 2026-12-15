import { watch, type FSWatcher } from "node:fs";

/**
 * fs.watch that never takes the process down. On Windows a watched folder that is removed (or
 * locked by a sync app) makes the watcher emit an `EPERM` error event; with no listener that
 * error is thrown and kills the MCP server, so the chat loses its handin tools. The watcher
 * closes itself instead; callers keep polling as their backup.
 */
export function safeWatch(dir: string, onChange: () => void): FSWatcher | null {
  try {
    const w = watch(dir, onChange);
    w.on("error", () => {
      try {
        w.close();
      } catch {
        // already closed
      }
    });
    return w;
  } catch {
    return null;
  }
}
