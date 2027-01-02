import process from "node:process";
import { defineConfig } from "@playwright/test";

/** Local-only config: no webServer, points at a running `bun run dev` on :5173. */
export default defineConfig({
  testDir: "./e2e",
  testMatch: ["**/api-connections-real.spec.ts", "**/paused-spend-real.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  use: {
    baseURL: process.env.REAL_APP_URL ?? "http://127.0.0.1:5173",
    channel: process.env.PLAYWRIGHT_CHANNEL ?? "chrome",
    trace: "retain-on-failure",
  },
});
