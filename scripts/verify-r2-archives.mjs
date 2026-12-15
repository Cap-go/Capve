#!/usr/bin/env node
/**
 * Pre-migration R2 archive verification gate for `migrations/0051_drop_legacy_d1_clicks.sql`.
 *
 * When the legacy `clicks` table still exists in D1, verifies that every active `rollup_key`
 * and every part key in `raw_keys_json` across `click_archive_days` actually exists in the
 * target Cloudflare R2 bucket before `wrangler d1 migrations apply` drops `clicks`.
 *
 * Uses documented `GET` with `Range: bytes=0-0` (canceling response bodies immediately), respects
 * `Retry-After` headers with exponential backoff on 429/5xx/network/mid-body transport errors
 * (never retrying permanent 4xx/SQL errors), stages chunks idempotently (`ON CONFLICT DO NOTHING`
 * + post-stage readback), and publishes each verified snapshot atomically and monotonically via
 * `_m0051_verified_meta` only while its full staged snapshot is intact.
 */

const D1_MAX_BIND_PARAMS = 100;
const VERIFIED_ARCHIVE_COLS = 7;
export const VERIFIED_ARCHIVE_CHUNK_SIZE = Math.floor(D1_MAX_BIND_PARAMS / VERIFIED_ARCHIVE_COLS);

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parsePositiveInt(raw, fallback, name) {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "string" && raw.trim() === "") {
    throw new Error(`Invalid ${name}: expected a positive integer, got empty string`);
  }
  const n = typeof raw === "number" ? raw : Number(String(raw).trim());
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    throw new Error(`Invalid ${name}: expected a positive finite integer, got '${raw}'`);
  }
  return n;
}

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
  return [...rows]
    .sort((a, b) => a.day.localeCompare(b.day) || a.program_id.localeCompare(b.program_id))
    .map((r) => `${r.program_id}|${r.day}|${r.rollup_key}|${r.raw_keys_json}|${r.archived_at}`)
    .join("\n");
}

function normalizePosixPath(p) {
  const slashes = p.replace(/\\/g, "/");
  const isAbs = slashes.startsWith("/");
  const drive = /^[A-Za-z]:\//.test(slashes) ? slashes.slice(0, 2) : "";
  const rest = drive ? slashes.slice(2) : slashes;
  const parts = [];
  for (const seg of rest.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
      else if (!isAbs && !drive) parts.push("..");
    } else {
      parts.push(seg);
    }
  }
  return `${drive}${isAbs || drive ? "/" : ""}${parts.join("/")}`;
}

export function isCliEntrypoint(
  moduleUrl = import.meta.url,
  argv1 = typeof process !== "undefined" && Array.isArray(process.argv) ? process.argv[1] : undefined,
  cwd = typeof process !== "undefined" && typeof process.cwd === "function" ? process.cwd() : "",
) {
  if (!argv1 || typeof argv1 !== "string") return false;
  let selfPath;
  try {
    const parsed = new URL(moduleUrl);
    if (parsed.protocol !== "file:") return false;
    selfPath = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:\//.test(selfPath)) selfPath = selfPath.slice(1);
  } catch {
    return false;
  }
  const normalizedSelf = normalizePosixPath(selfPath);
  const rawArg = argv1.replace(/\\/g, "/");
  const isAbsArg = rawArg.startsWith("/") || /^[A-Za-z]:\//.test(rawArg);
  const resolvedArg = isAbsArg
    ? normalizePosixPath(rawArg)
    : cwd
      ? normalizePosixPath(`${cwd.replace(/\\/g, "/")}/${rawArg}`)
      : normalizePosixPath(rawArg);
  return normalizedSelf === resolvedArg || (!isAbsArg && !cwd && normalizedSelf.endsWith(`/${resolvedArg}`));
}

export async function runVerifyR2Archives(options = {}) {
  const accountId = options.accountId;
  const apiToken = options.apiToken;
  const dryRun = Boolean(options.dryRun);
  const hasDbOverride = Boolean(options.dbId);
  const hasBucketOverride = Boolean(options.bucket);
  if (!dryRun && hasDbOverride !== hasBucketOverride) {
    throw new Error(
      "Refusing to publish verification snapshot with only one of D1_DATABASE_ID / R2_BUCKET overridden; set both for a non-production environment, omit both for production, or pass --dry-run.",
    );
  }
  const dbId = options.dbId || "eb916c67-6e45-4798-a6d9-c0e47f99cb8d";
  const bucket = options.bucket || "capve-clicks-archive";
  const concurrency = parsePositiveInt(options.concurrency, 12, "R2_VERIFY_CONCURRENCY");
  const maxRetries = parsePositiveInt(options.maxRetries, 6, "R2_VERIFY_RETRIES");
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
        let errText = "";
        try {
          errText = await res.text();
        } catch {
          errText = "<unreadable body>";
        }
        throw new Error(`D1 query failed (${res.status}): ${errText}`);
      }
      let json;
      try {
        json = await res.json();
      } catch (err) {
        // Retry mid-body transport drops after HTTP 200 headers arrive.
        if (attempt < maxRetries) {
          await sleepImpl(retryDelayMs(null, attempt, nowFn()));
          continue;
        }
        throw err;
      }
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
    if (keys.length === 0) return [];
    let cursor = 0;
    const missing = [];
    const workerCount = Math.min(concurrency, keys.length);
    const workers = Array.from({ length: workerCount }, async () => {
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
      `CREATE TABLE IF NOT EXISTS _m0051_verified_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        active_run_id TEXT NOT NULL,
        published_at INTEGER NOT NULL DEFAULT 0
      )`,
    );
    const metaCols = await queryD1("PRAGMA table_info(_m0051_verified_meta)");
    if (!metaCols.some((c) => c.name === "published_at")) {
      await queryD1(
        "ALTER TABLE _m0051_verified_meta ADD COLUMN published_at INTEGER NOT NULL DEFAULT 0",
      );
    }
    await queryD1(
      `CREATE TABLE IF NOT EXISTS _m0051_verified_archives (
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
    const cols = await queryD1("PRAGMA table_info(_m0051_verified_archives)");
    if (!cols.some((c) => c.name === "staged_at")) {
      await queryD1(
        "ALTER TABLE _m0051_verified_archives ADD COLUMN staged_at INTEGER NOT NULL DEFAULT 0",
      );
    }
    // Stage all rows for this run_id BEFORE switching active_run_id. `ON CONFLICT DO NOTHING`
    // makes network-retry replays of an already-committed chunk safe, and the post-stage readback
    // below guarantees any conflicting or missing staged data fails closed before publication.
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
        `INSERT INTO _m0051_verified_archives (run_id, program_id, day, rollup_key, raw_keys_json, archived_at, staged_at)
         VALUES ${placeholders}
         ON CONFLICT(run_id, program_id, day) DO NOTHING`,
        params,
      );
    }
    const stagedRows = await queryD1(
      `SELECT program_id, day, rollup_key, raw_keys_json, archived_at
       FROM _m0051_verified_archives
       WHERE run_id = ?
       ORDER BY day, program_id`,
      [runId],
    );
    if (manifestSignature(stagedRows) !== manifestSignature(manifests)) {
      throw new Error(`Staged manifest mismatch for run_id '${runId}'; refusing to publish verification snapshot`);
    }
    // Atomically publish this run_id ONLY IF:
    //  1. All staged rows for `runId` are still intact (not collected by a concurrent cleanup), AND
    //  2. No newer snapshot (`published_at > publishedAt`) has already superseded this run (so a
    //     network retry of an older publication never clobbers a newer active snapshot).
    const publishedAt = nowFn();
    await queryD1(
      `INSERT INTO _m0051_verified_meta (id, active_run_id, published_at)
       SELECT 1, ?, ?
       WHERE (SELECT COUNT(*) FROM _m0051_verified_archives WHERE run_id = ?) = ?
       ON CONFLICT(id) DO UPDATE SET
         active_run_id = excluded.active_run_id,
         published_at = excluded.published_at
       WHERE _m0051_verified_meta.published_at < excluded.published_at
          OR _m0051_verified_meta.active_run_id = excluded.active_run_id`,
      [runId, publishedAt, runId, manifests.length],
    );
    const activeRows = await queryD1(
      "SELECT active_run_id FROM _m0051_verified_meta WHERE id = 1",
    );
    if (activeRows[0]?.active_run_id !== runId) {
      throw new Error(
        `Failed to publish verification snapshot '${runId}': staged rows were collected or superseded by a newer run ('${activeRows[0]?.active_run_id ?? "none"}')`,
      );
    }
    // Best-effort cleanup of abandoned runs older than 1 hour so a concurrent deploy staging its
    // own run_id never loses in-progress rows before publishing.
    const staleBefore = publishedAt - 60 * 60 * 1000;
    await queryD1(
      `DELETE FROM _m0051_verified_archives
       WHERE run_id != (SELECT active_run_id FROM _m0051_verified_meta WHERE id = 1)
         AND staged_at < ?`,
      [staleBefore],
    ).catch(() => {});
    return runId;
  }

  const clicksTable = await queryD1(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clicks'",
  );
  if (clicksTable.length === 0) {
    log("Legacy `clicks` table already dropped; skipping pre-0051 R2 archive verification.");
    return { skipped: true, verifiedKeys: 0, verifiedDays: 0, runId: null };
  }

  // Enforce the two-step expand/contract upgrade order: never allow an install to jump straight
  // from a pre-0050 schema into 0051 before the Phase 2a (`0050_create_converted_clicks.sql` +
  // WAE/R2-only Worker) release has been deployed.
  const convertedClicksTable = await queryD1(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'converted_clicks'",
  );
  if (convertedClicksTable.length === 0) {
    throw new Error(
      "ABORTING MIGRATION: legacy 'clicks' exists but 'converted_clicks' (migration 0050) has not been applied yet. Deploy the Phase 2a release (0050) first so the WAE/R2-only Worker is serving traffic before applying 0051.",
    );
  }

  // Scope verification strictly to manifests that remaining non-`local_only` legacy clicks in
  // `clicks` actually depend on. Excluding WAE-only days prevents live archive cron ticks from
  // invalidating the pre-0051 snapshot or blocking deploys.
  const dependentManifestsSql = `SELECT a.program_id, a.day, a.rollup_key, a.raw_keys_json, a.archived_at
    FROM click_archive_days a
    JOIN (
      SELECT DISTINCT
        lp.program_id,
        strftime('%Y-%m-%d', c.created_at / 1000, 'unixepoch') AS day
      FROM clicks c
      JOIN legacy_click_parts lp ON lp.click_id = c.id
      WHERE substr(c.id, 1, 6) != 'clk_w_'
        AND substr(c.id, 1, 9) != 'clk_test_'
        AND lp.program_id = COALESCE(c.program_id, (SELECT af.program_id FROM affiliates af WHERE af.id = c.affiliate_id))
        AND NOT EXISTS (
          SELECT 1
          FROM converted_clicks cc
          WHERE cc.id = c.id
            AND cc.local_only = 1
        )
    ) dep
      ON dep.program_id = a.program_id
     AND dep.day = a.day
    ORDER BY a.day, a.program_id`;

  for (let attempt = 1; attempt <= 3; attempt++) {
    const manifests = await queryD1(dependentManifestsSql);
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
      if (!dryRun) {
        // Invalidate any stale prior verification marker so a subsequent unchained migration run
        // cannot reuse an outdated snapshot after R2 objects went missing.
        await queryD1("DELETE FROM _m0051_verified_meta WHERE id = 1").catch(() => {});
      }
      const sample = missing.slice(0, 20).map((k) => `  - ${k}`).join("\n");
      throw new Error(
        `ABORTING MIGRATION: ${missing.length} active R2 archive object(s) missing in bucket '${bucket}':\n${sample}`,
      );
    }

    const afterManifests = await queryD1(dependentManifestsSql);
    if (manifestSignature(afterManifests) === sigBefore) {
      let runId = null;
      if (!dryRun) {
        runId = await recordVerifiedManifests(manifests);
      }
      log(
        `Verified ${keyList.length} legacy-dependent R2 archive object(s) across ${manifests.length} campaign-day(s) in '${bucket}' with zero manifest drift${dryRun ? " (dry-run)" : ""}.`,
      );
      return { skipped: false, verifiedKeys: keyList.length, verifiedDays: manifests.length, runId };
    }
    warn(`Legacy-dependent click_archive_days changed during R2 verification (attempt ${attempt}/3); retrying...`);
  }

  throw new Error("ABORTING MIGRATION: legacy-dependent click_archive_days kept changing during R2 verification.");
}

if (typeof process !== "undefined" && process.argv?.[1]) {
  (async () => {
    let argv1 = process.argv[1];
    let moduleUrl = import.meta.url;
    try {
      const [{ realpathSync }, { fileURLToPath, pathToFileURL }] = await Promise.all([
        import("node:fs"),
        import("node:url"),
      ]);
      argv1 = realpathSync(argv1);
      moduleUrl = pathToFileURL(realpathSync(fileURLToPath(moduleUrl))).href;
    } catch {
      // Fall back to raw path normalization when realpath cannot resolve (e.g. non-Node runtime).
    }
    if (!isCliEntrypoint(moduleUrl, argv1)) return;
    await runVerifyR2Archives({
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      apiToken: process.env.CLOUDFLARE_API_TOKEN,
      dbId: process.env.D1_DATABASE_ID,
      bucket: process.env.R2_BUCKET,
      concurrency: process.env.R2_VERIFY_CONCURRENCY,
      maxRetries: process.env.R2_VERIFY_RETRIES,
      dryRun: process.argv.includes("--dry-run"),
    });
  })().catch((err) => {
    console.error("Pre-0051 R2 archive verification failed:", err.message || err);
    process.exit(1);
  });
}
