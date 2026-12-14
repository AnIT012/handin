import { describe, expect, it } from "vitest";
import { scanForSecrets, selfTestSecretGuard } from "../src/index.js";

describe("Secret Guard negative & positive guardrails", () => {
  it("passes its own built-in self-test (all planted secrets fail red, clean code stays quiet)", () => {
    const res = selfTestSecretGuard();
    expect(res.errors).toEqual([]);
    expect(res.ok).toBe(true);
  });

  it("blocks .env and private key paths and counts checked targets", () => {
    const res = scanForSecrets({
      paths: ["src/index.ts", ".env", "config/.env.production", "certs/server.key"],
    });
    expect(res.checked_targets).toBe(4);
    expect(res.clean).toBe(false);
    expect(res.findings.map((f) => f.location)).toEqual([
      ".env",
      "config/.env.production",
      "certs/server.key",
    ]);
  });

  it("redacts detected secrets so raw tokens are never echoed into error messages", () => {
    const rawSecret = "ghp_ABCDEF1234567890abcdef1234567890xy";
    const res = scanForSecrets({
      texts: [{ location: "result_summary", content: `Pushed with ${rawSecret}` }],
    });
    expect(res.clean).toBe(false);
    expect(res.checked_targets).toBe(1);
    const preview = res.findings[0]?.redacted_preview ?? "";
    expect(preview).not.toContain(rawSecret);
    expect(preview).toContain("***");
  });

  it("allows placeholder examples without false positives", () => {
    const res = scanForSecrets({
      paths: ["src/config.ts", "assets/promo.png"],
      texts: [
        {
          location: "docs",
          content: "API_KEY=your_api_key_here\nFixed layout contrast to 4.71.",
        },
      ],
    });
    expect(res.checked_targets).toBe(3);
    expect(res.clean).toBe(true);
    expect(res.findings).toEqual([]);
  });
});
