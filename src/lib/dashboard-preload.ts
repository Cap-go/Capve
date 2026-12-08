import { api } from "./api";
import { importWithReload } from "./lazy-reload";

const FRESH_MS = 5_000;
const reads = new Map<string, { at: number; promise: Promise<unknown> }>();

/** Reuse an in-flight or just-finished read so first paint does not start it twice. */
export function shareFresh<T>(key: string, run: () => Promise<T>, force = false, now = Date.now()): Promise<T> {
  if (!force) {
    const hit = reads.get(key);
    if (hit && now - hit.at < FRESH_MS) return hit.promise as Promise<T>;
  }
  const promise = run().catch((error: unknown) => {
    const current = reads.get(key);
    if (current?.promise === promise) reads.delete(key);
    throw error;
  });
  reads.set(key, { at: now, promise });
  return promise;
}

export function clearDashboardReads() {
  reads.clear();
}

let dashboardChunk: Promise<unknown> | null = null;

/** Start the dashboard chunk download. Safe to call from the register and login pages. */
export function preloadDashboard(): Promise<unknown> {
  dashboardChunk ??= importWithReload(() => import("../pages/Dashboard"));
  return dashboardChunk;
}

export function loadOnboarding(force = false) {
  return shareFresh("onboarding", () => api.onboarding(), force);
}

export function loadBilling(force = false) {
  return shareFresh("billing", () => api.billing(), force);
}

export function loadAccounts(force = false) {
  return shareFresh("accounts", () => api.accounts(), force);
}

export function loadPrograms(force = false) {
  return shareFresh("programs", () => api.programs(), force);
}

/** /api/onboarding, /billing, /accounts and /programs together, not after each other. */
export function prefetchDashboardReads() {
  void loadOnboarding().catch(() => undefined);
  void loadBilling().catch(() => undefined);
  void loadAccounts().catch(() => undefined);
  void loadPrograms().catch(() => undefined);
}
