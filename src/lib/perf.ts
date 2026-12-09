/**
 * Lightweight client-side latency collector for the Capve dashboard.
 * Records every API request's client RTT, parsed Server-Timing header, and cache source,
 * and exposes `window.__capvePerf` for quick inspection in browser DevTools.
 */

export type PerfSource = "client-cache" | "client-swr" | "server-cache" | "origin";

export type ApiPerfSample = {
  path: string;
  method: string;
  durationMs: number;
  source: PerfSource;
  serverTotalMs: number | null;
  serverDbMs: number | null;
  dbRpc: number | null;
  dbQueries: number | null;
  dbWrites: number | null;
  status: number;
  at: number;
};

export type ViewPerfMark = {
  view: string;
  durationMs: number;
  source: PerfSource;
  at: number;
};

const MAX_SAMPLES = 200;
const samples: ApiPerfSample[] = [];
const views: ViewPerfMark[] = [];

function parseServerTiming(header: string | null): {
  serverTotalMs: number | null;
  serverDbMs: number | null;
  dbRpc: number | null;
  dbQueries: number | null;
  dbWrites: number | null;
  serverCache: string | null;
} {
  if (!header) {
    return { serverTotalMs: null, serverDbMs: null, dbRpc: null, dbQueries: null, dbWrites: null, serverCache: null };
  }
  const num = (match: RegExpMatchArray | null) => (match ? Number(match[1]) : null);
  const serverTotalMs = num(header.match(/\btotal;dur=([\d.]+)/));
  const serverDbMs = num(header.match(/\bdb;dur=([\d.]+)/));
  const dbDesc = header.match(/\bdb;[^,]*desc="([^"]+)"/)?.[1] ?? "";
  const dbRpc = num(dbDesc.match(/\brpc=(\d+)/));
  const dbQueries = num(dbDesc.match(/\bq=(\d+)/));
  const dbWrites = num(dbDesc.match(/\bw=(\d+)/));
  const serverCache = header.match(/\bcache;desc="([^"]+)"/)?.[1] ?? null;
  return { serverTotalMs, serverDbMs, dbRpc, dbQueries, dbWrites, serverCache };
}

export function recordApiPerf(entry: {
  path: string;
  method: string;
  durationMs: number;
  status: number;
  source?: PerfSource;
  serverTiming?: string | null;
  cacheHeader?: string | null;
}): void {
  const parsed = parseServerTiming(entry.serverTiming ?? null);
  const cacheHit =
    entry.cacheHeader?.toUpperCase() === "HIT" || parsed.serverCache === "hit";
  const source: PerfSource = entry.source ?? (cacheHit ? "server-cache" : "origin");
  samples.push({
    path: entry.path,
    method: entry.method,
    durationMs: Math.round(entry.durationMs * 10) / 10,
    source,
    serverTotalMs: parsed.serverTotalMs,
    serverDbMs: parsed.serverDbMs,
    dbRpc: parsed.dbRpc,
    dbQueries: parsed.dbQueries,
    dbWrites: parsed.dbWrites,
    status: entry.status,
    at: Date.now(),
  });
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
}

export function recordViewReady(view: string, durationMs: number, source: PerfSource): void {
  views.push({
    view,
    durationMs: Math.round(durationMs * 10) / 10,
    source,
    at: Date.now(),
  });
  if (views.length > 50) views.splice(0, views.length - 50);
}

export function perfSummary() {
  const byEndpoint = new Map<string, ApiPerfSample[]>();
  for (const s of samples) {
    const key = `${s.method} ${s.path.split("?")[0]}`;
    const list = byEndpoint.get(key) ?? [];
    list.push(s);
    byEndpoint.set(key, list);
  }
  const endpoints = [...byEndpoint.entries()].map(([endpoint, list]) => {
    const sorted = list.map((item) => item.durationMs).sort((a, b) => a - b);
    const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
    const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
    const cacheHits = list.filter((item) => item.source !== "origin").length;
    const latest = list[list.length - 1]!;
    return {
      endpoint,
      count: list.length,
      cacheHits,
      p50Ms: p50,
      p95Ms: p95,
      lastMs: latest.durationMs,
      lastSource: latest.source,
      lastServerDbMs: latest.serverDbMs,
      lastDbRpc: latest.dbRpc,
    };
  });
  return { endpoints, recentViews: views.slice(-10), totalSamples: samples.length };
}

export function installPerfInspector(): void {
  if (typeof window === "undefined") return;
  (window as unknown as Record<string, unknown>).__capvePerf = {
    summary: perfSummary,
    samples: () => [...samples],
    views: () => [...views],
    clear: () => {
      samples.length = 0;
      views.length = 0;
    },
  };
}
