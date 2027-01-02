import { env, SELF } from "cloudflare:test";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BROWSER_HEADERS, registerTestUser, settle } from "./helpers";
import { runPausedTrafficAlerts } from "../worker/cron/paused-alerts";
import {
  listPausedHitSummaries,
  PAUSED_HIT_SUMMARY_CHUNK,
  utcDay,
} from "../worker/db/paused-hits";
import { initSql } from "./schema";
import type { Env } from "../worker/types";

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

describe("paused traffic hits", () => {
  let authHeaders: Record<string, string>;

  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  });

  beforeEach(async () => {
    ({ authHeaders } = await registerTestUser());
  });

  it("redirects and records a click on a paused campaign, then alerts once per day", async () => {
    const created = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Paused Spend",
        destination_url: "https://offer.example/landing",
      }),
    });
    expect(created.status).toBe(201);
    const { program } = await json<{ program: { id: string; campaign_key: string } }>(created);

    const paused = await SELF.fetch(`http://localhost/api/programs/${program.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ status: "paused" }),
    });
    expect(paused.status).toBe(200);

    const hit = await SELF.fetch(`http://localhost/c/${program.campaign_key}`, {
      redirect: "manual",
      headers: BROWSER_HEADERS,
    });
    expect(hit.status).toBe(302);
    expect(hit.headers.get("Location")).toContain("offer.example/landing");
    await settle(100);

    const summary = await json<{ paused_hits: { hits_7d: number; hits_today: number } }>(
      await SELF.fetch(`http://localhost/api/programs/${program.id}/paused-hits`, { headers: authHeaders }),
    );
    expect(summary.paused_hits.hits_today).toBeGreaterThanOrEqual(1);
    expect(summary.paused_hits.hits_7d).toBeGreaterThanOrEqual(1);

    const clicks = await json<{ clicks: unknown[] }>(
      await SELF.fetch(`http://localhost/api/programs/${program.id}/clicks`, { headers: authHeaders }),
    );
    expect(clicks.clicks.length).toBeGreaterThanOrEqual(1);

    const alertEnv = { ...env, APP_URL: "http://localhost:5173" } as Env;
    const first = await runPausedTrafficAlerts(alertEnv);
    expect(first.alerted).toBe(1);
    const second = await runPausedTrafficAlerts(alertEnv);
    expect(second.alerted).toBe(0);

    const notices = await json<{ items: Array<{ type: string; body: string; href: string }> }>(
      await SELF.fetch("http://localhost/api/notifications", { headers: authHeaders }),
    );
    const notice = notices.items.find((item) => item.type === "paused_traffic");
    expect(notice).toBeTruthy();
    expect(notice?.body).toMatch(/Traffic is still tracked/i);
  });

  it("chunks paused-hit summaries so D1 stay under the 100-parameter bind cap", async () => {
    const { email } = await registerTestUser();
    const user = await env.DB.prepare("SELECT id FROM users WHERE email = ?")
      .bind(email.toLowerCase())
      .first<{ id: string }>();
    expect(user?.id).toBeTruthy();

    const now = Date.now();
    const day = utcDay(now);
    // One chunk of 80 + leftovers past the D1 bind cap (~100).
    const count = PAUSED_HIT_SUMMARY_CHUNK + 40;
    const ids: string[] = [];
    const statements = [];
    for (let i = 0; i < count; i++) {
      const programId = `prg_paused_chunk_${i}`;
      ids.push(programId);
      statements.push(
        env.DB.prepare(
          `INSERT INTO programs (id, user_id, name, slug, api_key, destination_url, convert_secret, campaign_key, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'paused', ?)`,
        ).bind(
          programId,
          user!.id,
          `Paused chunk ${i}`,
          `paused-chunk-${i}`,
          `key_${i}`,
          "https://offer.example/landing",
          `secret_${i}`,
          `chunk_key_${i}`,
          now,
        ),
      );
      statements.push(
        env.DB.prepare(`INSERT INTO paused_hits (program_id, day, hits) VALUES (?, ?, ?)`).bind(
          programId,
          day,
          i + 1,
        ),
      );
    }
    for (let i = 0; i < statements.length; i += 40) {
      await env.DB.batch(statements.slice(i, i + 40));
    }

    const summaries = await listPausedHitSummaries(env.DB, ids, now);
    expect(summaries.size).toBe(count);
    expect(summaries.get(ids[0])?.hits_today).toBe(1);
    expect(summaries.get(ids[count - 1])?.hits_today).toBe(count);
    expect(summaries.get(ids[0])?.hits_7d).toBe(1);
  });
});
