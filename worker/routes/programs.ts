import { Hono } from "hono";
import {
  createAffiliateWithUniqueCode,
  createProgram,
  getProgram,
  getProgramStats,
  listAffiliates,
  listClickLog,
  listConversionLog,
  listProgramSourceLinks,
  listPrograms,
  recordSampleClick,
  updateProgram,
  type LogPage,
} from "../db/queries";
import { getOrCreateCampaignAffiliate } from "../db/routing";
import { createConversion } from "../lib/conversion";
import type { Env } from "../types";
import { entityBelongsTo, withUniqueCampaignKey } from "../db/entities";
import { apiKey, convertSecret, id, slugify } from "../lib/utils";
import {
  buildCampaignUrl,
  buildPostbackUrl,
  buildTrackingUrl,
  parseHttpUrl,
} from "../lib/urls";
import { canWrite, requireUser, requireWrite } from "../lib/access";
import { ensurePostbackKey } from "../db/postback-key";
import { campaignTrackingBaseUrl, getCampaignTrackingDomain } from "../db/tracking-domains";
import { getBrand } from "../db/brands";
import { inferNetworkId } from "../lib/network-infer";
import { findNetworkTemplate } from "../lib/source-templates";
import { COST_PROVIDERS } from "../cron/cost-providers";

const programs = new Hono<{ Bindings: Env }>();

/** Paging + optional created_at window (Unix ms) for the click and conversion logs. */
function logPage(query: Record<string, string>): LogPage {
  const int = (value: string | undefined) => {
    const n = Number(value);
    return value !== undefined && value !== "" && Number.isFinite(n) ? Math.trunc(n) : undefined;
  };
  return {
    limit: Math.min(Math.max(int(query.limit) ?? 50, 1), 200),
    offset: Math.max(int(query.offset) ?? 0, 0),
    from: int(query.from),
    to: int(query.to),
  };
}

programs.get("/", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  // Deleted campaigns are archived (kept for reports) and hidden from the list.
  const [listed, links] = await Promise.all([
    listPrograms(c.env.DB, session.account_id),
    listProgramSourceLinks(c.env.DB, session.account_id),
  ]);
  const items = listed
    .filter((program) => program.status !== "archived")
    .map((program) => {
      const link = links.get(program.id);
      const apiProvider = link?.api_provider ?? null;
      return {
        ...program,
        linked_external_campaign_ids: link?.external_ids ?? [],
        source_api_provider: apiProvider,
        source_api_provider_name: apiProvider ? (COST_PROVIDERS[apiProvider]?.name ?? apiProvider) : null,
      };
    });
  return c.json({ programs: items });
});

programs.get("/paused-hits", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const items = (await listPrograms(c.env.DB, session.account_id)).filter(
    (program) => program.status === "paused",
  );
  const { listPausedHitSummaries } = await import("../db/paused-hits");
  const summaries = await listPausedHitSummaries(
    c.env.DB,
    items.map((program) => program.id),
  );
  return c.json({
    paused_hits: [...summaries.values()].filter((row) => row.hits_7d > 0),
  });
});

programs.get("/unlinked-spend", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const { listAccountUnlinkedSpendSuggestions } = await import("../db/mapping-suggestions");
  const suggestions = await listAccountUnlinkedSpendSuggestions(c.env.DB, session.account_id);
  return c.json({ suggestions });
});

programs.post("/", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;

  const body = await c.req.json<{
    name?: string;
    destination_url?: string;
    traffic_source_id?: string;
    group_id?: string;
    offer_id?: string | null;
    offer_locked?: boolean | number;
    brand_id?: string | null;
    brand_locked?: boolean | number;
  }>();
  const name = body.name?.trim();
  const destinationRaw = body.destination_url?.trim();
  if (!name) return c.json({ error: "Campaign name required" }, 400);

  // Optional: a campaign can route only through paths (offers/landers).
  const destination = destinationRaw ? parseHttpUrl(destinationRaw) : null;
  if (destinationRaw && !destination) {
    return c.json({ error: "Destination URL must be http/https" }, 400);
  }

  const trafficSourceId = body.traffic_source_id?.trim() || null;
  if (
    trafficSourceId &&
    !(await entityBelongsTo(c.env.DB, "traffic_source", trafficSourceId, session.account_id))
  ) {
    return c.json({ error: "Invalid traffic_source_id" }, 400);
  }
  const groupId = body.group_id?.trim() || null;
  if (groupId && !(await entityBelongsTo(c.env.DB, "group", groupId, session.account_id))) {
    return c.json({ error: "Invalid group_id" }, 400);
  }
  const offerLocked = body.offer_locked === true || body.offer_locked === 1 ? 1 : 0;
  const offerId = typeof body.offer_id === "string" && body.offer_id.trim() ? body.offer_id.trim() : null;
  if (offerLocked && offerId && !(await entityBelongsTo(c.env.DB, "offer", offerId, session.account_id))) {
    return c.json({ error: "Invalid offer_id" }, 400);
  }
  // Same as PATCH: brand_id alone is an explicit choice (locked). brand_locked false
  // unlocks and lets auto-link fill brand_id after create.
  let brandLocked = 0;
  let brandId: string | null = null;
  if (body.brand_locked !== undefined || body.brand_id !== undefined) {
    brandLocked =
      body.brand_locked === undefined
        ? 1
        : body.brand_locked === true || body.brand_locked === 1
          ? 1
          : 0;
    brandId =
      typeof body.brand_id === "string" && body.brand_id.trim() ? body.brand_id.trim() : null;
    if (brandLocked && brandId && !(await getBrand(c.env.DB, session.account_id, brandId))) {
      return c.json({ error: "Invalid brand_id" }, 400);
    }
    if (!brandLocked) brandId = null;
  }

  const secret = convertSecret();
  const base = {
    id: id("prg"),
    user_id: session.account_id,
    name,
    slug: slugify(name),
    api_key: apiKey(),
    destination_url: destination?.toString() ?? null,
    offer_id: offerLocked ? offerId : null,
    offer_locked: offerLocked,
    brand_id: brandId,
    brand_locked: brandLocked,
    convert_secret: secret,
    group_id: groupId,
    traffic_source_id: trafficSourceId,
    tags: null,
    status: "active",
    lenient_postbacks: 1,
    created_at: Date.now(),
  };
  const created = await withUniqueCampaignKey(name, async (campaign_key) => {
    const candidate = { ...base, campaign_key };
    await createProgram(c.env.DB, candidate);
    return candidate;
  });
  const program = await getProgram(c.env.DB, created.id, session.account_id);
  return c.json({ program, convert_secret: secret }, 201);
});

programs.patch("/:id", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;

  const body = await c.req.json<{
    name?: string;
    destination_url?: string | null;
    traffic_source_id?: string | null;
    group_id?: string | null;
    status?: string;
    lenient_postbacks?: number;
    offer_id?: string | null;
    offer_locked?: boolean | number;
    brand_id?: string | null;
    brand_locked?: boolean | number;
  }>();
  const updates: {
    name?: string;
    destination_url?: string | null;
    traffic_source_id?: string | null;
    group_id?: string | null;
    status?: string;
    lenient_postbacks?: number;
    offer_id?: string | null;
    offer_locked?: number;
    brand_id?: string | null;
    brand_locked?: number;
  } = {};

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (!name) return c.json({ error: "Campaign name cannot be empty" }, 400);
    updates.name = name;
  }

  if (body.destination_url !== undefined) {
    const raw = body.destination_url?.trim();
    const destination = raw ? parseHttpUrl(raw) : null;
    if (raw && !destination) {
      return c.json({ error: "Destination URL must be http/https" }, 400);
    }
    updates.destination_url = destination?.toString() ?? null;
  }

  if (body.traffic_source_id !== undefined) {
    const sourceId = body.traffic_source_id?.trim() || null;
    if (
      sourceId &&
      !(await entityBelongsTo(c.env.DB, "traffic_source", sourceId, session.account_id))
    ) {
      return c.json({ error: "Invalid traffic_source_id" }, 400);
    }
    updates.traffic_source_id = sourceId;
  }

  if (body.group_id !== undefined) {
    const groupId = body.group_id?.trim() || null;
    if (groupId && !(await entityBelongsTo(c.env.DB, "group", groupId, session.account_id))) {
      return c.json({ error: "Invalid group_id" }, 400);
    }
    updates.group_id = groupId;
  }

  if (body.status !== undefined) {
    if (body.status !== "active" && body.status !== "paused") {
      return c.json({ error: "status must be active or paused" }, 400);
    }
    updates.status = body.status;
  }

  if (body.lenient_postbacks !== undefined) {
    if (body.lenient_postbacks !== 0 && body.lenient_postbacks !== 1) {
      return c.json({ error: "lenient_postbacks must be 0 or 1" }, 400);
    }
    updates.lenient_postbacks = body.lenient_postbacks;
  }

  if (body.offer_locked !== undefined || body.offer_id !== undefined) {
    // An offer id without a lock flag is an explicit choice. Only an explicit
    // false unlocks and lets the destination URL match again.
    const locked =
      body.offer_locked === undefined
        ? 1
        : body.offer_locked === true || body.offer_locked === 1
          ? 1
          : 0;
    updates.offer_locked = locked;
    const offerId = typeof body.offer_id === "string" && body.offer_id.trim() ? body.offer_id.trim() : null;
    if (locked && offerId && !(await entityBelongsTo(c.env.DB, "offer", offerId, session.account_id))) {
      return c.json({ error: "Invalid offer_id" }, 400);
    }
    updates.offer_id = locked ? offerId : null;
  }

  if (body.brand_locked !== undefined || body.brand_id !== undefined) {
    // brand_id without brand_locked is an explicit choice (locked). brand_locked
    // false unlocks and lets auto-link fill brand_id again.
    const locked =
      body.brand_locked === undefined
        ? 1
        : body.brand_locked === true || body.brand_locked === 1
          ? 1
          : 0;
    updates.brand_locked = locked;
    const brandId =
      typeof body.brand_id === "string" && body.brand_id.trim() ? body.brand_id.trim() : null;
    if (locked && brandId && !(await getBrand(c.env.DB, session.account_id, brandId))) {
      return c.json({ error: "Invalid brand_id" }, 400);
    }
    updates.brand_id = locked ? brandId : null;
  }

  const program = await updateProgram(c.env.DB, c.req.param("id"), session.account_id, updates);
  if (!program) return c.json({ error: "Not found" }, 404);
  return c.json({ program });
});

/**
 * Deletes a campaign by archiving it: links stop redirecting and it leaves the campaign
 * list, while its clicks and conversions stay in reports.
 */
programs.delete("/:id", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;

  const existing = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!existing || existing.status === "archived") return c.json({ error: "Not found" }, 404);
  await updateProgram(c.env.DB, existing.id, session.account_id, { status: "archived" });
  return c.json({ ok: true });
});

programs.get("/:id", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  return c.json({ program });
});

programs.get("/:id/paused-hits", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const { getPausedHitSummary } = await import("../db/paused-hits");
  const summary = await getPausedHitSummary(c.env.DB, program.id);
  return c.json({ paused_hits: summary });
});

programs.get("/:id/stats", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);

  const stats = await getProgramStats(c.env.DB, program, c.env);
  return c.json(stats);
});

programs.get("/:id/affiliates", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);

  const affiliates = await listAffiliates(c.env.DB, program.id);
  return c.json({ affiliates });
});

programs.post("/:id/affiliates", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const body = await c.req.json<{ name?: string }>();
  const name = body.name?.trim();
  if (!name) return c.json({ error: "Affiliate name required" }, 400);

  const affiliate = await createAffiliateWithUniqueCode(c.env.DB, {
    program_id: program.id,
    name,
  });

  const base = await campaignTrackingBaseUrl(c.env.DB, c.env.APP_URL, program.id);
  const trackingUrl = buildTrackingUrl(base, affiliate.code);
  return c.json({ affiliate, tracking_url: trackingUrl }, 201);
});

programs.get("/:id/tracking", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);

  // The postback key lets anyone record conversions: only owners/admins see it.
  const postbackKey = await ensurePostbackKey(c.env.DB, session.account_id);
  const showKey = canWrite(session.role);
  // Campaign links use the campaign's custom tracking domain when one is set.
  const domain = await getCampaignTrackingDomain(c.env.DB, program.id);
  const base = domain ? `https://${domain.hostname}` : c.env.APP_URL;
  const hints = await c.env.DB.prepare(
    `SELECT o.url AS offer_url, NULL AS direct_url, n.name AS network_name
     FROM rotations r
     JOIN paths pth ON pth.rotation_id = r.id
     JOIN path_offers po ON po.path_id = pth.id
     JOIN offers o ON o.id = po.offer_id
     LEFT JOIN affiliate_networks n ON n.id = o.network_id
     LEFT JOIN routing_rules rr ON rr.id = pth.rule_id
     WHERE r.program_id = ? AND pth.enabled = 1 AND (pth.rule_id IS NULL OR rr.enabled = 1)
     UNION ALL
     SELECT o.url, NULL, n.name
     FROM rotations r
     JOIN paths pth ON pth.rotation_id = r.id
     JOIN offers o ON o.id = pth.offer_id
     LEFT JOIN affiliate_networks n ON n.id = o.network_id
     LEFT JOIN routing_rules rr ON rr.id = pth.rule_id
     WHERE r.program_id = ? AND pth.enabled = 1 AND (pth.rule_id IS NULL OR rr.enabled = 1)
     UNION ALL
     SELECT NULL, pth.direct_url, NULL
     FROM rotations r
     JOIN paths pth ON pth.rotation_id = r.id
     LEFT JOIN routing_rules rr ON rr.id = pth.rule_id
     WHERE r.program_id = ? AND pth.enabled = 1 AND (pth.rule_id IS NULL OR rr.enabled = 1)
       AND pth.direct_url IS NOT NULL`,
  )
    .bind(program.id, program.id, program.id)
    .all<{ offer_url: string | null; direct_url: string | null; network_name: string | null }>();
  const rows = hints.results ?? [];
  const inferredNetwork = inferNetworkId({
    destination: program.destination_url,
    urls: rows.flatMap((row) => [row.offer_url, row.direct_url]),
    names: [program.name, program.campaign_key, ...rows.map((row) => row.network_name)],
  });
  const network = inferredNetwork ? findNetworkTemplate(inferredNetwork) : undefined;

  return c.json({
    tracking: {
      postback_url: buildPostbackUrl(base, {
        postbackKey: showKey ? postbackKey.key : undefined,
        clickMacro: network?.click_macro,
      }),
      postback_key_required: postbackKey.required,
      campaign_url: program.campaign_key ? buildCampaignUrl(base, program.campaign_key) : null,
      tracking_domain: domain ? { id: domain.id, hostname: domain.hostname } : null,
      offer_url_macro: "{click_id}",
      redirect_params: ["velo_ref", "click_id"],
      inferred_network: inferredNetwork,
    },
  });
});

programs.get("/:id/clicks", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);

  const clicks = await listClickLog(c.env.DB, program.id, logPage(c.req.query()), c.env);
  return c.json({ clicks });
});

programs.get("/:id/conversions", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);

  const conversions = await listConversionLog(c.env.DB, program.id, logPage(c.req.query()));
  return c.json({ conversions });
});

programs.post("/:id/test-funnel", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program || program.status === "archived") return c.json({ error: "Not found" }, 404);

  const affiliate = await getOrCreateCampaignAffiliate(
    c.env.DB,
    program.id,
    program.campaign_key ?? `sample_${program.id}`,
  );

  const now = Date.now();
  const clickId = id("clk");
  await recordSampleClick(c.env.DB, {
    id: clickId,
    program_id: program.id,
    affiliate_id: affiliate.id,
    user_agent: "Capve Funnel Test",
    cost_cents: 0,
    is_unique: true,
    is_bot: false,
    created_at: now,
  });
  // Samples remain deletable in D1. The tier planner includes them after cutover.
  const orderId = `test_${clickId}`;
  await createConversion(
    c.env.DB,
    program,
    affiliate,
    {
      program_id: program.id,
      affiliate_id: affiliate.id,
      click_id: clickId,
      order_id: orderId,
      amount: 0,
      status: "approved",
      event: "test",
      disable_s2s: true,
    },
  );
  const stored = await c.env.DB.prepare(
    "SELECT id FROM conversions WHERE program_id = ? AND order_id = ? LIMIT 1",
  )
    .bind(program.id, orderId)
    .first<{ id: string }>();

  return c.json({ ok: true, click_id: clickId, conversion_id: stored?.id ?? orderId }, 201);
});

programs.delete("/:id/test-funnel", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;

  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program || program.status === "archived") return c.json({ error: "Not found" }, 404);

  const deletedConversions = await c.env.DB.prepare(
    `DELETE FROM conversions
     WHERE program_id = ?
       AND click_id IN (SELECT id FROM converted_clicks WHERE program_id = ? AND is_sample = 1)`,
  )
    .bind(program.id, program.id)
    .run();
  const deletedClicks = await c.env.DB.prepare(
    "DELETE FROM converted_clicks WHERE program_id = ? AND is_sample = 1",
  )
    .bind(program.id)
    .run();

  return c.json({
    ok: true,
    cleared_clicks: deletedClicks.meta?.changes ?? 0,
    cleared_conversions: deletedConversions.meta?.changes ?? 0,
  });
});

export { programs };
