import type { Env } from "../types";

export type CacheStatus = "hit" | "miss" | "bypass";

export type DbTimingStats = {
  rpcCalls: number;
  statements: number;
  writes: number;
  sqlMs: number;
};

export type RequestTiming = {
  startedAt: number;
  cacheStatus?: CacheStatus;
  stats: () => DbTimingStats;
};

const WRITE_RE = /^\s*(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;
const RAW_STMT = Symbol("capve.rawStatement");
const REQUEST_TIMINGS = new WeakMap<Request, RequestTiming>();

type RawHolder = D1PreparedStatement & { [RAW_STMT]?: D1PreparedStatement };

/**
 * Lightweight per-request D1 instrumentation for /api/* requests.
 * Tracks RPC round trips, statement count, write count, and busy SQL time
 * so every API response emits an accurate `Server-Timing` header.
 */
export function wrapTimedDb(db: D1Database): { db: D1Database; stats: () => DbTimingStats } {
  let rpcCalls = 0;
  let statements = 0;
  let writes = 0;
  const intervals: Array<[number, number]> = [];
  const stmtSql = new WeakMap<D1PreparedStatement, string>();

  const track = async <T>(stmtCount: number, isWrite: boolean, run: () => Promise<T>): Promise<T> => {
    rpcCalls += 1;
    statements += stmtCount;
    if (isWrite) writes += 1;
    const t0 = performance.now();
    try {
      return await run();
    } finally {
      intervals.push([t0, performance.now()]);
    }
  };

  const wrapStatement = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const isWrite = WRITE_RE.test(sql);
    const wrapped: RawHolder = {
      bind(...values: unknown[]) {
        return wrapStatement(stmt.bind(...values), sql);
      },
      first<T = unknown>(colName?: string) {
        return track(1, isWrite, () =>
          colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>(),
        ) as Promise<T | null>;
      },
      run<T = Record<string, unknown>>() {
        return track(1, isWrite, () => stmt.run<T>());
      },
      all<T = Record<string, unknown>>() {
        return track(1, isWrite, () => stmt.all<T>());
      },
      raw<T = unknown[]>(options?: { columnNames?: boolean }) {
        return track<unknown>(1, isWrite, () =>
          options?.columnNames ? stmt.raw<T>({ columnNames: true }) : stmt.raw<T>(),
        ) as never;
      },
      [RAW_STMT]: stmt,
    };
    stmtSql.set(wrapped, sql);
    return wrapped;
  };

  const timedDb: D1Database = {
    prepare(query: string) {
      return wrapStatement(db.prepare(query), query);
    },
    dump() {
      return db.dump();
    },
    batch<T = unknown>(batchStmts: D1PreparedStatement[]) {
      const raw = batchStmts.map((stmt) => (stmt as RawHolder)[RAW_STMT] ?? stmt);
      const anyWrite = batchStmts.some((stmt) => WRITE_RE.test(stmtSql.get(stmt) ?? ""));
      return track(batchStmts.length, anyWrite, () => db.batch<T>(raw));
    },
    exec(query: string) {
      return track(1, WRITE_RE.test(query), () => db.exec(query));
    },
    withSession(constraintOrBookmark?: string) {
      return db.withSession(constraintOrBookmark);
    },
  };

  const stats = (): DbTimingStats => {
    let sqlMs = 0;
    if (intervals.length > 0) {
      const sorted = [...intervals].sort((a, b) => a[0] - b[0]);
      let curStart = sorted[0]![0];
      let curEnd = sorted[0]![1];
      for (let i = 1; i < sorted.length; i++) {
        const [start, end] = sorted[i]!;
        if (start <= curEnd) {
          if (end > curEnd) curEnd = end;
        } else {
          sqlMs += curEnd - curStart;
          curStart = start;
          curEnd = end;
        }
      }
      sqlMs += curEnd - curStart;
    }
    return { rpcCalls, statements, writes, sqlMs };
  };

  return { db: timedDb, stats };
}

/** Attach per-request D1 timing for /api/* requests. Redirect/postback paths stay untouched. */
export function withRequestTiming(request: Request, env: Env): { env: Env; timing: RequestTiming } {
  const { db, stats } = wrapTimedDb(env.DB);
  const timing: RequestTiming = { startedAt: performance.now(), stats };
  REQUEST_TIMINGS.set(request, timing);
  const timedEnv = new Proxy(env, {
    get(target, prop) {
      if (prop === "DB") return db;
      return Reflect.get(target, prop, target);
    },
  });
  return { env: timedEnv, timing };
}

export function setRequestCacheStatus(request: Request, status: CacheStatus): void {
  const timing = REQUEST_TIMINGS.get(request);
  if (timing) timing.cacheStatus = status;
}

export function formatServerTiming(timing: RequestTiming): string {
  const totalMs = Math.max(0, performance.now() - timing.startedAt);
  const db = timing.stats();
  const parts = [
    `total;dur=${totalMs.toFixed(1)}`,
    `db;dur=${db.sqlMs.toFixed(1)};desc="rpc=${db.rpcCalls} q=${db.statements} w=${db.writes}"`,
  ];
  if (timing.cacheStatus) {
    parts.push(`cache;desc="${timing.cacheStatus}"`);
  }
  return parts.join(", ");
}

/** Append Server-Timing to a response without cloning streaming bodies. */
export function attachServerTiming(response: Response, timing: RequestTiming): Response {
  const headerValue = formatServerTiming(timing);
  const headers = new Headers(response.headers);
  const existing = headers.get("Server-Timing");
  headers.set("Server-Timing", existing ? `${existing}, ${headerValue}` : headerValue);
  if (timing.cacheStatus && !headers.has("X-Capve-Cache")) {
    headers.set("X-Capve-Cache", timing.cacheStatus.toUpperCase());
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
