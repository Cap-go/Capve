import { afterEach, describe, expect, it, vi } from "vitest";
import { importWithReload, isChunkLoadError } from "../src/lib/lazy-reload";
import { clearDashboardReads, shareFresh } from "../src/lib/dashboard-preload";

const data = new Map<string, string>();
const storage = {
  getItem: (key: string) => data.get(key) ?? null,
  setItem: (key: string, value: string) => data.set(key, value),
  removeItem: (key: string) => data.delete(key),
};

afterEach(() => {
  data.clear();
  clearDashboardReads();
  vi.unstubAllGlobals();
});

describe("chunk reload", () => {
  it("reloads once when a split chunk fails to load, then surfaces the error", async () => {
    const reload = vi.fn();
    vi.stubGlobal("sessionStorage", storage);
    vi.stubGlobal("location", { reload });
    const failure = () => Promise.reject(new TypeError("Failed to fetch dynamically imported module"));
    const pending = importWithReload(failure);
    const result = await Promise.race([
      pending.then(() => "resolved", (error: unknown) => `rejected ${error instanceof Error ? error.message : String(error)}`),
      new Promise((resolve) => setTimeout(() => resolve("hanging"), 30)),
    ]);
    expect(result).toBe("hanging");
    expect(reload).toHaveBeenCalledOnce();
    expect(data.get("capve:chunk-reload")).toBe("1");
    await expect(Promise.race([pending, Promise.resolve("hanging")])).resolves.toBe("hanging");
    await expect(importWithReload(failure)).rejects.toThrow(/dynamically imported module/);
    await expect(importWithReload(failure)).rejects.toThrow(/dynamically imported module/);
    expect(reload).toHaveBeenCalledOnce();
    expect(data.get("capve:chunk-reload")).toBe("1");
    expect(isChunkLoadError(new Error("nope"))).toBe(false);
  });

  it("clears the reload guard after a chunk loads", async () => {
    vi.stubGlobal("sessionStorage", storage);
    data.set("capve:chunk-reload", "1");
    await expect(importWithReload(async () => ({ default: "ok" }))).resolves.toEqual({ default: "ok" });
    expect(data.has("capve:chunk-reload")).toBe(false);
  });
});

describe("dashboard read sharing", () => {
  it("shares one in-flight read and drops a rejected one", async () => {
    let calls = 0;
    const run = () => {
      calls += 1;
      return Promise.resolve(calls);
    };
    const first = shareFresh("billing", run);
    const second = shareFresh("billing", run);
    expect(await first).toBe(1);
    expect(await second).toBe(1);
    expect(calls).toBe(1);
    clearDashboardReads();
    expect(await shareFresh("billing", run)).toBe(2);

    const broken = () => Promise.reject(new Error("down"));
    await expect(shareFresh("onboarding", broken)).rejects.toThrow("down");
    let next = 0;
    expect(await shareFresh("onboarding", () => Promise.resolve(++next))).toBe(1);
  });
});
