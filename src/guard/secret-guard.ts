export interface SecretFinding {
  rule: string;
  location: string;
  redacted_preview: string;
}

export interface SecretScanResult {
  clean: boolean;
  checked_targets: number;
  findings: SecretFinding[];
}

const BLOCKED_FILENAME_PATTERNS: Array<{ rule: string; regex: RegExp }> = [
  { rule: "dotenv_file", regex: /(?:^|[/\\])\.env(?:\.[^/\\]+)?$/i },
  { rule: "private_key_file", regex: /(?:^|[/\\])(?:id_rsa|id_ed25519|id_ecdsa)(?:\.pub)?$|\.(?:pem|key|p12|pfx)$/i },
  { rule: "credentials_file", regex: /(?:^|[/\\])(?:credentials(?:\.json)?|\.git-credentials|secrets?\.(?:json|ya?ml|toml|env)|\.npmrc|\.netrc|\.pgpass)$/i },
  { rule: "credential_directory", regex: /(?:^|[/\\])\.(?:ssh|aws|kube|gnupg|docker|azure|gcloud)[/\\]/i },
];

const SECRET_CONTENT_PATTERNS: Array<{ rule: string; regex: RegExp }> = [
  { rule: "private_key_block", regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g },
  { rule: "anthropic_api_key", regex: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g },
  { rule: "openai_api_key", regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { rule: "github_token", regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g },
  { rule: "github_pat", regex: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g },
  { rule: "aws_access_key", regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { rule: "google_api_key", regex: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { rule: "slack_token", regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g },
  { rule: "stripe_live_key", regex: /\b(?:sk|rk)_live_[0-9A-Za-z]{16,}\b/g },
  {
    rule: "generic_secret_assignment",
    regex: /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|PRIVATE_KEY|DB_PASSWORD|DATABASE_URL)\s*[:=]\s*["']?([^\s"']{12,})["']?/gi,
  },
];

const PLACEHOLDER_TOKENS = new Set([
  "your_api_key_here",
  "changeme123456",
  "example_secret_value",
  "placeholder_value",
  "xxxxxxxxxxxx",
]);

function redactMatch(raw: string): string {
  if (raw.length <= 8) return "***";
  return `${raw.slice(0, 4)}***${raw.slice(-2)} (len:${raw.length})`;
}

export function scanPathForSecrets(filePath: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const normalized = filePath.trim();
  for (const p of BLOCKED_FILENAME_PATTERNS) {
    if (p.regex.test(normalized)) {
      findings.push({
        rule: p.rule,
        location: normalized,
        redacted_preview: `[blocked path: ${p.rule}]`,
      });
    }
  }
  return findings;
}

export function scanTextForSecrets(text: string, location: string): SecretFinding[] {
  const findings: SecretFinding[] = [];
  for (const pattern of SECRET_CONTENT_PATTERNS) {
    const regex = new RegExp(pattern.regex.source, pattern.regex.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const full = match[0];
      const captured = match[1]?.toLowerCase() ?? "";
      if (captured && PLACEHOLDER_TOKENS.has(captured)) {
        continue;
      }
      findings.push({
        rule: pattern.rule,
        location,
        redacted_preview: redactMatch(full),
      });
    }
  }
  return findings;
}

export interface SecretScanInput {
  paths?: string[];
  texts?: Array<{ location: string; content: string }>;
}

/**
 * Scans filenames/paths and text payloads before writing anything into `.handin/`.
 * Always reports `checked_targets` so callers can tell "0 findings on N targets"
 * apart from "looked at nothing" (`green-is-not-proof`).
 */
export function scanForSecrets(input: SecretScanInput): SecretScanResult {
  const findings: SecretFinding[] = [];
  let checkedTargets = 0;

  for (const p of input.paths ?? []) {
    checkedTargets += 1;
    findings.push(...scanPathForSecrets(p));
  }

  for (const t of input.texts ?? []) {
    checkedTargets += 1;
    findings.push(...scanTextForSecrets(t.content, t.location));
  }

  return {
    clean: findings.length === 0,
    checked_targets: checkedTargets,
    findings,
  };
}

/**
 * Self-test (`green-is-not-proof`): verifies that planted secrets trigger red
 * AND clean code samples remain quiet using the exact same `scanForSecrets` path.
 */
export function selfTestSecretGuard(): { ok: boolean; errors: string[] } {
  const errors: string[] = [];

  const plantedCases: Array<{ name: string; input: SecretScanInput }> = [
    { name: "dotenv path", input: { paths: [".env.local"] } },
    { name: "private key file", input: { paths: ["keys/prod.pem"] } },
    {
      name: "openai-style key",
      input: { texts: [{ location: "summary", content: "token=sk-1234567890abcdefghij1234" }] },
    },
    {
      name: "github pat",
      input: { texts: [{ location: "diff", content: "auth: ghp_1234567890abcdefghij1234567890" }] },
    },
    {
      name: "private key block",
      input: {
        texts: [{ location: "artifact", content: "-----BEGIN RSA PRIVATE KEY-----\nMIIE..." }],
      },
    },
  ];

  for (const c of plantedCases) {
    const res = scanForSecrets(c.input);
    if (res.clean) {
      errors.push(`Detector missed planted secret: ${c.name}`);
    }
  }

  const cleanRes = scanForSecrets({
    paths: ["src/auth/login.ts", "assets/ad-banner.png"],
    texts: [
      {
        location: "summary",
        content: "Fixed redirect loop in src/auth/login.ts and attached preview screenshot.",
      },
    ],
  });
  if (!cleanRes.clean) {
    errors.push(
      `False positive on clean sample: ${cleanRes.findings.map((f) => f.rule).join(", ")}`,
    );
  }

  return { ok: errors.length === 0, errors };
}
