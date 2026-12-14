#!/usr/bin/env node
/**
 * Pre-migration R2 archive verification gate for `migrations/0050_drop_legacy_d1_clicks.sql`.
 *
 * When the legacy `clicks` table still exists in D1, verifies that every active `rollup_key`
 * and every part key in `raw_keys_json` across `click_archive_days` actually exists in the
 * target Cloudflare R2 bucket before `wrangler d1 migrations apply` drops `clicks`.
 *
 * Re-reads the D1 manifest set after verifying R2 objects and retries if any manifest changed
 * mid-verification (up to 3 attempts), failing closed if any object is missing or unreadable.
 */

const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = process.env.CLOUDFLARE_API_TOKEN;
const dbId = process.env.D1_DATABASE_ID || "eb916c67-6e45-4798-a6d9-c0e47f99cb8d";
const bucket = process.env.R2_BUCKET || "capve-clicks-archive";
const concurrency = Math.max(1, Number(process.env.R2_VERIFY_CONCURRENCY || 16));

if (!accountId || !apiToken) {
  console.error("Missing CLOUDFLARE_ACCOUNT_ID or CLOUDFLARE_API_TOKEN");
  process.exit(1);
}

const headers = { Authorization: `Bearer ${apiToken}` };

async function queryD1(sql) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/d1/database/${dbId}/query`,
    {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ sql }),
    },
  );
  if (!res.ok) {
    throw new Error(`D1 query failed (${res.status}): ${await res.text()}`);
  }
  const json = await res.json();
  if (!json.success || !Array.isArray(json.result) || !json.result[0]?.success) {
    throw new Error(`D1 query unsuccessful: ${JSON.stringify(json.errors ?? json)}`);
  }
  return json.result[0].results ?? [];
}

async function headR2Object(key) {
  const encodedPath = key.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${accountId}/r2/buckets/${bucket}/objects/${encodedPath}`,
    { method: "HEAD", headers },
  );
  if (res.status === 200) return true;
  if (res.status === 404) return false;
  throw new Error(`R2 HEAD ${key} failed (${res.status})`);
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
      const exists = await headR2Object(key);
      if (!exists) missing.push(key);
    }
  });
  await Promise.all(workers);
  return missing;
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
      console.log(
        `Verified ${keyList.length} active R2 archive object(s) across ${manifests.length} campaign-day(s) in '${bucket}' with zero manifest drift.`,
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
