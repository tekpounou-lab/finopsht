import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { buildContentSecurityPolicy } from "../../../../server";

const EXPECTED_OTHER_DIRECTIVES = {
  defaultSrc: "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval';",
  frameAncestors:
    "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com https://ai.studio https://*.run.app https://*.web.app https://*.cloud.google.com;",
  objectSrc: "object-src 'none';",
  baseUri: "base-uri 'self';"
};

describe("FINOPS P0 — Conditional Emulator CSP Security Suite", () => {
  it("1. Authorizes the 6 strict emulator & Vite HMR origins in local emulator mode", () => {
    const csp = buildContentSecurityPolicy({
      NODE_ENV: "development",
      FINOPS_EMULATOR_ONLY: "true"
    } as NodeJS.ProcessEnv);

    expect(csp).toContain(
      "connect-src 'self' https: wss: http://127.0.0.1:9099 http://localhost:9099 http://127.0.0.1:8088 http://localhost:8088 ws://localhost:24678 ws://127.0.0.1:24678;"
    );
    expect(csp).not.toMatch(/\bhttp:|\bws:|\*/.source.replace("\\*", " \\* "));
  });

  it("2. Keeps Production CSP strict with zero local HTTP or WS origins (even if FINOPS_EMULATOR_ONLY is set)", () => {
    const prodCases: Array<NodeJS.ProcessEnv> = [
      { NODE_ENV: "production" } as NodeJS.ProcessEnv,
      { NODE_ENV: "production", FINOPS_EMULATOR_ONLY: "true" } as NodeJS.ProcessEnv,
      { VERCEL: "1", FINOPS_EMULATOR_ONLY: "true" } as NodeJS.ProcessEnv,
      { VERCEL_ENV: "production", FINOPS_EMULATOR_ONLY: "true" } as NodeJS.ProcessEnv,
      { K_SERVICE: "finops-prod", FINOPS_EMULATOR_ONLY: "true" } as NodeJS.ProcessEnv,
      { NODE_ENV: "development" } as NodeJS.ProcessEnv
    ];

    for (const env of prodCases) {
      const csp = buildContentSecurityPolicy(env);
      expect(csp).toContain("connect-src 'self' https: wss:;");
      expect(csp).not.toContain("127.0.0.1");
      expect(csp).not.toContain("localhost:9099");
      expect(csp).not.toContain("localhost:8088");
      expect(csp).not.toContain("ws://");
    }
  });

  it("3. Preserves all other CSP directives identically", () => {
    const prodCsp = buildContentSecurityPolicy({ NODE_ENV: "production" } as NodeJS.ProcessEnv);
    const emuCsp = buildContentSecurityPolicy({
      NODE_ENV: "development",
      FINOPS_EMULATOR_ONLY: "true"
    } as NodeJS.ProcessEnv);

    for (const csp of [prodCsp, emuCsp]) {
      expect(csp).toContain(EXPECTED_OTHER_DIRECTIVES.defaultSrc);
      expect(csp).toContain(EXPECTED_OTHER_DIRECTIVES.frameAncestors);
      expect(csp).toContain(EXPECTED_OTHER_DIRECTIVES.objectSrc);
      expect(csp).toContain(EXPECTED_OTHER_DIRECTIVES.baseUri);
    }
  });

  it("4. Confirms index.html does not inject a second contradictory CSP meta tag", () => {
    const indexHtml = fs.readFileSync(path.resolve(process.cwd(), "index.html"), "utf-8");
    expect(indexHtml.toLowerCase()).not.toContain("content-security-policy");
  });
});
