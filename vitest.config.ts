import { defineWorkersConfig } from "@cloudflare/vitest-pool-workers/config";

// This one-case load suite has a disposable process and database. A stacked
// storage rollback would make teardown depend on an idle loopback connection.
const loadSuite = process.env.CAPVE_SPEND_LOAD_SUITE === "1";

export default defineWorkersConfig({
  test: {
    setupFiles: ["./tests/setup-wae.ts"],
    poolOptions: {
      workers: {
        // scripts/test-workers.mjs runs each file in a fresh runtime, sequentially.
        singleWorker: true,
        isolatedStorage: !loadSuite,
        wrangler: { configPath: "./wrangler.vitest.toml" },
        miniflare: {
          bindings: {
            APP_URL: "http://localhost:5173",
            AUTH_SECRET: "test-auth-secret-at-least-32-characters-long",
            PLATFORM_ADMIN_EMAILS: "martindonadieu@gmail.com",
          },
        },
      },
    },
    include: loadSuite ? ["tests/click-storage-load.test.ts"] : ["tests/**/*.test.ts"],
  },
});
