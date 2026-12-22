import { describe, expect, it } from "vitest";
import { scrub } from "./scrubber.js";

describe("scrub false positives", () => {
  it("leaves kebab-case identifiers containing 'sk-' untouched", () => {
    const input =
      "see risk-management-strategy-2026-plan and task-refactor-the-parser-module";
    expect(scrub(input)).toBe(input);
  });

  it("leaves prose containing 'bearer' untouched", () => {
    const input = "the bearer of bad news arrived";
    expect(scrub(input)).toBe(input);
  });

  it("does not eat across newlines after 'Bearer'", () => {
    const input = "header ends with Bearer\nnextline-token-here";
    expect(scrub(input)).toContain("nextline-token-here");
  });
});

describe("scrub true positives still redact", () => {
  it("redacts a real OpenAI-style key", () => {
    const out = scrub("key=sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z");
    expect(out).toContain("[REDACTED_OPENAI_KEY]");
    expect(out).not.toContain("sk-proj-Ab3dEf6hIj9kLm2nOp5qRs8tUv1wXy4z");
  });

  it("redacts a real Anthropic key", () => {
    const out = scrub('ANTHROPIC_API_KEY="sk-ant-api03-Ab3dEf6hIj9kLm2nOp5q"');
    expect(out).toContain("[REDACTED_ANTHROPIC_KEY]");
  });

  it("redacts a real Authorization bearer token", () => {
    const out = scrub("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def");
    expect(out).toContain("Bearer [REDACTED_TOKEN]");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });
});

describe("scrub — other users' home paths", () => {
  it("collapses Linux /home/<user>/... paths like macOS /Users/...", () => {
    expect(scrub("see /home/alice/projects/app/src/index.ts")).toBe("see ~/index.ts");
    expect(scrub("open /Users/bob/work/notes.md")).toBe("open ~/notes.md");
    // A bare home dir collapses the same way as before (to its basename).
    expect(scrub("in /Users/bob and /home/alice")).toBe("in ~/bob and ~/alice");
  });

  it("leaves system paths and a bare /home alone", () => {
    expect(scrub("ran /usr/bin/node in /home")).toBe("ran /usr/bin/node in /home");
  });
});

describe("scrub — secret formats", () => {
  // Assembled at runtime so secret scanners don't flag this file.
  const body = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
  const cases: Record<string, string> = {
    "GitHub fine-grained PAT": `github_pat_${body}`,
    "GitHub server token": `ghs_${body}`,
    "Stripe live key": `${"sk_"}live_${body}`,
    "Stripe webhook secret": `${"whsec"}_${body}`,
    "Google API key": `AIza${body}`,
    "npm token": `npm_${body}`,
    "Slack token": `${"xox"}b-123456789012-${body}`,
    JWT: `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.${body}`,
    "Anthropic key": `sk-ant-api03-${body}`,
    "classic GitHub PAT": `ghp_${body}`,
    "env API key": `KIE_API_KEY=${body}`,
    "env password": `DB_PASSWORD="${body}"`,
    "env secret with suffix": `JWT_SECRET_KEY: ${body}`,
    "quoted object value": `{ apiKey: "${body}" }`,
    "URL credentials": `postgres://app:${body}@localhost:5432/db`,
    "bearer with base64 characters": `Authorization: Bearer abc/def+${body}`,
    "PEM private key": `-----BEGIN PRIVATE KEY-----\n${body}\n${body}\n-----END PRIVATE KEY-----`,
    "PEM cut before its end": `-----BEGIN RSA PRIVATE KEY-----\n${body}\n${body}`,
  };

  for (const [name, secret] of Object.entries(cases)) {
    it(`redacts a ${name}, plain and JSON-escaped`, () => {
      expect(scrub(`before\n${secret}\nafter`)).not.toContain(body);
      // Tool inputs reach the scrubber through JSON.stringify, where a newline
      // is the two characters \\n directly in front of the key.
      const escaped = scrub(JSON.stringify({ content: `before\n${secret}\nafter` }));
      expect(escaped).not.toContain(body);
      expect(escaped).toContain("after");
    });
  }

  it("leaves code that only names a secret untouched", () => {
    for (const code of [
      "const JWT_SECRET = process.env.JWT_SECRET;",
      "API_KEY=$KIE_API_KEY",
      "API_KEY=<your-key-here>",
      "const API_KEY = readApiKey(config)",
      "interface A { password: string; token: string | null }",
      "MAX_TOKENS=250000000",
      "JWT_SECRET= OPENAI_API_KEY= RESEND_API_KEY=",
      "const token = await getAccessToken(user);",
      "curl http://localhost:3000/users/@me",
      "postgres://${user}:${pass}@host/db",
      "the -----BEGIN PRIVATE KEY----- header must survive",
    ]) {
      expect(scrub(code)).toBe(code);
    }
  });

  it("stays fast on a long unbroken blob", () => {
    const t0 = Date.now();
    scrub("a".repeat(400_000) + " " + "eyJ".repeat(50_000));
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});
