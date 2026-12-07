/**
 * Transient D1 failures (overload, internal error, dropped connection) surface as
 * thrown exceptions. Hono turns an uncaught throw into a plain-text 500.
 * Retry reads only. `first` / `all` / `raw` also run UPDATE and INSERT ... RETURNING
 * in this codebase, and a retried write can double-apply after a commit.
 * `run`, `batch` and `exec` are not retried either.
 */

const READ_METHODS = new Set(["first", "all", "raw"]);

const TRANSIENT_D1 = /overloaded|internal error|network connection lost|D1_RESET|database is locked|SQLITE_BUSY|timed out|timeout/i;

const realStatements = new WeakMap<object, D1PreparedStatement>();

export function isTransientD1Error(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return TRANSIENT_D1.test(message);
}

/** Name, message, and cause message. No stack, request, or cookie. */
export function describeApiError(error: unknown): string {
  if (!(error instanceof Error)) return "error";
  const cause = causeText(error.cause);
  const detail = `${error.name}: ${error.message}`;
  return cause ? `${detail} | cause ${cause}` : detail;
}

function causeText(cause: unknown): string | null {
  if (cause == null) return null;
  if (cause instanceof Error) return `${cause.name}: ${cause.message}`;
  if (typeof cause === "string") return cause;
  if (typeof cause === "object" && "message" in cause && typeof cause.message === "string") {
    const name = "name" in cause && typeof cause.name === "string" ? cause.name : "Error";
    return `${name}: ${cause.message}`;
  }
  return null;
}

/**
 * A read starts with SELECT or WITH once comments and whitespace are gone.
 * RETURNING, INSERT, UPDATE, DELETE, and REPLACE INTO are writes. `WITH … UPDATE`
 * (click cost spread) starts with WITH and has no RETURNING, so the write keywords
 * are part of the check. Text inside quotes is not a keyword.
 */
export function isRetryableReadSql(sql: string): boolean {
  const stripped = stripSqlNoise(sql).trim();
  if (!/^(select|with)\b/i.test(stripped)) return false;
  if (/\b(returning|insert|update|delete)\b/i.test(stripped)) return false;
  if (/\breplace\s+into\b/i.test(stripped)) return false;
  return true;
}

function stripSqlNoise(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i);
      i = nl === -1 ? sql.length : nl + 1;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? sql.length : end + 2;
      out += " ";
      continue;
    }
    if (ch === "'") {
      i += 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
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

function unwrapStatement(stmt: D1PreparedStatement): D1PreparedStatement {
  return realStatements.get(stmt) ?? stmt;
}

function wrapStatement(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
  const retry = isRetryableReadSql(sql);
  const proxy = new Proxy(stmt, {
    get(target, prop, receiver) {
      if (prop === "bind") {
        const bind = target.bind.bind(target) as (...args: unknown[]) => D1PreparedStatement;
        return (...args: unknown[]) => wrapStatement(bind(...args), sql);
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      if (retry && READ_METHODS.has(String(prop))) {
        return (...args: unknown[]) => retryRead(() => (value as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      }
      return value.bind(target);
    },
  });
  realStatements.set(proxy, stmt);
  return proxy;
}

/** Session lookups and other reads retry a transient D1 error. Writes do not. */
export function retryReads(db: D1Database): D1Database {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql: string) => wrapStatement(target.prepare(sql), sql);
      }
      if (prop === "batch") {
        const batch = target.batch.bind(target) as (statements: D1PreparedStatement[]) => Promise<unknown>;
        return (statements: D1PreparedStatement[]) => batch(statements.map(unwrapStatement));
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
