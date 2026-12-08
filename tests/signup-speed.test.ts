import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../worker";
import { initSql } from "./schema";
import { hashPassword, verifyPassword } from "../worker/lib/password";
import type { Env } from "../worker/types";

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

async function hashAt(password: string, iterations: number): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, 256);
  return `pbkdf2:${iterations}:${toBase64(salt)}:${toBase64(new Uint8Array(bits))}`;
}

beforeAll(async () => {
  for (const sql of initSql.split(";").map((part) => part.trim()).filter(Boolean)) await env.DB.prepare(sql).run();
});

describe("signup speed", () => {
  it("keeps older iteration counts verifiable", async () => {
    const password = "test-password-12";
    const legacy = await hashAt(password, 1_000);
    expect(legacy.startsWith("pbkdf2:1000:")).toBe(true);
    expect(await verifyPassword(password, legacy)).toBe(true);
    expect(await verifyPassword("wrong-password", legacy)).toBe(false);
    const current = await hashPassword(password);
    expect(current.startsWith("pbkdf2:100000:")).toBe(true);
    expect(await verifyPassword(password, current)).toBe(true);
  });

  it("answers register before a slow verification email finishes", async () => {
    const original = globalThis.fetch;
    let upstreamMs = 0;
    globalThis.fetch = async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (!url.includes("bentonow.com")) return original(input);
      const started = performance.now();
      await new Promise((resolve) => setTimeout(resolve, 800));
      upstreamMs = performance.now() - started;
      return Response.json({ results: 1 });
    };
    const email = `fast-${crypto.randomUUID()}@example.com`;
    const bentoEnv = {
      ...env,
      APP_URL: "https://capve.app",
      BENTO_SITE_UUID: "site",
      BENTO_PUBLISHABLE_KEY: "pub",
      BENTO_SECRET_KEY: "sec",
    } as Env;
    try {
      const ctx = createExecutionContext();
      const started = performance.now();
      const res = await worker.fetch(new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "test-password-12", name: "Fast", plan: "pro", emailTips: true }),
      }), bentoEnv, ctx);
      const responseMs = performance.now() - started;
      expect(res.status).toBe(201);
      expect(responseMs).toBeLessThan(400);
      const body = await res.json<{ user: { id: string; email: string; role: string; email_verified: boolean; account_id: string } }>();
      expect(body.user).toMatchObject({
        email,
        role: "owner",
        email_verified: false,
        account_id: body.user.id,
      });
      const billing = await env.DB.prepare("SELECT plan FROM account_billing WHERE account_id = ?").bind(body.user.id).first<{ plan: string }>();
      expect(billing?.plan).toBe("pro");
      const tips = await env.DB.prepare("SELECT email_tips FROM account_onboarding WHERE account_id = ?").bind(body.user.id).first<{ email_tips: number }>();
      expect(tips?.email_tips).toBe(1);
      const tokens = await env.DB.prepare("SELECT COUNT(*) AS n FROM auth_tokens WHERE user_id = ? AND kind = 'verify'").bind(body.user.id).first<{ n: number }>();
      expect(tokens?.n).toBe(1);
      expect(upstreamMs).toBe(0);
      await waitOnExecutionContext(ctx);
      expect(upstreamMs).toBeGreaterThan(700);
      const again = await worker.fetch(new Request("http://localhost/api/auth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, password: "test-password-12" }),
      }), bentoEnv, createExecutionContext());
      expect(again.status).toBe(409);
    } finally {
      globalThis.fetch = original;
    }
  });
});
