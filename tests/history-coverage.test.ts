import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import worker from "../worker/index";
import { getPlatformOverview } from "../worker/db/admin";
import { createCampaignCreative, creativeClickHint, listCampaignCreatives } from "../worker/db/creatives";
import { deleteEntity } from "../worker/db/entities";
import { ensureWaeCutoverAt } from "../worker/lib/click-archive";
import type { Env } from "../worker/types";
import { initClickStorage, seedOwnerAndCampaign } from "./click-storage-fixtures";

beforeAll(initClickStorage);

function storage(): Env {
  return { ...env, APP_URL: "https://capve.app", AUTH_SECRET: "test-secret-for-signed-click-ids-at-least-32-chars",
    CLICK_STORAGE_MODE: "wae", CF_ACCOUNT_ID: "a", CF_ANALYTICS_API_TOKEN: "t", CLICKS_AE: { writeDataPoint() {} } };
}

describe("historical click coverage", () => {
  it("distinguishes a missing archive after cutover from an untouched D1 installation", async () => {
    const dbOnly = { ...storage(), CLICKS_ARCHIVE: undefined };
    expect((await getPlatformOverview(env.DB, dbOnly)).clicks).toBe(0);
    await ensureWaeCutoverAt(env.DB);
    expect((await getPlatformOverview(env.DB, dbOnly)).clicks).toBeNull();
  });

  it("distinguishes empty sampled results or missing credentials from known creative history", async () => {
    const { programId } = await seedOwnerAndCampaign("known");
    const create = (name: string) => createCampaignCreative(env.DB, { programId, name, destinationUrl: "https://example.com", now: 1 });
    const known = await create("Known");
    const unknown = await create("Unknown");
    await env.DB.prepare("INSERT INTO archived_click_refs VALUES (?, 'creative', ?)").bind(programId, known.id).run();
    expect(await creativeClickHint(env.DB, programId, unknown.id, storage())).toEqual({ has_clicks: false });
    await ensureWaeCutoverAt(env.DB);
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    try {
      for (const config of [storage(), { ...storage(), CF_ANALYTICS_API_TOKEN: "" }, { ...storage(), CLICKS_ARCHIVE: undefined }]) {
        const catalog = await listCampaignCreatives(env.DB, programId, config);
        expect(catalog.unavailable).toEqual(new Set([unknown.id]));
        expect(await creativeClickHint(env.DB, programId, unknown.id, config)).toEqual({ has_clicks: true, history_unavailable: true });
        expect(await creativeClickHint(env.DB, programId, known.id, config)).toEqual({ has_clicks: true });
      }
    } finally { sql.mockRestore(); }
  });

  it("returns the direct campaign conflict without relying on live history", async () => {
    const s = await seedOwnerAndCampaign("selected");
    await ensureWaeCutoverAt(env.DB);
    await env.DB.prepare("DELETE FROM paths WHERE id = ?").bind(s.pathId).run();
    await env.DB.prepare("UPDATE programs SET offer_id = ? WHERE id = ?").bind(s.offerId, s.programId).run();
    expect(await deleteEntity(env.DB, "offer", s.offerId, s.userId, { ...storage(), CF_ANALYTICS_API_TOKEN: "" }))
      .toMatchObject({ status: 409, error: expect.stringContaining("selected by 1 campaign") });
  });

  it("preserves signed link targets when WAE samples out the click and the path is removed", async () => {
    const s = await seedOwnerAndCampaign("sampled");
    const config = storage();
    const sql = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ data: [] }));
    try {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request("https://capve.app/c/" + s.campaignKey), config, ctx);
      await waitOnExecutionContext(ctx);
      expect(new URL(res.headers.get("location")!).searchParams.get("click_id")).toMatch(/^clk_w_/);
      await env.DB.prepare("DELETE FROM paths WHERE id = ?").bind(s.pathId).run();
      expect(await deleteEntity(env.DB, "offer", s.offerId, s.userId, config)).toMatchObject({ status: 409 });
      expect(await deleteEntity(env.DB, "lander", s.landerId, s.userId, config)).toMatchObject({ status: 409 });
      const unused = await seedOwnerAndCampaign("unused");
      await env.DB.prepare("DELETE FROM paths WHERE id = ?").bind(unused.pathId).run();
      expect(await deleteEntity(env.DB, "offer", unused.offerId, unused.userId, config)).toEqual({ ok: true });
    } finally { sql.mockRestore(); }
  });
});
