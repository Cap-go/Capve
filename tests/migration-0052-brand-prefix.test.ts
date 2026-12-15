import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import brandMigration from "../migrations/0052_campaign_brands.sql?raw";
import { initSql } from "./schema";

/** Run only the name-prefix UPDATE from 0052 (step 2), after columns already exist in initSql. */
function namePrefixBackfillSql(): string {
  const marker = "-- 2) Campaign name prefix";
  const start = brandMigration.indexOf(marker);
  expect(start).toBeGreaterThan(-1);
  return brandMigration.slice(start);
}

describe("migration 0052 name-prefix backfill", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  });

  it("matches Betsson_CO and exact name, not Bet inside Betsson", async () => {
    const userId = `usr_mig52_${crypto.randomUUID().slice(0, 8)}`;
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO users (id, email, created_at, email_verified) VALUES (?, ?, ?, 1)",
    )
      .bind(userId, `${userId}@example.com`, now)
      .run();

    await env.DB.batch([
      env.DB.prepare("INSERT INTO brands (id, user_id, name, created_at) VALUES (?, ?, ?, ?)").bind(
        "brd_bet",
        userId,
        "Bet",
        now,
      ),
      env.DB.prepare("INSERT INTO brands (id, user_id, name, created_at) VALUES (?, ?, ?, ?)").bind(
        "brd_betsson",
        userId,
        "Betsson",
        now,
      ),
      env.DB.prepare("INSERT INTO brands (id, user_id, name, created_at) VALUES (?, ?, ?, ?)").bind(
        "brd_ink",
        userId,
        "Ink",
        now,
      ),
      env.DB.prepare("INSERT INTO brands (id, user_id, name, created_at) VALUES (?, ?, ?, ?)").bind(
        "brd_inkabet",
        userId,
        "Inkabet",
        now,
      ),
    ]);

    const programs = [
      { id: "prg_betsson_co", name: "Betsson_CO" },
      { id: "prg_betsson_exact", name: "Betsson" },
      { id: "prg_betsson_full", name: "Betsson Casino DE" },
      { id: "prg_inkabet", name: "Inkabet Push" },
      { id: "prg_other", name: "Random Push" },
    ];
    for (const program of programs) {
      await env.DB.prepare(
        `INSERT INTO programs (
           id, user_id, name, slug, api_key, campaign_key, destination_url,
           offer_id, offer_locked, brand_id, brand_locked, status, created_at
         ) VALUES (?, ?, ?, ?, 'k', ?, NULL, NULL, 0, NULL, 0, 'active', ?)`,
      )
        .bind(
          program.id,
          userId,
          program.name,
          program.id,
          `key_${program.id}`,
          now,
        )
        .run();
    }

    for (const statement of namePrefixBackfillSql()
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }

    const rows = await env.DB.prepare(
      "SELECT id, brand_id FROM programs WHERE user_id = ? ORDER BY id",
    )
      .bind(userId)
      .all<{ id: string; brand_id: string | null }>();

    const byId = new Map((rows.results ?? []).map((row) => [row.id, row.brand_id]));
    // Underscore separator — must not treat '_' as LIKE wildcard (Bet would match Betsson).
    expect(byId.get("prg_betsson_co")).toBe("brd_betsson");
    expect(byId.get("prg_betsson_exact")).toBe("brd_betsson");
    expect(byId.get("prg_betsson_full")).toBe("brd_betsson");
    expect(byId.get("prg_inkabet")).toBe("brd_inkabet");
    expect(byId.get("prg_other")).toBeNull();
  });
});
