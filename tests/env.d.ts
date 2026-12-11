declare module "cloudflare:test" {
  interface ProvidedEnv {
    DB: D1Database;
    CLICKS_ARCHIVE: R2Bucket;
    AUTH_SECRET: string;
  }
}

export {};
