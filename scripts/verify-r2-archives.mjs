#!/usr/bin/env node
/**
 * Pre-migration R2 archive verification gate for `migrations/0050_drop_legacy_d1_clicks.sql`.
 *
 * When the legacy `clicks` table still exists in D1, verifies that every active `rollup_key`
 * and every part key in `raw_keys_json` across `click_archive_days` actually exists in the
 * target Cloudflare R2 bucket before `wrangler d1 migrations apply` drops `clicks`.
 *
 * Uses documented `GET` with `Range: bytes=0-0` (canceling response bodies immediately), respects
 * `Retry-After` headers with exponential backoff on 429/5xx/network errors, and publishes each
 * verified snapshot under a unique `run_id` switched atomically via `_m0050_verified_meta` so
 * concurrent deploys and empty snapshots never race or bypass migration 0050's drift check.
 */

import { randomUUID } from "node:crypto";

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
const dbId = process.env.D1_DATABASE_ID || "eb916c67-6e45-4798-a6d9-c0e47f99cb8d";
const bucket = process.env.R2_BUCKET || "capve-clicks-archive";
const concurrency = Math.max(1, Number(process.env.R2_VERIFY_CONCURRENCY || 12));
const maxRetries = Math.max(1, Number(process.env.R2_VERIFY_RETRIES || 6));
const dryRun = process.argv.includes("--dry-run");

if (!accountId || !apiToken) {
  console.error("Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN");
  process.exit(1);
}

const headers = { Authorization: `Bearer ${apiToken}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function retryDelayMs(res, attempt) {
  const retryAfter = res?.headers?.get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(60_000, Math.max(500, Math.ceil(secs * 1000)));
    }
    const when = Date.parse(retryAfter);
    if (Number.isFinite(when)) {
      return Math.min(60_000, Math.max(500, when - Date.now()));
    }
  }
  return Math.min(60_000, 1000 * 2 ** (attempt - 1));
}

async function queryD1(sql, params = []) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`,
        {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(params.length ? { sql, params } : { sql }),
        },
      );
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await sleep(retryDelayMs(res, attempt));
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
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(retryDelayMs(null, attempt));
        continue;
      }
      throw err;
    }
  }
  throw new Error("D1 query exhausted retries");
}

async function r2ObjectExists(key) {
  const encodedPath = key.split("/").map(encodeURIComponent).join("/");
  const url = `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodedPath}`;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await fetch(url, {
        method: "GET",
        headers: { ...headers, Range: "bytes=0-0" },
      });
      // Immediately release the body stream so we never buffer object contents.
      await res.body?.cancel().catch(() => {});
      if (res.status === 200 || res.status === 206) return true;
      if (res.status === 404) return false;
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await sleep(retryDelayMs(res, attempt));
        continue;
      }
      throw new Error(`R2 GET ${key} failed (${res.status})`);
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(retryDelayMs(null, attempt));
        continue;
      }
      throw err;
    }
  }
  throw new Error(`R2 GET ${key} exhausted retries`);
}

function manifestSignature(rows) {
  return rows
    .map((r) => `${r.program_id}|${r.day}|${r.rollup_key}|${r.raw_keys_json}|${r.archived_at}`)
    .join("\n");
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
  const runId = randomUUID();
  const stagedAt = Date.now();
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
  // Upgrade any pre-existing staging table created before `staged_at` was introduced.
  await queryD1(
    "ALTER TABLE _m0050_verified_archives ADD COLUMN staged_at INTEGER NOT NULL DEFAULT 0",
  ).catch(() => {});
  // Write all rows for this run_id BEFORE switching active_run_id so concurrent deploys
  // never observe a partially cleared or partially populated snapshot.
  for (let i = 0; i < manifests.length; i += 16) {
    const chunk = manifests.slice(i, i + 16);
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
}

async function main() {
  const clicksTable = await queryD1(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clicks'",
  );
  if (clicksTable.length === 0) {
    console.log("Legacy `clicks` table already dropped; skipping pre-0050 R2 archive verification.");
    return;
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
      console.error(
        `ABORTING MIGRATION: ${missing.length} active R2 archive object(s) missing in bucket '${bucket}':`,
      );
      for (const k of missing.slice(0, 20)) console.error(`  - ${k}`);
      process.exit(1);
    }

    const afterManifests = await queryD1(
      "SELECT program_id, day, rollup_key, raw_keys_json, archived_at FROM click_archive_days ORDER BY day, program_id",
    );
    if (manifestSignature(afterManifests) === sigBefore) {
      if (!dryRun) {
        // Persist the verified manifest snapshot (including empty snapshots) so migration 0050
        // atomically aborts if any manifest changes between this check and `DROP TABLE clicks`.
        await recordVerifiedManifests(manifests);
      }
      console.log(
        `Verified ${keyList.length} active R2 archive object(s) across ${manifests.length} campaign-day(s) in '${bucket}' with zero manifest drift${dryRun ? " (dry-run)" : ""}.`,
      );
      return;
    }
    console.warn(`click_archive_days changed during R2 verification (attempt ${attempt}/3); retrying...`);
  }

  console.error("ABORTING MIGRATION: click_archive_days kept changing during R2 verification.");
  process.exit(1);
}

main().catch((err) => {
  console.error("Pre-0050 R2 archive verification failed:", err);
  process.exit(1);
});
