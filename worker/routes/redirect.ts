import { Hono } from "hono";
import { markLpClick, recordClick } from "../db/queries";
import { getTriggersForEvent } from "../db/ops";
import { getCreativeById } from "../db/creatives";
import {
  getAffiliateLinkTarget,
  getCampaignLinkTarget,
  getLpClickTarget,
  getSignedLpTarget,
} from "../db/redirect";
import { getOrCreateCampaignAffiliate, getRotationConfig } from "../db/routing";
import type { Env } from "../types";
import { affiliateCookie, isSecureRequest } from "../lib/auth";
import {
  fallbackDestination,
  finalizePathDestination,
  newVisitorKey,
  pickPathDestination,
  readVisitorKey,
  selectPath,
  substituteMacros,
  visitorCookie,
  type PickedPathDestination,
} from "../lib/routing";
import { backgroundTasks } from "../lib/background";
import { fireTriggerWebhooks } from "../lib/triggers";
import { id } from "../lib/utils";
import { activeCreativeDestination, readCreativeParam } from "../lib/creatives";
import { parseHttpUrl, resolveRedirectTarget, withQueryParam } from "../lib/urls";
import { buildClickContext, SUB_KEYS } from "../lib/click-context";
import { applySourceTokens } from "../lib/source-templates";
import { parseTokenJson } from "../db/sources";
import { evaluateTraffic } from "../lib/click-filter";
import { selectRulePaths } from "../lib/rules";
import type { ResolvedDestination, RoutingContext } from "../types-routing";
import {
  getClickSigningSecret,
  getClickVerifySecrets,
  hasLpClickedCookie,
  hasUniqueCookie,
  isSignedClickId,
  lpClickedCookieHeader,
  makeSignedClickId,
  signLpToken,
  uniqueCookieHeader,
  verifyLpToken,
  verifySignedClickId,
} from "../lib/click-token";
import {
  packGeoNet,
  queryWaeClickById,
  queryWaeSql,
  waeDatasetName,
  resolveClickStorageMode,
  writeClickDataPoint,
  writeLpClickDataPoint,
} from "../lib/wae-clicks";
import {
  ensureWaeCutoverAt,
  invalidateArchivedDayForLateLp,
  lookupArchivedLegacyClickById,
  lookupR2ArchivedClickById,
  utcDayString,
} from "../lib/click-archive";

import type { Context } from "hono";

type AppContext = { Bindings: Env };

const UNIQUE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Memoizes cutover_at initialization per D1 binding so WAE hot clicks stay 0-D1-write. */
const cutoverRecorded = new WeakMap<D1Database, number>();
const verifiedSql = new WeakMap<AnalyticsEngineDataset, { account: string; token: string; until: number; ready: Promise<boolean> }>();

async function canReadAnalytics(env: Env, now: number): Promise<boolean> {
  const account = env.CF_ACCOUNT_ID! + "/" + waeDatasetName(env);
  const token = env.CF_ANALYTICS_API_TOKEN!;
  const cached = verifiedSql.get(env.CLICKS_AE!);
  if (cached && cached.account === account && cached.token === token && cached.until > now) return cached.ready;
  const entry = {
    account, token, until: now + 2_000,
    ready: queryWaeSql(env, `SELECT index1 FROM ${waeDatasetName(env)} LIMIT 1`, AbortSignal.timeout(2000))
      .then(() => true, () => false),
  };
  verifiedSql.set(env.CLICKS_AE!, entry);
  const ready = await entry.ready;
  entry.until = Date.now() + (ready ? 300_000 : 15_000);
  return ready;
}

async function ensureWaeCutoverOnce(db: D1Database, now: number): Promise<boolean> {
  if ((cutoverRecorded.get(db) ?? Infinity) <= now) return true;
  try {
    const cutover = await ensureWaeCutoverAt(db, now);
    cutoverRecorded.set(db, Math.min(cutoverRecorded.get(db) ?? Infinity, cutover));
    return true;
  } catch {
    return false;
  }
}

/** Snapshot source CPC/CPM/CPA cost with the exact same semantics as D1 `recordClick`. */
function snapshotClickCosts(
  explicitCost: number | null | undefined,
  costType: string | null | undefined,
  defaultCostCents: number | null | undefined,
): { cost_cents: number | null; cpa_cost_cents: number | null } {
  const explicit = explicitCost ?? null;
  if (explicit !== null) {
    return { cost_cents: explicit, cpa_cost_cents: null };
  }
  if (defaultCostCents == null) {
    return { cost_cents: null, cpa_cost_cents: null };
  }
  if (costType === "cpc") return { cost_cents: defaultCostCents, cpa_cost_cents: null };
  if (costType === "cpm") return { cost_cents: defaultCostCents / 1000, cpa_cost_cents: null };
  if (costType === "cpa") return { cost_cents: null, cpa_cost_cents: defaultCostCents };
  return { cost_cents: null, cpa_cost_cents: null };
}

/** LP click URL on the campaign's custom tracking domain when set, else APP_URL. */
function lpClickUrl(
  appUrl: string | undefined,
  trackingHostname: string | null | undefined,
  requestUrl: string,
  clickId: string,
  token?: string | null,
): string {
  const base = trackingHostname
    ? `https://${trackingHostname}`
    : (appUrl?.trim() || new URL(requestUrl).origin).replace(/\/$/, "");
  return token ? `${base}/lp/${clickId}?t=${token}` : `${base}/lp/${clickId}`;
}

async function handleClickRedirect(
  c: Context<AppContext>,
  program: {
    id: string;
    user_id: string;
    destination_url: string | null;
    campaign_key: string | null;
    traffic_source_id?: string | null;
    source_cost_type?: string | null;
    source_default_cost_cents?: number | null;
    /** Source token JSON, loaded with the campaign in the hot-path lookup. */
    source_tokens?: string | null;
    source_template?: string | null;
    /** Custom tracking domain of the campaign; LP click URLs use it. */
    tracking_hostname?: string | null;
  },
  affiliate: { id: string; code: string },
  creativeParam?: string | null,
) {
  const defer = backgroundTasks(c);
  // Destination is optional: campaigns can route only through paths. The same-host
  // `?url=` override needs a destination to compare against, so it is ignored without one.
  let baseDestination: string | null = null;
  if (program.destination_url) {
    const resolved = resolveRedirectTarget(program.destination_url, c.req.query("url"));
    if (!resolved.ok) {
      return c.text(resolved.error, resolved.status as 400 | 503);
    }
    baseDestination = resolved.url.toString();
  }

  const secure = isSecureRequest(new URL(c.req.url));
  const cookieHeader = c.req.header("cookie") ?? null;
  let visitorKey = readVisitorKey(cookieHeader);
  const setVisitorCookie = !visitorKey;
  if (!visitorKey) visitorKey = newVisitorKey();

  // Named source tokens (e.g. Adcash zoneid → sub1) are mapped before anything reads the subs.
  const rawContext = await buildClickContext(c.req.raw);
  const clickContext = program.source_tokens
    ? applySourceTokens(
        new URL(c.req.url),
        parseTokenJson(program.source_tokens, program.source_template),
        rawContext,
      )
    : rawContext;
  const subs = Object.fromEntries(SUB_KEYS.map((key) => [key, clickContext[key]]));

  // Anti-fraud, rotation and (only when cr= is present) the creative are independent lookups.
  // Without cr the creative query is skipped, so this path stays the same as before.
  const requestedCreative = readCreativeParam(creativeParam);
  const [config, traffic, creativeHit] = await Promise.all([
    getRotationConfig(c.env.DB, program.id),
    evaluateTraffic(c.env.DB, program.id, c.req.raw, clickContext),
    requestedCreative ? getCreativeById(c.env.DB, requestedCreative) : Promise.resolve(null),
  ]);

  let creativeUrl: string | null = null;
  let skipPaths = false;
  if (requestedCreative) {
    const hitUrl = activeCreativeDestination(program.id, creativeHit);
    if (hitUrl && parseHttpUrl(substituteMacros(hitUrl, {
      click_id: "chk",
      velo_ref: affiliate.code,
      campaign_key: program.campaign_key,
      campaign_id: program.id,
      country: clickContext.country,
      external_id: clickContext.external_id,
      lp_click_url: lpClickUrl(c.env.APP_URL, program.tracking_hostname, c.req.url, "chk", null),
      subs,
    }))) {
      creativeUrl = hitUrl;
      skipPaths = true;
    }
  }

  // Anti-fraud verdict + routing rules: flagged traffic may go to the campaign's configured
  // safe page; otherwise the first matching rule's paths replace the default pool.
  const pool = selectRulePaths(config.rules, config.paths, traffic.rule_context).paths;

  let pickedPath: PickedPathDestination | null = null;
  if (!traffic.safe_page && !skipPaths && pool.length > 0) {
    const path = await selectPath(c.env.DB, config.rotation, pool, {
      programId: program.id,
      visitorKey,
      defer,
    });
    if (path) {
      const picked = pickPathDestination(path, baseDestination);
      if (!("error" in picked)) {
        pickedPath = picked;
      }
    }
  }

  const now = Date.now();
  const is_bot = traffic.is_bot;
  const pathId = pickedPath?.path_id ?? null;
  const landerId = pickedPath?.lander_id ?? null;
  const offerId = pickedPath?.offer_id ?? null;
  const offerUrl = pickedPath?.offer_url ?? null;

  const storageMode = resolveClickStorageMode(c.env);
  const signingSecret = getClickSigningSecret(c.env) ?? "";
  let useWaeOnly = storageMode === "wae" && Boolean(c.env.CLICKS_AE) && signingSecret.length > 0;
  if (useWaeOnly) {
    // Persist the WAE cutover boundary before accepting the first WAE-only click in this isolate
    // so the click is never invisible to WAE reads if deferred D1 initialization fails.
    useWaeOnly = await canReadAnalytics(c.env, now) && await ensureWaeCutoverOnce(c.env.DB, now);
  }

  let clickId = useWaeOnly
    ? await makeSignedClickId(signingSecret, {
        program_id: program.id,
        affiliate_id: affiliate.id,
        offer_id: offerId,
        created_at: now,
        is_bot,
      })
    : id("clk");

  const isUniqueCookie = !hasUniqueCookie(cookieHeader, program.id);

  const connection = traffic.rule_context.is_datacenter ? "datacenter" : "residential";
  const geo = {
    continent: clickContext.continent,
    region: clickContext.region,
    city: clickContext.city,
    isp: clickContext.isp,
    language: traffic.rule_context.language,
    connection,
    referrer_domain: clickContext.referrer_domain,
  };
  let lpToken: string | null = null;
  if (useWaeOnly && offerId && offerUrl) {
    lpToken = await signLpToken(signingSecret, {
      id: clickId,
      program_id: program.id,
      affiliate_id: affiliate.id,
      affiliate_code: affiliate.code,
      campaign_key: program.campaign_key,
      path_id: pathId,
      lander_id: landerId,
      offer_id: offerId,
      offer_url: offerUrl,
      traffic_source_id: program.traffic_source_id ?? null,
      creative_id: requestedCreative,
      country: clickContext.country,
      ip: clickContext.ip,
      user_agent: clickContext.user_agent,
      packed_geo: packGeoNet(geo),
      asn: traffic.rule_context.asn ?? null,
      device_type: clickContext.device_type ?? null,
      os: clickContext.os ?? null,
      browser: clickContext.browser ?? null,
      external_id: clickContext.external_id,
      subs,
      is_bot,
      is_unique: isUniqueCookie,
      created_at: now,
    });
  }

  let ctx: RoutingContext = {
    click_id: clickId,
    velo_ref: affiliate.code,
    campaign_key: program.campaign_key,
    campaign_id: program.id,
    country: clickContext.country,
    external_id: clickContext.external_id,
    lp_click_url: lpClickUrl(c.env.APP_URL, program.tracking_hostname, c.req.url, clickId, lpToken),
    subs,
  };

  let destination: ResolvedDestination | { error: string };
  if (traffic.safe_page) {
    destination = { url: traffic.safe_page, path_id: null, lander_id: null, offer_id: null };
  } else if (creativeUrl) {
    destination = fallbackDestination(creativeUrl, ctx);
  } else if (pickedPath) {
    const finalized = finalizePathDestination(pickedPath, ctx);
    if ("url" in finalized) {
      destination = finalized;
    } else {
      // Discard path/offer attribution in the signed click ID & LP URL when falling back to campaign destination.
      if (useWaeOnly && offerId) {
        clickId = await makeSignedClickId(signingSecret, {
          program_id: program.id,
          affiliate_id: affiliate.id,
          offer_id: null,
          created_at: now,
          is_bot,
        });
        lpToken = null;
        ctx = {
          ...ctx,
          click_id: clickId,
          lp_click_url: lpClickUrl(c.env.APP_URL, program.tracking_hostname, c.req.url, clickId, null),
        };
      }
      destination = fallbackDestination(baseDestination, ctx);
    }
  } else {
    destination = fallbackDestination(baseDestination, ctx);
  }

  if ("error" in destination) {
    return c.text(destination.error, 503);
  }

  const { is_bot: _uaBot, ...contextColumns } = clickContext;
  const costs = snapshotClickCosts(
    contextColumns.cost_cents,
    program.source_cost_type,
    program.source_default_cost_cents,
  );

  if (useWaeOnly) {
    // Zero D1 writes on the hot click path: write directly to Workers Analytics Engine.
    writeClickDataPoint(c.env.CLICKS_AE!, {
      id: clickId,
      program_id: program.id,
      affiliate_id: affiliate.id,
      path_id: destination.path_id,
      lander_id: destination.lander_id,
      offer_id: destination.offer_id,
      traffic_source_id: program.traffic_source_id ?? null,
      creative_id: requestedCreative,
      ip: contextColumns.ip ?? null,
      user_agent: contextColumns.user_agent ?? null,
      country: contextColumns.country ?? null,
      ...geo,
      device_type: contextColumns.device_type ?? null,
      os: contextColumns.os ?? null,
      browser: contextColumns.browser ?? null,
      asn: traffic.rule_context.asn,
      external_id: contextColumns.external_id ?? null,
      sub1: contextColumns.sub1 ?? null,
      sub2: contextColumns.sub2 ?? null,
      sub3: contextColumns.sub3 ?? null,
      sub4: contextColumns.sub4 ?? null,
      sub5: contextColumns.sub5 ?? null,
      sub6: contextColumns.sub6 ?? null,
      sub7: contextColumns.sub7 ?? null,
      sub8: contextColumns.sub8 ?? null,
      sub9: contextColumns.sub9 ?? null,
      sub10: contextColumns.sub10 ?? null,
      cost_cents: costs.cost_cents,
      cpa_cost_cents: costs.cpa_cost_cents,
      is_unique: isUniqueCookie,
      is_bot,
      created_at: now,
    });
  } else {
    // Awaited: /lp and conversions look this click up, so it must exist before the redirect.
    // Uniqueness is computed inside the INSERT (one round trip).
    const unique = await recordClick(c.env.DB, {
      ...contextColumns,
      // Same values rules matched on, so reports group exactly like rules route.
      asn: traffic.rule_context.asn,
      language: traffic.rule_context.language,
      connection,
      id: clickId,
      program_id: program.id,
      affiliate_id: affiliate.id,
      path_id: destination.path_id,
      lander_id: destination.lander_id,
      offer_id: destination.offer_id,
      creative_id: requestedCreative,
      unique_since: isUniqueCookie ? now - UNIQUE_WINDOW_MS : undefined,
      is_unique: isUniqueCookie,
      is_bot,
      created_at: now,
    });
    // Keep D1 authoritative for ordinary IDs, even when their mirror is sampled out.
    if (storageMode !== "d1" && c.env.CLICKS_AE) {
      writeClickDataPoint(c.env.CLICKS_AE, {
        id: clickId,
        program_id: program.id,
        affiliate_id: affiliate.id,
        path_id: destination.path_id,
        lander_id: destination.lander_id,
        offer_id: destination.offer_id,
        traffic_source_id: program.traffic_source_id ?? null,
        creative_id: requestedCreative,
        ip: contextColumns.ip ?? null,
        user_agent: contextColumns.user_agent ?? null,
        country: contextColumns.country ?? null,
        ...geo,
        device_type: contextColumns.device_type ?? null,
        os: contextColumns.os ?? null,
        browser: contextColumns.browser ?? null,
        asn: traffic.rule_context.asn,
        external_id: contextColumns.external_id ?? null,
        sub1: contextColumns.sub1 ?? null,
        sub2: contextColumns.sub2 ?? null,
        sub3: contextColumns.sub3 ?? null,
        sub4: contextColumns.sub4 ?? null,
        sub5: contextColumns.sub5 ?? null,
        sub6: contextColumns.sub6 ?? null,
        sub7: contextColumns.sub7 ?? null,
        sub8: contextColumns.sub8 ?? null,
        sub9: contextColumns.sub9 ?? null,
        sub10: contextColumns.sub10 ?? null,
        cost_cents: costs.cost_cents,
        cpa_cost_cents: costs.cpa_cost_cents,
        is_unique: unique,
        is_bot,
        created_at: now,
      });
    }
  }

  // Click triggers are best-effort and never delay or fail the redirect.
  defer(
    (async () => {
      const clickTriggers = await getTriggersForEvent(c.env.DB, program.user_id, program.id, "click");
      await fireTriggerWebhooks(clickTriggers, {
        click_id: clickId,
        velo_ref: affiliate.code,
        campaign_key: program.campaign_key,
        program_id: program.id,
      });
    })(),
  );

  const headers = new Headers();
  headers.set("Location", destination.url.toString());
  headers.append("Set-Cookie", affiliateCookie(affiliate.code, secure));
  if (setVisitorCookie) {
    headers.append("Set-Cookie", visitorCookie(visitorKey, secure));
  }
  if (storageMode !== "d1" && isUniqueCookie) {
    headers.append("Set-Cookie", uniqueCookieHeader(program.id, secure));
  }

  return new Response(null, { status: 302, headers });
}

const redirect = new Hono<AppContext>();

redirect.get("/:code", async (c) => {
  const code = c.req.param("code");
  const target = await getAffiliateLinkTarget(c.env.DB, code);
  if (!target) {
    return c.text("Affiliate link not found", 404);
  }
  if (target.status !== "active") {
    return c.text("Campaign not found", 404);
  }

  return handleClickRedirect(c, target, { id: target.affiliate_id, code: target.affiliate_code });
});

const campaign = new Hono<AppContext>();

campaign.get("/:key", async (c) => {
  const key = c.req.param("key");
  const program = await getCampaignLinkTarget(c.env.DB, key);
  if (!program || program.status !== "active") {
    return c.text("Campaign not found", 404);
  }

  // Campaign affiliate comes with the lookup; created on the first click only.
  // The rotation is created on demand by getRotationConfig.
  const affiliate =
    program.affiliate_id && program.affiliate_code
      ? { id: program.affiliate_id, code: program.affiliate_code }
      : await getOrCreateCampaignAffiliate(c.env.DB, program.id, key);

  return handleClickRedirect(
    c,
    { ...program, campaign_key: program.campaign_key ?? key },
    affiliate,
    c.req.query("cr"),
  );
});

/**
 * LP click: the lander links to `/lp/{click_id}` (macro `{lp_click_url}`). Marks the click's
 * LP click and redirects to the offer chosen for the click's path at click time.
 * Only configured offer URLs are ever used as targets.
 */
const lp = new Hono<AppContext>();

lp.get("/:clickId", async (c) => {
  const clickId = c.req.param("clickId");
  const lpToken = c.req.query("t")?.trim();
  const cookieHeader = c.req.header("cookie") ?? null;
  const verifySecrets = getClickVerifySecrets(c.env);

  // Stateless signed LP token path (WAE mode): zero D1 writes and works with no click row in D1.
  if (lpToken && verifySecrets.length > 0) {
    const payload = await verifyLpToken(verifySecrets, lpToken, clickId);
    if (!payload) {
      return c.text("Offer not found", 404);
    }
    const row = await c.env.DB.prepare(
      `SELECT p.status AS program_status, o.url AS offer_url
       FROM programs p
       LEFT JOIN offers o ON o.id = ? AND o.user_id = p.user_id
       WHERE p.id = ?`,
    )
      .bind(payload.offer_id, payload.program_id)
      .first<{ program_status: string; offer_url: string | null }>();
    if (!row || row.program_status !== "active") {
      return c.text("Campaign not found", 404);
    }
    const liveOfferUrl = row.offer_url;
    if (!liveOfferUrl) {
      return c.text("Offer not found", 404);
    }
    const ctx: RoutingContext = {
      click_id: payload.id,
      velo_ref: payload.affiliate_code,
      campaign_key: payload.campaign_key,
      campaign_id: payload.program_id,
      offer_id: payload.offer_id,
      lander_id: payload.lander_id,
      country: payload.country,
      external_id: payload.external_id,
      subs: payload.subs,
    };
    const parsed = parseHttpUrl(substituteMacros(liveOfferUrl, ctx));
    if (!parsed) {
      return c.text("Invalid offer URL", 503);
    }
    const now = Date.now();
    const alreadyLpClicked = hasLpClickedCookie(cookieHeader, payload.id);
    if (c.env.CLICKS_AE && !alreadyLpClicked) {
      writeLpClickDataPoint(c.env.CLICKS_AE, {
        program_id: payload.program_id,
        ip: payload.ip,
        user_agent: payload.user_agent,
        external_id: payload.external_id,
        affiliate_id: payload.affiliate_id,
        offer_id: payload.offer_id,
        lander_id: payload.lander_id,
        path_id: payload.path_id,
        traffic_source_id: payload.traffic_source_id ?? null,
        creative_id: payload.creative_id ?? null,
        country: payload.country ?? null,
        packed_geo: payload.packed_geo,
        region: payload.region ?? null,
        asn: payload.asn ?? null,
        device_type: payload.device_type ?? null,
        os: payload.os ?? null,
        browser: payload.browser ?? null,
        sub1: payload.subs.sub1 ?? null,
        sub2: payload.subs.sub2 ?? null,
        sub3: payload.subs.sub3 ?? null,
        sub4: payload.subs.sub4 ?? null,
        sub5: payload.subs.sub5 ?? null,
        sub6: payload.subs.sub6 ?? null,
        sub7: payload.subs.sub7 ?? null,
        sub8: payload.subs.sub8 ?? null,
        sub9: payload.subs.sub9 ?? null,
        sub10: payload.subs.sub10 ?? null,
        click_id: payload.id,
        is_bot: payload.is_bot,
        is_unique: payload.is_unique,
        // Anchor LP events to the original click's timestamp (matching D1's GROUP BY c.created_at)
        // so cross-midnight LP clicks stay in the same UTC day rollup and raw archive as their click.
        created_at: payload.created_at,
      });
      if (payload.created_at > 0 && utcDayString(payload.created_at) < utcDayString(now)) {
        backgroundTasks(c)(
          invalidateArchivedDayForLateLp(
            c.env.DB,
            payload.program_id,
            payload.created_at,
            c.env,
            now,
            payload.id,
          ),
        );
      }
    }
    if (resolveClickStorageMode(c.env) !== "wae") {
      backgroundTasks(c)(markLpClick(c.env.DB, payload.id, now));
      if (
        !c.env.CLICKS_AE &&
        payload.created_at > 0 &&
        utcDayString(payload.created_at) < utcDayString(now)
      ) {
        backgroundTasks(c)(
          invalidateArchivedDayForLateLp(
            c.env.DB,
            payload.program_id,
            payload.created_at,
            c.env,
            now,
            payload.id,
          ),
        );
      }
    }
    let url = withQueryParam(parsed, "velo_ref", payload.affiliate_code);
    url = withQueryParam(url, "click_id", payload.id);
    const headers = new Headers({ Location: url.toString() });
    if (!alreadyLpClicked) {
      headers.append(
        "Set-Cookie",
        lpClickedCookieHeader(cookieHeader, payload.id, isSecureRequest(new URL(c.req.url))),
      );
    }
    return new Response(null, { status: 302, headers });
  }

  const click = await getLpClickTarget(c.env.DB, clickId);
  if (!click) {
    // Support documented tokenless `/lp/{click_id}` CTAs in WAE mode by verifying the HMAC-signed
    // `clk_w_...` click ID and resolving its owner-scoped offer directly from D1 config tables.
    if (isSignedClickId(clickId) && verifySecrets.length > 0) {
      const signed = await verifySignedClickId(verifySecrets, clickId);
      if (signed?.offer_id) {
        const target = await getSignedLpTarget(
          c.env.DB,
          signed.program_id,
          signed.affiliate_id,
          signed.offer_id,
        );
        if (!target) {
          return c.text("Offer not found", 404);
        }
        if (target.program_status !== "active") {
          return c.text("Campaign not found", 404);
        }
        if (!target.offer_url || !target.affiliate_code) {
          return c.text("Offer not found", 404);
        }

        // Best-effort restore full click context (sub1..sub10, external_id, lander_id, country,
        // device, creative) from WAE or R2 so offer macros like {sub1} and {external_id} expand
        // identically to the D1 LP handler.
        const enriched =
          (await queryWaeClickById(c.env, signed.program_id, clickId, signed.created_at).catch(
            () => null,
          )) ??
          (await lookupR2ArchivedClickById(
            c.env,
            signed.program_id,
            clickId,
            signed.created_at,
          ).catch(() => null));

        const country = enriched?.country ?? c.req.header("cf-ipcountry") ?? null;
        const subs = Object.fromEntries(
          SUB_KEYS.map((key) => [key, enriched?.[key] ?? null]),
        );
        const ctx: RoutingContext = {
          click_id: clickId,
          velo_ref: target.affiliate_code,
          campaign_key: target.campaign_key,
          campaign_id: signed.program_id,
          offer_id: signed.offer_id,
          lander_id: enriched?.lander_id ?? null,
          country,
          external_id: enriched?.external_id ?? null,
          subs,
        };
        const parsed = parseHttpUrl(substituteMacros(target.offer_url, ctx));
        if (!parsed) {
          return c.text("Invalid offer URL", 503);
        }

        const now = Date.now();
        const alreadyLpClicked = hasLpClickedCookie(cookieHeader, clickId);
        if (c.env.CLICKS_AE && !alreadyLpClicked) {
          writeLpClickDataPoint(c.env.CLICKS_AE, {
            program_id: signed.program_id,
            ip: enriched?.ip,
            user_agent: enriched?.user_agent,
            external_id: enriched?.external_id ?? null,
            affiliate_id: signed.affiliate_id,
            offer_id: signed.offer_id,
            lander_id: enriched?.lander_id ?? null,
            path_id: enriched?.path_id ?? null,
            traffic_source_id: enriched?.traffic_source_id ?? target.traffic_source_id ?? null,
            creative_id: enriched?.creative_id ?? null,
            country,
            packed_geo: enriched ? packGeoNet(enriched) : null,
            asn: enriched?.asn ?? null,
            device_type: enriched?.device_type ?? null,
            os: enriched?.os ?? null,
            browser: enriched?.browser ?? null,
            sub1: enriched?.sub1 ?? null,
            sub2: enriched?.sub2 ?? null,
            sub3: enriched?.sub3 ?? null,
            sub4: enriched?.sub4 ?? null,
            sub5: enriched?.sub5 ?? null,
            sub6: enriched?.sub6 ?? null,
            sub7: enriched?.sub7 ?? null,
            sub8: enriched?.sub8 ?? null,
            sub9: enriched?.sub9 ?? null,
            sub10: enriched?.sub10 ?? null,
            click_id: clickId,
            is_bot: signed.is_bot,
            is_unique: enriched?.is_unique,
            created_at: signed.created_at,
          });
          if (signed.created_at > 0 && utcDayString(signed.created_at) < utcDayString(now)) {
            backgroundTasks(c)(
              invalidateArchivedDayForLateLp(
                c.env.DB,
                signed.program_id,
                signed.created_at,
                c.env,
                now,
                clickId,
              ),
            );
          }
        }

        let url = withQueryParam(parsed, "velo_ref", target.affiliate_code);
        url = withQueryParam(url, "click_id", clickId);
        const headers = new Headers({ Location: url.toString() });
        if (!alreadyLpClicked) {
          headers.append(
            "Set-Cookie",
            lpClickedCookieHeader(cookieHeader, clickId, isSecureRequest(new URL(c.req.url))),
          );
        }
        return new Response(null, { status: 302, headers });
      }
    }
    // Preserve legacy `/lp/{click_id}` redirects for pre-cutover/D1 clicks that were archived to R2
    // and pruned from D1.
    if (!isSignedClickId(clickId) && c.env.CLICKS_ARCHIVE) {
      const archived = await lookupArchivedLegacyClickById(c.env, clickId).catch(() => null);
      if (archived?.offer_id) {
        const target = await getSignedLpTarget(
          c.env.DB,
          archived.program_id,
          archived.affiliate_id,
          archived.offer_id,
        );
        if (!target) {
          return c.text("Offer not found", 404);
        }
        if (target.program_status !== "active") {
          return c.text("Campaign not found", 404);
        }
        if (!target.offer_url || !target.affiliate_code) {
          return c.text("Offer not found", 404);
        }
        const subs = Object.fromEntries(SUB_KEYS.map((key) => [key, archived[key] ?? null]));
        const ctx: RoutingContext = {
          click_id: archived.id,
          velo_ref: target.affiliate_code,
          campaign_key: target.campaign_key,
          campaign_id: archived.program_id,
          offer_id: archived.offer_id,
          lander_id: archived.lander_id ?? null,
          country: archived.country ?? null,
          external_id: archived.external_id ?? null,
          subs,
        };
        const parsed = parseHttpUrl(substituteMacros(target.offer_url, ctx));
        if (!parsed) {
          return c.text("Invalid offer URL", 503);
        }
        const now = Date.now();
        const alreadyLpClicked =
          archived.lp_clicked_at != null || hasLpClickedCookie(cookieHeader, clickId);
        if (archived.created_at > 0) {
          backgroundTasks(c)(
            invalidateArchivedDayForLateLp(
              c.env.DB,
              archived.program_id,
              archived.created_at,
              c.env,
              now,
              archived.id,
            ),
          );
        }
        let url = withQueryParam(parsed, "velo_ref", target.affiliate_code);
        url = withQueryParam(url, "click_id", archived.id);
        const headers = new Headers({ Location: url.toString() });
        if (!alreadyLpClicked) {
          headers.append(
            "Set-Cookie",
            lpClickedCookieHeader(cookieHeader, clickId, isSecureRequest(new URL(c.req.url))),
          );
        }
        return new Response(null, { status: 302, headers });
      }
    }
    return c.text("Offer not found", 404);
  }
  if (!click.offer_id) {
    return c.text("Offer not found", 404);
  }
  if (click.program_status !== "active") {
    return c.text("Campaign not found", 404);
  }
  if (!click.offer_url || !click.affiliate_code) {
    return c.text("Offer not found", 404);
  }
  const affiliate = { code: click.affiliate_code };

  const ctx: RoutingContext = {
    click_id: click.id,
    velo_ref: affiliate.code,
    campaign_key: click.campaign_key,
    campaign_id: click.program_id,
    offer_id: click.offer_id,
    lander_id: click.lander_id,
    country: click.country,
    external_id: click.external_id,
    subs: Object.fromEntries(SUB_KEYS.map((key) => [key, click[key]])),
  };
  const parsed = parseHttpUrl(substituteMacros(click.offer_url, ctx));
  if (!parsed) {
    return c.text("Invalid offer URL", 503);
  }

  // LP click stat is recorded after the response; it never blocks the offer redirect.
  if (click.lp_clicked_at == null) {
    const now = Date.now();
    backgroundTasks(c)(markLpClick(c.env.DB, click.id, now));
    // Conversion can materialize a signed click after its first stateless LP visit.
    // Backfill the D1 marker above without duplicating the existing WAE event.
    if (c.env.CLICKS_AE && !hasLpClickedCookie(cookieHeader, click.id)) {
      writeLpClickDataPoint(c.env.CLICKS_AE, {
        program_id: click.program_id,
        ip: click.ip,
        user_agent: click.user_agent,
        external_id: click.external_id,
        affiliate_id: click.affiliate_id,
        offer_id: click.offer_id,
        lander_id: click.lander_id,
        path_id: click.path_id,
        traffic_source_id: click.traffic_source_id,
        creative_id: click.creative_id,
        country: click.country ?? null,
        packed_geo: packGeoNet(click),
        asn: click.asn,
        device_type: click.device_type,
        os: click.os,
        browser: click.browser,
        sub1: click.sub1 ?? null,
        sub2: click.sub2 ?? null,
        sub3: click.sub3 ?? null,
        sub4: click.sub4 ?? null,
        sub5: click.sub5 ?? null,
        sub6: click.sub6 ?? null,
        sub7: click.sub7 ?? null,
        sub8: click.sub8 ?? null,
        sub9: click.sub9 ?? null,
        sub10: click.sub10 ?? null,
        click_id: click.id,
        is_bot: Boolean(click.is_bot),
        is_unique: click.is_unique !== 0,
        created_at: click.created_at,
      });
    }
    if (click.created_at > 0 && utcDayString(click.created_at) < utcDayString(now)) {
      backgroundTasks(c)(
        invalidateArchivedDayForLateLp(
          c.env.DB,
          click.program_id,
          click.created_at,
          c.env,
          now,
          click.id,
        ),
      );
    }
  }

  let url = withQueryParam(parsed, "velo_ref", affiliate.code);
  url = withQueryParam(url, "click_id", click.id);
  if (isSignedClickId(click.id) && !hasLpClickedCookie(cookieHeader, click.id)) {
    c.header("Set-Cookie", lpClickedCookieHeader(cookieHeader, click.id, isSecureRequest(new URL(c.req.url))), { append: true });
  }
  return c.redirect(url.toString(), 302);
});

export { redirect, campaign, lp };
