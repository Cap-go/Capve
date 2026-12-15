import type { User } from "./api";

/**
 * Account-scoped browser cache (in-memory + sessionStorage) so dashboard reloads and
 * tab switches render immediately instead of showing blank loading screens and "..." cells.
 *
 * Security:
 * - Scoped to the browser tab via sessionStorage (never persisted across browser sessions).
 * - Every entry is keyed by `accountId` so switching accounts cannot bleed data.
 * - Cleared immediately on logout, account switch, impersonation change, 401, 402, or 409.
 */

const CACHE_PREFIX = "capve.cache.v1:";
const USER_KEY = "capve.user.v1";
const ONBOARDING_KEY_PREFIX = "capve.onboarding.done.v1:";
/** Nav-only: true when checklist is settled (complete or real click/conversion). Not set for dismissed-only. */
const ONBOARDING_SETTLED_KEY_PREFIX = "capve.onboarding.settled.v1:";
const MAX_MEM_ENTRIES = 150;
const MAX_STORAGE_BYTES = 512 * 1024;

export const DEFAULT_FRESH_MS = 60_000; // 60s fresh window
export const DEFAULT_SWR_MS = 10 * 60_000; // 10m stale-while-revalidate window

type StoredEntry<T> = {
  data: T;
  cachedAt: number;
};

export type CachedResult<T> = {
  data: T;
  cachedAt: number;
  ageMs: number;
  fresh: boolean;
};

export type CacheInvalidationReason = "mutation" | "auth" | "clear";

const mem = new Map<string, StoredEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();
const invalidationListeners = new Set<(accountId: string | null | undefined, reason: CacheInvalidationReason) => void>();
let globalGeneration = 0;
const accountGenerations = new Map<string, number>();

/** Subscribe to account cache invalidations (returns unsubscribe callback). */
export function onCacheInvalidated(
  listener: (accountId: string | null | undefined, reason: CacheInvalidationReason) => void,
): () => void {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}

/** Monotonic invalidation token for an account so pre-mutation GET responses cannot repopulate cache. */
export function cacheGeneration(accountId: string | null | undefined): number {
  if (!accountId) return globalGeneration;
  return globalGeneration + (accountGenerations.get(accountId) ?? 0);
}

function storageKey(accountId: string, key: string): string {
  return `${CACHE_PREFIX}${accountId}:${key}`;
}

function getStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null;
  } catch {
    return null;
  }
}

export function readCached<T>(
  accountId: string | null | undefined,
  key: string,
  options: { freshMs?: number; swrMs?: number; now?: number } = {},
): CachedResult<T> | null {
  if (!accountId) return null;
  const freshMs = options.freshMs ?? DEFAULT_FRESH_MS;
  const swrMs = options.swrMs ?? DEFAULT_SWR_MS;
  const now = options.now ?? Date.now();
  const fullKey = storageKey(accountId, key);

  let entry = mem.get(fullKey) as StoredEntry<T> | undefined;
  if (!entry) {
    const store = getStorage();
    if (store) {
      try {
        const raw = store.getItem(fullKey);
        if (raw) {
          const parsed = JSON.parse(raw) as StoredEntry<T>;
          if (parsed && typeof parsed.cachedAt === "number" && "data" in parsed) {
            entry = parsed;
            mem.set(fullKey, entry);
          }
        }
      } catch {
        // corrupt or blocked storage
      }
    }
  }
  if (!entry) return null;

  const ageMs = Math.max(0, now - entry.cachedAt);
  if (ageMs > swrMs) {
    mem.delete(fullKey);
    try {
      getStorage()?.removeItem(fullKey);
    } catch {
      // ignore
    }
    return null;
  }

  return {
    data: entry.data,
    cachedAt: entry.cachedAt,
    ageMs,
    fresh: ageMs <= freshMs,
  };
}

export type CachedTrendsPayload<T> = {
  trends: T[];
  cost_currency: string;
  revenue_currency: string;
};

/**
 * Read a cached campaign trends payload, treating legacy entries that predate `revenue_currency`
 * as cache misses so the UI never displays a mismatched fallback currency as fresh.
 */
export function readCachedTrends<T>(
  accountId: string | null | undefined,
  key: string,
  options?: { freshMs?: number; swrMs?: number; now?: number },
): CachedResult<CachedTrendsPayload<T>> | null {
  const hit = readCached<Partial<CachedTrendsPayload<T>>>(accountId, key, options);
  if (
    !hit ||
    !Array.isArray(hit.data?.trends) ||
    typeof hit.data.revenue_currency !== "string" ||
    !hit.data.revenue_currency.trim()
  ) {
    return null;
  }
  return hit as CachedResult<CachedTrendsPayload<T>>;
}

export function writeCached<T>(
  accountId: string | null | undefined,
  key: string,
  data: T,
  now = Date.now(),
  expectedGeneration?: number,
): boolean {
  if (!accountId) return false;
  if (expectedGeneration !== undefined && cacheGeneration(accountId) !== expectedGeneration) {
    return false;
  }
  const fullKey = storageKey(accountId, key);
  const entry: StoredEntry<T> = { data, cachedAt: now };

  if (mem.has(fullKey)) mem.delete(fullKey);
  mem.set(fullKey, entry);
  while (mem.size > MAX_MEM_ENTRIES) {
    const oldest = mem.keys().next().value;
    if (oldest !== undefined) mem.delete(oldest);
    else break;
  }

  const store = getStorage();
  if (!store) return true;
  try {
    const serialized = JSON.stringify(entry);
    if (serialized.length > MAX_STORAGE_BYTES) {
      store.removeItem(fullKey);
      return true;
    }
    store.setItem(fullKey, serialized);
  } catch {
    // QuotaExceededError: evict older Capve cache keys once and retry
    try {
      const keys: string[] = [];
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k?.startsWith(CACHE_PREFIX)) keys.push(k);
      }
      for (const k of keys.slice(0, Math.max(1, Math.ceil(keys.length / 2)))) {
        store.removeItem(k);
      }
      store.setItem(fullKey, JSON.stringify(entry));
    } catch {
      try {
        store.removeItem(fullKey);
      } catch {
        // private mode or tight quota; memory cache still works
      }
    }
  }
  return true;
}

export function invalidateAccountCache(
  accountId?: string | null,
  reason: CacheInvalidationReason = "clear",
): void {
  if (accountId) {
    accountGenerations.set(accountId, (accountGenerations.get(accountId) ?? 0) + 1);
  } else {
    globalGeneration += 1;
  }
  const prefix = accountId ? `${CACHE_PREFIX}${accountId}:` : CACHE_PREFIX;
  for (const key of [...mem.keys()]) {
    if (key.startsWith(prefix)) mem.delete(key);
  }
  for (const key of [...inFlight.keys()]) {
    if (key.startsWith(prefix)) inFlight.delete(key);
  }
  const store = getStorage();
  if (store) {
    try {
      const toRemove: string[] = [];
      const onboardingPrefix = accountId ? `${ONBOARDING_KEY_PREFIX}${accountId}` : ONBOARDING_KEY_PREFIX;
      const settledPrefix = accountId ? `${ONBOARDING_SETTLED_KEY_PREFIX}${accountId}` : ONBOARDING_SETTLED_KEY_PREFIX;
      for (let i = 0; i < store.length; i++) {
        const k = store.key(i);
        if (k?.startsWith(prefix)) toRemove.push(k);
        else if (
          reason === "auth" &&
          k &&
          (accountId
            ? k === onboardingPrefix || k === settledPrefix
            : k.startsWith(onboardingPrefix) || k.startsWith(settledPrefix))
        ) {
          toRemove.push(k);
        }
      }
      for (const k of toRemove) store.removeItem(k);
    } catch {
      // ignore
    }
  }
  for (const listener of invalidationListeners) {
    try {
      listener(accountId, reason);
    } catch {
      // ignore listener errors
    }
  }
}

/** Deduplicate identical concurrent GET fetches within the same account. */
export function dedupeInFlight<T>(accountId: string | null | undefined, key: string, loader: () => Promise<T>): Promise<T> {
  if (!accountId) return loader();
  const fullKey = storageKey(accountId, key);
  const existing = inFlight.get(fullKey) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = loader().finally(() => {
    if (inFlight.get(fullKey) === promise) inFlight.delete(fullKey);
  });
  inFlight.set(fullKey, promise);
  return promise;
}

/** Lightweight signed-in user hint for instant reload hydration (always revalidated by /api/auth/me). */
export function readCachedUser(): User | null {
  const store = getStorage();
  if (!store) return null;
  try {
    const raw = store.getItem(USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as User;
    if (parsed && typeof parsed.id === "string" && typeof parsed.email === "string") {
      return parsed;
    }
  } catch {
    // ignore
  }
  return null;
}

export function writeCachedUser(user: User | null): void {
  const store = getStorage();
  if (!store) return;
  try {
    if (!user) store.removeItem(USER_KEY);
    else store.setItem(USER_KEY, JSON.stringify(user));
  } catch {
    // ignore
  }
}

export function isOnboardingDoneCached(accountId: string | null | undefined): boolean {
  if (!accountId) return false;
  try {
    return getStorage()?.getItem(`${ONBOARDING_KEY_PREFIX}${accountId}`) === "1";
  } catch {
    return false;
  }
}

export function markOnboardingDoneCached(accountId: string | null | undefined, done: boolean): void {
  if (!accountId) return;
  try {
    const store = getStorage();
    if (!store) return;
    if (done) store.setItem(`${ONBOARDING_KEY_PREFIX}${accountId}`, "1");
    else store.removeItem(`${ONBOARDING_KEY_PREFIX}${accountId}`);
  } catch {
    // ignore
  }
}

/** True when Getting started should stay out of Tracking (settled traffic), independent of dismiss/skip. */
export function isSetupGuideSettledCached(accountId: string | null | undefined): boolean {
  if (!accountId) return false;
  try {
    return getStorage()?.getItem(`${ONBOARDING_SETTLED_KEY_PREFIX}${accountId}`) === "1";
  } catch {
    return false;
  }
}

export function markSetupGuideSettledCached(accountId: string | null | undefined, settled: boolean): void {
  if (!accountId) return;
  try {
    const store = getStorage();
    if (!store) return;
    if (settled) store.setItem(`${ONBOARDING_SETTLED_KEY_PREFIX}${accountId}`, "1");
    else store.removeItem(`${ONBOARDING_SETTLED_KEY_PREFIX}${accountId}`);
  } catch {
    // ignore
  }
}
