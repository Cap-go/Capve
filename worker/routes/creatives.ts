import { Hono } from "hono";
import { relinkUnlockedCampaignBrands } from "../db/campaign-brands";
import { getProgram } from "../db/queries";
import {
  createCampaignCreative,
  creativeClickHint,
  getCampaignCreative,
  listCampaignCreatives,
  updateCampaignCreative,
} from "../db/creatives";
import { getSourceTokens } from "../db/sources";
import { getCampaignTrackingDomain } from "../db/tracking-domains";
import { canWrite, requireUser, requireWrite } from "../lib/access";
import type { CreativeStatus } from "../lib/creatives";
import { withCreativeParam } from "../lib/creatives";
import { trackingUrlWithMacros } from "../lib/source-templates";
import { buildCampaignUrl, parseHttpUrl } from "../lib/urls";
import type { Env } from "../types";

const creatives = new Hono<{ Bindings: Env }>();

const STATUSES = new Set<CreativeStatus>(["active", "off", "archived"]);
const NAME_MAX = 120;
const URL_MAX = 2048;

function cleanName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim();
  if (!name || name.length > NAME_MAX) return null;
  return name;
}

function cleanUrl(raw: unknown): string | null | false {
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (!text || text.length > URL_MAX) return false;
  const parsed = parseHttpUrl(text);
  return parsed ? parsed.toString() : false;
}

async function trackingBase(
  db: D1Database,
  appUrl: string,
  program: { id: string; campaign_key: string | null; traffic_source_id: string | null },
) {
  if (!program.campaign_key) return null;
  const tokens = program.traffic_source_id ? await getSourceTokens(db, program.traffic_source_id) : [];
  const domain = await getCampaignTrackingDomain(db, program.id);
  const base = domain ? `https://${domain.hostname}` : appUrl;
  return trackingUrlWithMacros(buildCampaignUrl(base, program.campaign_key), tokens);
}

creatives.get("/:id/creatives", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const [{ creatives: rows, history, clicks, unavailable }, base] = await Promise.all([
    listCampaignCreatives(c.env.DB, program.id, c.env),
    trackingBase(c.env.DB, c.env.APP_URL, program),
  ]);
  return c.json({
    can_write: canWrite(session.role),
    creatives: rows.map((row) => ({
      ...row,
      has_clicks: (clicks.get(row.id) ?? 0) > 0,
      ...(unavailable.has(row.id) ? { history_unavailable: true } : {}),
      tracking_url: base ? withCreativeParam(base, row.id) : null,
      history: history.filter((entry) => entry.creative_id === row.id),
    })),
  });
});

creatives.post("/:id/creatives", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const body = await c.req.json<{ name?: string; destination_url?: string }>();
  const name = cleanName(body.name);
  if (!name) return c.json({ error: "Creative name is required" }, 400);
  const destination = cleanUrl(body.destination_url);
  if (!destination) return c.json({ error: "Destination URL must be http/https" }, 400);
  const creative = await createCampaignCreative(c.env.DB, {
    programId: program.id,
    name,
    destinationUrl: destination,
    now: Date.now(),
  });
  if (Number(program.brand_locked) === 0) {
    await relinkUnlockedCampaignBrands(c.env.DB, session.account_id);
  }
  const base = await trackingBase(c.env.DB, c.env.APP_URL, program);
  return c.json({
    creative: {
      ...creative,
      has_clicks: false,
      tracking_url: base ? withCreativeParam(base, creative.id) : null,
    },
  }, 201);
});

creatives.patch("/:id/creatives/:creativeId", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const current = await getCampaignCreative(c.env.DB, program.id, c.req.param("creativeId"));
  if (!current) return c.json({ error: "Not found" }, 404);
  const body = await c.req.json<{ name?: string; destination_url?: string; status?: string }>();
  const patch: { name?: string; destinationUrl?: string; status?: CreativeStatus } = {};
  if (body.name !== undefined) {
    const name = cleanName(body.name);
    if (!name) return c.json({ error: "Creative name is required" }, 400);
    patch.name = name;
  }
  if (body.destination_url !== undefined) {
    const destination = cleanUrl(body.destination_url);
    if (!destination) return c.json({ error: "Destination URL must be http/https" }, 400);
    patch.destinationUrl = destination;
  }
  if (body.status !== undefined) {
    if (!STATUSES.has(body.status as CreativeStatus)) {
      return c.json({ error: "status must be active, off or archived" }, 400);
    }
    patch.status = body.status as CreativeStatus;
  }
  const [base, hint] = await Promise.all([
    trackingBase(c.env.DB, c.env.APP_URL, program),
    creativeClickHint(c.env.DB, program.id, current.id, c.env),
  ]);
  const creative = await updateCampaignCreative(c.env.DB, current, { ...patch, now: Date.now() });
  if (patch.destinationUrl !== undefined && Number(program.brand_locked) === 0) {
    await relinkUnlockedCampaignBrands(c.env.DB, session.account_id);
  }
  return c.json({
    creative: {
      ...creative,
      ...hint,
      tracking_url: base ? withCreativeParam(base, creative.id) : null,
    },
  });
});

creatives.delete("/:id/creatives/:creativeId", async (c) => {
  const session = await requireWrite(c);
  if (session instanceof Response) return session;
  const program = await getProgram(c.env.DB, c.req.param("id"), session.account_id);
  if (!program) return c.json({ error: "Not found" }, 404);
  const current = await getCampaignCreative(c.env.DB, program.id, c.req.param("creativeId"));
  if (!current) return c.json({ error: "Not found" }, 404);
  if (current.status === "archived") return c.json({ ok: true, archived: true, creative: current });
  const creative = await updateCampaignCreative(c.env.DB, current, { status: "archived", now: Date.now() });
  return c.json({ ok: true, archived: true, creative });
});

export { creatives };
