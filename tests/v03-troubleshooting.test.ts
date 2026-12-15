import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

async function allSource(dir = "src"): Promise<string> {
  let out = "";
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    out += e.isDirectory() ? await allSource(p) : e.name.endsWith(".ts") ? await readFile(p, "utf8") : "";
  }
  return out;
}

describe("docs/TROUBLESHOOTING.md", () => {
  it("quotes messages handin really prints, and ships in the package", async () => {
    const guide = await readFile("docs/TROUBLESHOOTING.md", "utf8");
    const src = await allSource();
    // Every message the guide tells people to look for must still be in the code, word for word.
    const quoted = [...guide.matchAll(/^\*\*"([^"]+)"/gm), ...guide.matchAll(/: "([^"]{20,})"\.\*\*$/gm), ...guide.matchAll(/「([A-Za-z][ -~]{20,})」/g)].map((m) => m[1]!.replace(/\.$/, ""));
    expect(quoted.length).toBeGreaterThanOrEqual(8);
    for (const q of quoted) for (const part of q.split(" / ")) expect(src, part).toContain(part.replace(/^"|"$/g, ""));
    const pkg = JSON.parse(await readFile("package.json", "utf8")) as { files: string[] };
    expect(pkg.files).toContain("docs/TROUBLESHOOTING.md");
  });
});
