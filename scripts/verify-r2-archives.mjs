#!/usr/bin/env node
/**
 * Pre-migration R2 archive verification gate for `migrations/0050_drop_legacy_d1_clicks.sql`.
 *
 * When the legacy `clicks` table still exists in D1, verifies that every active `rollup_key`
 * and every part key in `raw_keys_json` across `click_archive_days` actually exists in the
 * target Cloudflare R2 bucket before `wrangler d1 migrations apply` drops `clicks`.
 *
 * Uses documented `GET` with `Range: bytes=0-0` (canceling response bodies immediately), respects
 * `Retry-After` headers with exponential backoff on 429/5xx/network errors (never retrying
 * permanent 4xx/SQL errors), and publishes each verified snapshot under a unique `run_id`
 * switched atomically via `_m0050_verified_meta` so concurrent deploys and empty snapshots never
 * race or bypass migration 0050's drift check.
 */

const D1_MAX_BIND_PARAMS = 100;
const VERIFIED_ARCHIVE_COLS = 7;
export const VERIFIED_ARCHIVE_CHUNK_SIZE = Math.floor(D1_MAX_BIND_PARAMS / VERIFIED_ARCHIVE_COLS);

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function retryDelayMs(res, attempt, now = Date.now()) {
  const retryAfter = res?.headers?.get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(60_000, Math.max(500, Math.ceil(secs * 1000)));
    }
    const when = Date.parse(retryAfter);
    if (Number.isFinite(when)) {
      return Math.min(60_000, Math.max(500, when - now));
    }
  }
  return Math.min(60_000, 1000 * 2 ** (attempt - 1));
}

function manifestSignature(rows) {
  return rows
    .map((r) => `${r.program_id}|${r.day}|${r.rollup_key}|${r.raw_keys_json}|${r.archived_at}`)
    .join("\n");
}

export async function runVerifyR2Archives(options = {}) {
  const accountId = options.accountId;
  const apiToken = options.apiToken;
  const dbId = options.dbId || "eb916c67-6e45-4798-a6d9-c0e47f99cb8d";
  const bucket = options.bucket || "capve-clicks-archive";
  const concurrency = Math.max(1, Number(options.concurrency ?? 12));
  const maxRetries = Math.max(1, Number(options.maxRetries ?? 6));
  const dryRun = Boolean(options.dryRun);
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  const nowFn = options.nowFn ?? (() => Date.now());
  const log = options.log ?? console.log;
  const warn = options.warn ?? console.warn;

  if (!accountId || !apiToken) {
    throw new Error("Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN");
  }

  const headers = { Authorization: `Bearer ${apiToken}` };

  async function queryD1(sql, params = []) {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      let res;
      try {
        res = await fetchImpl(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`,
          {
            method: "POST",
            headers: { ...headers, "Content-Type": "application/json" },
            body: JSON.stringify(params.length ? { sql, params } : { sql }),
          },
        );
      } catch (err) {
        if (attempt < maxRetries) {
          await sleepImpl(retryDelayMs(null, attempt, nowFn()));
          continue;
        }
        throw err;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await res.body?.cancel?.().catch(() => {});
        await sleepImpl(retryDelayMs(res, attempt, nowFn()));
        continue;
      }
      if (!res.ok) {
        throw new Error(`D1 query failed (${res.status}): ${await res.text()}`);
      }
      const json = await res.json();
      if (!json.success || !Array.isArray(json.result) || !json.result[0]?.success) {
        throw new Error(`D1 query unsuccessful: ${JSON.stringify(json.errors ?? json)}`);
      }
      return json.result[0].results ?? [];
    }
    throw new Error("D1 query exhausted retries");
  }

  async function r2ObjectExists(key) {
    const encodedPath = key.split("/").map(encodeURIComponent).join("/");
    const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodedPath}`;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      let res;
      try {
        res = await fetchImpl(url, {
          method: "GET",
          headers: { ...headers, Range: "bytes=0-0" },
        });
      } catch (err) {
        if (attempt < maxRetries) {
          await sleepImpl(retryDelayMs(null, attempt, nowFn()));
          continue;
        }
        throw err;
      }
      // Immediately release the body stream so we never buffer object contents.
      await res.body?.cancel?.().catch(() => {});
      if (res.status === 200 || res.status === 206) return true;
      if (res.status === 404) return false;
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await sleepImpl(retryDelayMs(res, attempt, nowFn()));
        continue;
      }
      throw new Error(`R2 GET ${key} failed (${res.status})`);
    }
    throw new Error(`R2 GET ${key} exhausted retries`);
  }

  async function verifyKeysExist(keys) {
    let cursor = 0;
    const missing = [];
    const workers = Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
      while (cursor < keys.length) {
        const key = keys[cursor++];
        const exists = await r2ObjectExists(key);
        if (!exists) missing.push(key);
      }
    });
    await Promise.all(workers);
    return missing;
  }

  async function recordVerifiedManifests(manifests) {
    const runId = globalThis.crypto.randomUUID();
    const stagedAt = nowFn();
    await queryD1(
      `CREATE TABLE IF NOT EXISTS _m0050_verified_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_run_id TEXT NOT NULL
      )`,
    );
    await queryD1(
      `CREATE TABLE IF NOT EXISTS _m0050_verified_archives (
        run_id TEXT NOT NULL,
        program_id TEXT NOT NULL,
        day TEXT NOT NULL,
        rollup_key TEXT NOT NULL,
        raw_keys_json TEXT NOT NULL,
        archived_at INTEGER NOT NULL,
        staged_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (run_id, program_id, day)
      )`,
    );
    // Upgrade any pre-existing staging table created before `staged_at` was introduced,
    // without issuing a failing ALTER TABLE on a fresh table.
    const cols = await queryD1("PRAGMA table_info(_m0050_verified_archives)");
    if (!cols.some((c) => c.name === "staged_at")) {
      await queryD1(
        "ALTER TABLE _m0050_verified_archives ADD COLUMN staged_at INTEGER NOT NULL DEFAULT 0",
      );
    }
    // Write all rows for this run_id BEFORE switching active_run_id so concurrent deploys
    // never observe a partially cleared or partially populated snapshot.
    for (let i = 0; i < manifests.length; i += VERIFIED_ARCHIVE_CHUNK_SIZE) {
      const chunk = manifests.slice(i, i + VERIFIED_ARCHIVE_CHUNK_SIZE);
      const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(", ");
      const params = chunk.flatMap((r) => [
        runId,
        r.program_id,
        r.day,
        r.rollup_key,
        r.raw_keys_json,
        r.archived_at,
        stagedAt,
      ]);
      await queryD1(
        `INSERT INTO _m0050_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         VALUES ${placeholders}`,
        params,
      );
    }
    // Atomically publish this run_id (including when manifests.length === 0, representing an empty snapshot).
    await queryD1(
      `INSERT INTO _m0050_verified_meta (id, active_run_id) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET active_run_id = excluded.active_run_id`,
      [runId],
    );
    // Best-effort cleanup of abandoned runs older than 1 hour so a concurrent deploy that is still
    // staging its own run_id never has its in-progress rows deleted before publishing.
    const staleBefore = stagedAt - 60 * 60 * 1000;
    await queryD1(
      `DELETE FROM _m0050_verified_archives
       WHERE run_id != (SELECT active_run_id FROM _m0050_verified_meta WHERE id = 1)
         AND staged_at < ?`,
      [staleBefore],
    ).catch(() => {});
    return runId;
  }

  const clicksTable = await queryD1(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clicks'",
  );
  if (clicksTable.length === 0) {
    log("Legacy `clicks` table already dropped; skipping pre-0050 R2 archive verification.");
    return { skipped: true, verifiedKeys: 0, verifiedDays: 0, runId: null };
  }

  for (let attempt = 1; attempt <= 3; attempt++) {
    const manifests = await queryD1(
      "SELECT program_id, day, rollup_key, raw_keys_json, archived_at FROM click_archive_days ORDER BY day, program_id",
    );
    const sigBefore = manifestSignature(manifests);
    const keys = new Set();
    for (const row of manifests) {
      if (row.rollup_key) keys.add(row.rollup_key);
      let rawKeys;
      try {
        rawKeys = JSON.parse(row.raw_keys_json);
      } catch {
        throw new Error(`Invalid raw_keys_json for ${row.program_id}/${row.day}`);
      }
      if (!Array.isArray(rawKeys)) {
        throw new Error(`Non-array raw_keys_json for ${row.program_id}/${row.day}`);
      }
      for (const k of rawKeys) {
        if (typeof k !== "string" || !k) {
          throw new Error(`Invalid raw key in ${row.program_id}/${row.day}`);
        }
        keys.add(k);
      }
    }

    const keyList = [...keys];
    const missing = await verifyKeysExist(keyList);
    if (missing.length > 0) {
      const sample = missing.slice(0, 20).map((k) => `  - ${k}`).join("\n");
      throw new Error(
        `ABORTING MIGRATION: ${missing.length} active R2 archive object(s) missing in bucket '${bucket}':\n${sample}`,
      );
    }

    const afterManifests = await queryD1(
      "SELECT program_id, day, rollup_key, raw_keys_json, archived_at FROM click_archive_days ORDER BY day, program_id",
    );
    if (manifestSignature(afterManifests) === sigBefore) {
      let runId = null;
      if (!dryRun) {
        // Persist the verified manifest snapshot (including empty snapshots) so migration 0050
        // atomically aborts if any manifest changes between this check and `DROP TABLE clicks`.
        runId = await recordVerifiedManifests(manifests);
      }
      log(
        `Verified ${keyList.length} active R2 archive object(s) across ${manifests.length} campaign-day(s) in '${bucket}' with zero manifest drift${dryRun ? " (dry-run)" : ""}.`,
      );
      return { skipped: false, verifiedKeys: keyList.length, verifiedDays: manifests.length, runId };
    }
    warn(`click_archive_days changed during R2 verification (attempt ${attempt}/3); retrying...`);
  }

  throw new Error("ABORTING MIGRATION: click_archive_days kept changing during R2 verification.");
}

function isCliEntrypoint() {
  if (typeof process === "undefined" || !Array.isArray(process.argv) || !process.argv[1]) {
    return false;
  }
  const argPath = process.argv[1].replace(/\\/g, "/").replace(/^\.\//, "");
  return import.meta.url.endsWith(`/${argPath}`) || import.meta.url === `file://${argPath}`;
}

if (isCliEntrypoint()) {
  runVerifyR2Archives({
    accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: process.env.CLOUDFLARE_API_TOKEN,
    dbId: process.env.D1_DATABASE_ID,
    bucket: process.env.R2_BUCKET,
    concurrency: process.env.R2_VERIFY_CONCURRENCY,
    maxRetries: process.env.R2_VERIFY_RETRIES,
    dryRun: process.argv.includes("--dry-run"),
  }).catch((err) => {
    console.error("Pre-0050 R2 archive verification failed:", err.message || err);
    process.exit(1);
  });
}
