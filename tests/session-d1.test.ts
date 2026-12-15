import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { SESSION_RETRYING_LABEL, sessionUnreachable, sessionUserAfterMe, sessionView } from "../src/lib/api";
import worker from "../worker";
import { describeApiError } from "../worker/lib/api-error";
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
  const userStatements = new WeakSet<object>();
  const rawStatements = new WeakMap<object, D1PreparedStatement>();
  const wrapped = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "batch") {
        const batch = target.batch.bind(target) as <T = unknown>(
          statements: D1PreparedStatement[],
        ) => Promise<D1Result<T>[]>;
        return async <T = unknown>(statements: D1PreparedStatement[]) => {
          if (statements.some((s) => userStatements.has(s))) {
            attempts += 1;
            if (attempts === 1) throw error;
          }
          return batch<T>(statements.map((s) => rawStatements.get(s) ?? s));
        };
      }
      if (prop !== "prepare") return Reflect.get(target, prop, receiver);
      return (sql: string) => {
        const stmt = target.prepare(sql);
        if (!/from users/i.test(sql)) return stmt;
        const stmtProxy = new Proxy(stmt, {
          get(statement, key, statementReceiver) {
            if (key !== "bind") return Reflect.get(statement, key, statementReceiver);
            const bind = statement.bind.bind(statement) as (...args: unknown[]) => D1PreparedStatement;
            return (...args: unknown[]) => {
              const bound = bind(...args);
              const boundProxy = new Proxy(bound, {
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
              userStatements.add(bound);
              userStatements.add(boundProxy);
              rawStatements.set(boundProxy, bound);
              return boundProxy;
            };
          },
        });
        userStatements.add(stmt);
        userStatements.add(stmtProxy);
        rawStatements.set(stmtProxy, stmt);
        return stmtProxy;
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

describe("session lookup errors", () => {
  it("logs a thrown D1 error as a plain 500 and does not retry it", async () => {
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
