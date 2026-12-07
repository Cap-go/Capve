/**
 * Transient D1 failures (overload, internal error, dropped connection) surface as
 * thrown exceptions. Hono turns an uncaught throw into a plain-text 500, and the
 * dashboard treats a failed GET /api/auth/me as "signed out".
 * Retry reads only. Writes are not retried: a committed insert whose response was lost
 * must not run a second time.
 */

const READ_METHODS = new Set(["first", "all", "raw"]);

const TRANSIENT_D1 = /overloaded|internal error|network connection lost|D1_RESET|database is locked|SQLITE_BUSY|timed out|timeout/i;

export function isTransientD1Error(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_D1.test(message);
}

async function retryRead<T>(run: () => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await run();
    } catch (error) {
      last = error;
      if (attempt === 2 || !isTransientD1Error(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
  throw last;
}

function wrapStatement(stmt: D1PreparedStatement): D1PreparedStatement {
  return new Proxy(stmt, {
    get(target, prop, receiver) {
      if (prop === "bind") {
        const bind = target.bind.bind(target) as (...args: unknown[]) => D1PreparedStatement;
        return (...args: unknown[]) => wrapStatement(bind(...args));
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (READ_METHODS.has(String(prop))) {
        return (...args: unknown[]) => retryRead(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      }
      return value.bind(target);
    },
  });
}

/** Session lookups and other reads retry a transient D1 error. `run`, `batch` and `exec` do not. */
export function retryReads(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => wrapStatement(target.prepare(sql));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
