import process from "node:process";
import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  // Local-only unmocked self-test; run via `bun run test:api-connections:real`.
  testIgnore: ["**/api-connections-real.spec.ts", "**/paused-spend-real.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 20_000,
  use: {
    baseURL: "http://127.0.0.1:5184",
    channel: process.env.PLAYWRIGHT_CHANNEL,
    trace: "retain-on-failure",
  },
  webServer: {
    // Screenshot / preview builds should show production-shaped postback hosts when APP_URL is set.
    command: "bun run preview --host 127.0.0.1 --port 5184",
    url: "http://127.0.0.1:5184",
    reuseExistingServer: !process.env.CI,
    timeout: 60_000,
    env: {
      ...process.env,
      APP_URL: process.env.APP_URL ?? "https://capve.app",
    },
  },
});
