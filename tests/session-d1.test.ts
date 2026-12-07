import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { sessionUserAfterMe } from "../src/lib/api";
import worker from "../worker";
import { isTransientD1Error } from "../worker/lib/d1-retry";
import type { Env } from "../worker/types";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";

beforeAll(async () => {
  for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
    await env.DB.prepare(statement).run();
  }
});

/**
 * First read of `users` throws `error`. Later reads use the real database.
 * Counts how many times that read was attempted.
 */
function failUserReads(db: D1Database, error: Error): { db: D1Database; attempts: () => number } {
  let attempts = 0;
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!/from users/i.test(sql)) return stmt;
        return new Proxy(stmt, {
          get(statement, key, statementReceiver) {
            if (key !== "bind") return Reflect.get(statement, key, statementReceiver);
            const bind = statement.bind.bind(statement) as (...args: unknown[]) => D1PreparedStatement;
            return (...args: unknown[]) => {
              const bound = bind(...args);
              return new Proxy(bound, {
                get(boundStatement, boundKey, boundReceiver) {
                  if (boundKey !== "first" && boundKey !== "all") {
                    return Reflect.get(boundStatement, boundKey, boundReceiver);
                  }
                  const read = boundStatement[boundKey as "first"].bind(boundStatement) as (...args: unknown[]) => Promise<unknown>;
                  return async (...readArgs: unknown[]) => {
                    attempts += 1;
                    if (attempts === 1) throw error;
                    return read(...readArgs);
                  };
                },
              });
            };
          },
        });
      };
    },
  });
  return { db: wrapped, attempts: () => attempts };
}

async function me(cookie: string, database: D1Database) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request("http://localhost/api/auth/me", { headers: { Cookie: cookie } }),
    { ...env, DB: database } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

describe("transient D1 errors during session lookup", () => {
  it("recognises the overload error and not a schema error", () => {
    expect(isTransientD1Error(new Error("D1 DB is overloaded. Requests queued for too long."))).toBe(true);
    expect(isTransientD1Error(new Error("D1_ERROR: internal error; retry"))).toBe(true);
    expect(isTransientD1Error(new Error("D1_ERROR: no such column: currency"))).toBe(false);
  });

  it("retries GET /api/auth/me when the user lookup is overloaded", async () => {
    const { email, authHeaders } = await registerTestUser();
    const flaky = failUserReads(env.DB, new Error("D1 DB is overloaded. Requests queued for too long."));
    const response = await me(authHeaders.Cookie, flaky.db);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type") ?? "").toContain("application/json");
    const body = await response.json() as { user: { email: string } | null };
    expect(body.user?.email).toBe(email);
    expect(flaky.attempts()).toBe(2);
  });

  it("does not retry a schema error, and the response stays a plain 500", async () => {
    const { authHeaders } = await registerTestUser();
    const flaky = failUserReads(env.DB, new Error("D1_ERROR: no such column: currency"));
    const response = await me(authHeaders.Cookie, flaky.db);
    expect(response.status).toBe(500);
    expect(await response.text()).toBe("Internal Server Error");
    expect(flaky.attempts()).toBe(1);
  });

  it("keeps a signed-in user when /api/auth/me returns 500", () => {
    const current = { id: "usr_1", email: "a@example.com" };
    expect(sessionUserAfterMe(current, 500, null)).toEqual(current);
    expect(sessionUserAfterMe(current, 401, null)).toBeNull();
    expect(sessionUserAfterMe(current, null, null)).toBeNull();
    expect(sessionUserAfterMe(null, 500, null)).toBeNull();
  });
});
