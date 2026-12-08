import type { Env } from "../types";

const CACHE_ORIGIN = "https://cache.capve.internal";
const MAX_MEM_ENTRIES = 200;

type MemEntry = {
  body: string;
  contentType: string;
  expiresAt: number;
};

// Bounded per-isolate fast cache (sub-millisecond hits on warm isolates + works in local dev/tests).
const memCache = new Map<string, MemEntry>();
// Per-account invalidation epoch stored in memory and mirrored into caches.default for colo-wide consistency.
const memEpochs = new Map<string, string>();

function edgeCache(): Cache | null {
  try {
    if (typeof caches !== "undefined" && "default" in caches) {
      return (caches as unknown as { default: Cache }).default;
    }
  } catch {
    // ignore in environments without Cache API
  }
  return null;
}

export function reportCacheTtlSeconds(env: Pick<Env, "REPORT_CACHE_TTL_SECONDS">): number {
  const raw = env.REPORT_CACHE_TTL_SECONDS?.trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return 0;
  return Math.min(Math.trunc(parsed), 3600);
}

/** True for read-only JSON analytics endpoints eligible for short-TTL per-account caching. */
export function isCacheableReportPath(pathname: string): boolean {
  if (pathname === "/api/reports/campaigns") return true;
  if (pathname === "/api/reports/grouped") return true;
  if (pathname === "/api/reports/drilldown") return true;
  if (pathname === "/api/reports/creatives") return true;
  if (/^\/api\/reports\/campaigns\/[^/]+\/trends$/.test(pathname)) return true;
  if (/^\/api\/(programs|campaigns)\/[^/]+\/stats$/.test(pathname)) return true;
  return false;
}

function epochUrl(accountId: string): string {
  return `${CACHE_ORIGIN}/v1/epoch/${encodeURIComponent(accountId)}`;
}

function normalizedQuery(url: URL): string {
  const entries = [...url.searchParams.entries()]
    .filter(([key]) => key !== "fresh")
    .sort(([aKey, aVal], [bKey, bVal]) => aKey.localeCompare(bKey) || aVal.localeCompare(bVal));
  return new URLSearchParams(entries).toString();
}

async function getAccountEpoch(accountId: string): Promise<string> {
  const cache = edgeCache();
  if (cache) {
    try {
      const hit = await cache.match(epochUrl(accountId));
      if (hit) {
        const value = (await hit.text()).trim();
        if (value) {
          memEpochs.set(accountId, value);
          return value;
        }
      }
    } catch {
      // fall back to isolate memory epoch
    }
  }
  const existing = memEpochs.get(accountId);
  if (existing) return existing;
  memEpochs.set(accountId, "0");
  return "0";
}

/**
 * Bump an account's report cache epoch after a mutating API call (campaign edit, deal change,
 * cost update, timezone change, etc.) so subsequent reads immediately recompute fresh stats.
 */
export async function invalidateAccountReportCache(accountId: string): Promise<void> {
  const next = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  memEpochs.set(accountId, next);
  // Drop stale memory entries for this account immediately.
  const prefix = `${CACHE_ORIGIN}/v1/report/${encodeURIComponent(accountId)}/`;
  for (const key of memCache.keys()) {
    if (key.startsWith(prefix)) memCache.delete(key);
  }
  const cache = edgeCache();
  if (cache) {
    try {
      await cache.put(
        epochUrl(accountId),
        new Response(next, {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "public, max-age=86400",
          },
        }),
      );
    } catch {
      // non-fatal
    }
  }
}

export async function buildReportCacheKey(accountId: string, url: URL): Promise<string> {
  const epoch = await getAccountEpoch(accountId);
  const qs = normalizedQuery(url);
  return `${CACHE_ORIGIN}/v1/report/${encodeURIComponent(accountId)}/${epoch}${url.pathname}${qs ? `?${qs}` : ""}`;
}

function setMemEntry(key: string, entry: MemEntry): void {
  if (memCache.has(key)) memCache.delete(key);
  memCache.set(key, entry);
  while (memCache.size > MAX_MEM_ENTRIES) {
    const oldest = memCache.keys().next().value;
    if (oldest !== undefined) memCache.delete(oldest);
    else break;
  }
}

export async function readReportCache(
  key: string,
  now = Date.now(),
): Promise<{ body: string; contentType: string } | null> {
  const mem = memCache.get(key);
  if (mem) {
    if (mem.expiresAt > now) {
      // Refresh LRU position
      memCache.delete(key);
      memCache.set(key, mem);
      return { body: mem.body, contentType: mem.contentType };
    }
    memCache.delete(key);
  }

  const cache = edgeCache();
  if (cache) {
    try {
      const hit = await cache.match(key);
      if (hit) {
        const body = await hit.text();
        const contentType = hit.headers.get("Content-Type") || "application/json; charset=UTF-8";
        const expHeader = Number(hit.headers.get("X-Capve-Expires-At") ?? "0");
        const expiresAt = expHeader > now ? expHeader : now + 15_000;
        if (expHeader > 0 && expHeader <= now) return null;
        setMemEntry(key, { body, contentType, expiresAt });
        return { body, contentType };
      }
    } catch {
      // ignore cache read errors
    }
  }
  return null;
}

export async function writeReportCache(
  key: string,
  body: string,
  contentType: string,
  ttlSeconds: number,
  now = Date.now(),
): Promise<void> {
  if (ttlSeconds <= 0) return;
  const expiresAt = now + ttlSeconds * 1000;
  setMemEntry(key, { body, contentType, expiresAt });
  const cache = edgeCache();
  if (cache) {
    try {
      await cache.put(
        key,
        new Response(body, {
          headers: {
            "Content-Type": contentType,
            "Cache-Control": `public, max-age=${ttlSeconds}`,
            "X-Capve-Expires-At": String(expiresAt),
          },
        }),
      );
    } catch {
      // ignore cache write errors
    }
  }
}

/** Clear isolate cache state (for tests). */
export function clearReportCacheMemory(): void {
  memCache.clear();
  memEpochs.clear();
}
