import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SESSION_RETRYING_LABEL, sessionUnreachable, sessionUserAfterMe, sessionView } from "../src/lib/api";
import worker from "../worker";
import { describeApiError, isRetryableReadSql, isTransientD1Error, retryReads } from "../worker/lib/d1-retry";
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
    const error = new Error("D1_ERROR: no such column: currency");
    error.cause = new Error("no such column: currency");
    const flaky = failUserReads(env.DB, error);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await me(authHeaders.Cookie, flaky.db);
      expect(response.status).toBe(500);
      expect(await response.text()).toBe("Internal Server Error");
      expect(flaky.attempts()).toBe(1);
      const logged = spy.mock.calls.flat().map((part) => String(part)).join(" ");
      expect(logged).toContain(describeApiError(error));
      expect(logged).toContain("Error: D1_ERROR: no such column: currency");
      expect(logged).toContain("cause Error: no such column: currency");
      expect(logged).not.toContain(authHeaders.Cookie);
    } finally {
      spy.mockRestore();
    }
  });

  it("keeps a signed-in user when /api/auth/me returns 500 or the network fails", () => {
    const current = { id: "usr_1", email: "a@example.com" };
    expect(sessionUnreachable(500)).toBe(true);
    expect(sessionUnreachable(0)).toBe(true);
    expect(sessionUnreachable(401)).toBe(false);
    expect(sessionUserAfterMe(current, 500, null)).toEqual(current);
    expect(sessionUserAfterMe(current, 0, null)).toEqual(current);
    expect(sessionUserAfterMe(current, 401, null)).toBeNull();
    expect(sessionUserAfterMe(current, null, null)).toBeNull();
    expect(sessionUserAfterMe(null, 500, null)).toBeNull();
    expect(sessionView(false, true, null)).toBe("retrying");
    expect(sessionView(true, true, null)).toBe("retrying");
    expect(sessionView(false, false, null)).toBe("login");
    expect(sessionView(false, true, current)).toBe("ready");
    expect(sessionView(true, false, null)).toBe("loading");
    expect(SESSION_RETRYING_LABEL).toBe("Couldn't reach Capve, retrying");
  });
});

describe("retryReads", () => {
  it("treats SELECT and WITH as reads, and RETURNING or DML as writes", () => {
    expect(isRetryableReadSql("  -- note\nSELECT id FROM users")).toBe(true);
    expect(isRetryableReadSql("/* returning */ WITH x AS (SELECT 1) SELECT * FROM x")).toBe(true);
    expect(isRetryableReadSql("SELECT 'returning' AS label")).toBe(true);
    expect(isRetryableReadSql(
      "UPDATE rotations SET rr_counter = rr_counter + 1 WHERE id = ? RETURNING rr_counter - 1 AS idx",
    )).toBe(false);
    expect(isRetryableReadSql("INSERT INTO t (a) VALUES (?) RETURNING a")).toBe(false);
    expect(isRetryableReadSql(`WITH matched AS (
             SELECT id FROM clicks WHERE id = ?
           )
           UPDATE clicks SET cost_cents = ? WHERE id IN (SELECT id FROM matched)`)).toBe(false);
  });

  it("does not retry UPDATE ... RETURNING via first()", async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS d1_retry_probe (id INTEGER PRIMARY KEY, n INTEGER)").run();
    await env.DB.prepare("INSERT OR REPLACE INTO d1_retry_probe (id, n) VALUES (1, 0)").run();
    const flaky = failSql(env.DB, /returning/i, new Error("D1_ERROR: timed out"));
    const db = retryReads(flaky.db);
    await expect(
      db.prepare("UPDATE d1_retry_probe SET n = n + 1 WHERE id = ? RETURNING n").bind(1).first(),
    ).rejects.toThrow(/timed out/);
    expect(flaky.attempts()).toBe(1);
    const row = await env.DB.prepare("SELECT n FROM d1_retry_probe WHERE id = 1").first<{ n: number }>();
    expect(row?.n).toBe(0);
  });

  it("passes the real bound statements into db.batch", async () => {
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS d1_retry_batch (id INTEGER PRIMARY KEY, n INTEGER)").run();
    await env.DB.prepare("DELETE FROM d1_retry_batch").run();
    const realBound = new WeakSet<object>();
    const underlying = new Proxy(env.DB, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const statement = target.prepare(sql);
            return new Proxy(statement, {
              get(inner, key, innerReceiver) {
                if (key !== "bind") return Reflect.get(inner, key, innerReceiver);
                const bind = inner.bind.bind(inner) as (...args: unknown[]) => D1PreparedStatement;
                return (...args: unknown[]) => {
                  const bound = bind(...args);
                  realBound.add(bound);
                  return bound;
                };
              },
            });
          };
        }
        if (prop === "batch") {
          const batch = target.batch.bind(target) as (statements: D1PreparedStatement[]) => Promise<unknown>;
          return (statements: D1PreparedStatement[]) => {
            expect(statements.length).toBeGreaterThan(0);
            expect(statements.every((stmt) => realBound.has(stmt))).toBe(true);
            return batch(statements);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const db = retryReads(underlying as D1Database);
    await db.batch([
      db.prepare("INSERT INTO d1_retry_batch (id, n) VALUES (?, ?)").bind(1, 1),
      db.prepare("UPDATE d1_retry_batch SET n = n + 1 WHERE id = ?").bind(1),
    ]);
    const row = await env.DB.prepare("SELECT n FROM d1_retry_batch WHERE id = 1").first<{ n: number }>();
    expect(row?.n).toBe(2);
  });
});

/** Throws `error` on the first `first()` whose SQL matches. Later calls run for real. */
function failSql(db: D1Database, sqlPattern: RegExp, error: Error): { db: D1Database; attempts: () => number } {
  let attempts = 0;
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!sqlPattern.test(sql)) return stmt;
        return new Proxy(stmt, {
          get(statement, key, statementReceiver) {
            if (key !== "bind") return Reflect.get(statement, key, statementReceiver);
            const bind = statement.bind.bind(statement) as (...args: unknown[]) => D1PreparedStatement;
            return (...args: unknown[]) => {
              const bound = bind(...args);
              return new Proxy(bound, {
                get(boundStatement, boundKey, boundReceiver) {
                  if (boundKey !== "first") return Reflect.get(boundStatement, boundKey, boundReceiver);
                  const read = boundStatement.first.bind(boundStatement) as () => Promise<unknown>;
                  return async () => {
                    attempts += 1;
                    if (attempts === 1) throw error;
                    return read();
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
