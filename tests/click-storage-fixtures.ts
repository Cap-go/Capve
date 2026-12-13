import { env } from "cloudflare:test";
import migration0048Sql from "../migrations/0048_click_archive_watermarks.sql?raw";
import { initSql } from "./schema";

async function execSql(sql: string) {
  // Split SQL statements while keeping `CREATE TRIGGER ... BEGIN ... END;` blocks intact.
  const stripped = sql
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  const stmts: string[] = [];
  let buf = "";
  let inTrigger = false;
  for (const part of stripped.split(";")) {
    const chunk = part.trim();
    if (!chunk) continue;
    if (inTrigger) {
      buf += `;\n${chunk}`;
      if (/\bEND\s*$/i.test(chunk)) {
        stmts.push(buf);
        buf = "";
        inTrigger = false;
      }
    } else if (/^CREATE\s+TRIGGER\b/i.test(chunk) && /\bBEGIN\b/i.test(chunk) && !/\bEND\s*$/i.test(chunk)) {
      buf = chunk;
      inTrigger = true;
    } else {
      stmts.push(chunk);
    }
  }
  if (buf.trim()) stmts.push(buf.trim());
  for (const stmt of stmts) {
    await env.DB.prepare(stmt).run();
  }
}

export async function seedOwnerAndCampaign(suffix: string) {
  const userId = `usr_${suffix.padEnd(16, "a").slice(0, 16)}`;
  const programId = `prg_${suffix.padEnd(16, "b").slice(0, 16)}`;
  const affId = `aff_${suffix.padEnd(16, "c").slice(0, 16)}`;
  const offerId = `off_${suffix.padEnd(16, "d").slice(0, 16)}`;
  const landerId = `lnd_${suffix.padEnd(16, "e").slice(0, 16)}`;
  const sourceId = `src_${suffix.padEnd(16, "f").slice(0, 16)}`;
  const rotId = `rot_${suffix.padEnd(16, "0").slice(0, 16)}`;
  const pathId = `pth_${suffix.padEnd(16, "1").slice(0, 16)}`;
  const now = Date.now();

  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email, name, password_hash, email_verified, created_at)
       VALUES (?, ?, ?, 'hash', 1, ?)`,
    ).bind(userId, `${suffix}@example.com`, `User ${suffix}`, now),
    env.DB.prepare(
      `INSERT INTO traffic_sources (id, user_id, name, cost_type, default_cost_cents, currency, created_at)
       VALUES (?, ?, 'Test Source', 'cpc', 5, 'USD', ?)`,
    ).bind(sourceId, userId, now),
    env.DB.prepare(
      `INSERT INTO offers (id, user_id, name, url, payout_cents, created_at)
       VALUES (?, ?, 'Test Offer', 'https://offer.example.com/go?cid={click_id}&s1={sub1}', 1500, ?)`,
    ).bind(offerId, userId, now),
    env.DB.prepare(
      `INSERT INTO landers (id, user_id, name, url, created_at)
       VALUES (?, ?, 'Test Lander', 'https://lander.example.com/lp?next={lp_click_url}&cid={click_id}', ?)`,
    ).bind(landerId, userId, now),
    env.DB.prepare(
      `INSERT INTO programs (id, user_id, name, slug, api_key, convert_secret, destination_url, campaign_key, traffic_source_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'https://merchant.example.com/landing', ?, ?, 'active', ?)`,
    ).bind(
      programId,
      userId,
      `Campaign ${suffix}`,
      `camp-${suffix}`,
      `pk_${suffix}`,
      `sk_${suffix}`,
      `key_${suffix}`,
      sourceId,
      now,
    ),
    env.DB.prepare(
      `INSERT INTO affiliates (id, program_id, name, code, created_at)
       VALUES (?, ?, 'Default Traffic', ?, ?)`,
    ).bind(affId, programId, `c_key_${suffix}`, now),
    env.DB.prepare(
      `INSERT INTO rotations (id, program_id, mode, created_at) VALUES (?, ?, 'normal', ?)`,
    ).bind(rotId, programId, now),
    env.DB.prepare(
      `INSERT INTO paths (id, rotation_id, name, flow_type, weight, sort_order, lander_id, offer_id, enabled, created_at)
       VALUES (?, ?, 'Main Path', 'lander_offer', 100, 0, ?, ?, 1, ?)`,
    ).bind(pathId, rotId, landerId, offerId, now),
  ]);

  return { userId, programId, affId, offerId, landerId, sourceId, pathId, campaignKey: `key_${suffix}` };
}

export async function initClickStorage() {
  await execSql(initSql);
  // Apply migration 0048 directly so the billing trigger and archive schema match production.
  await execSql(migration0048Sql);
}
