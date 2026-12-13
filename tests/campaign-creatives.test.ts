import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { registerTestUser } from "./helpers";
import { initSql } from "./schema";

const MERCHANT = "https://merchant.example.com/casino";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

let authHeaders: Record<string, string>;

type Creative = {
  id: string;
  name: string;
  destination_url: string;
  status: string;
  has_clicks: boolean;
  tracking_url: string | null;
  history: Array<{
    action: string;
    name: string;
    destination_url: string;
    status: string;
    created_at: number;
  }>;
};

async function api<T>(method: string, path: string, body?: unknown, status = 200): Promise<T> {
  const res = await SELF.fetch(`http://localhost${path}`, {
    method,
    headers: authHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json();
  expect(res.status, JSON.stringify(data)).toBe(status);
  return data as T;
}

async function addCreative(campaignId: string, name: string, destination: string) {
  const created = await api<{ creative: Creative }>(
    "POST",
    `/api/campaigns/${campaignId}/creatives`,
    { name, destination_url: destination },
    201,
  );
  return created.creative;
}

async function listed(campaignId: string) {
  return api<{ creatives: Creative[]; can_write: boolean }>("GET", `/api/campaigns/${campaignId}/creatives`);
}

async function click(campaignKey: string, query = "") {
  const res = await SELF.fetch(`http://localhost/c/${campaignKey}${query ? `?${query}` : ""}`, {
    redirect: "manual",
    headers: { "User-Agent": UA },
  });
  return res;
}

async function storedCreative(clickId: string) {
  const row = await env.DB.prepare("SELECT creative_id FROM clicks WHERE id = ?").bind(clickId).first<{
    creative_id: string | null;
  }>();
  return row?.creative_id ?? null;
}

describe("campaign creatives", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  it("keeps a saved edit and its catalog available when archived references cannot be read", async () => {
    const { program } = await api<{ program: { id: string } }>(
      "POST", "/api/programs", { name: "Creative hints", destination_url: MERCHANT }, 201,
    );
    const creative = await addCreative(program.id, "Original", MERCHANT);
    await env.DB.prepare("DROP TABLE archived_click_refs").run();
    const result = await api<{ creative: Creative }>(
      "PATCH", `/api/campaigns/${program.id}/creatives/${creative.id}`, { name: "Saved" },
    );
    const expected = { id: creative.id, name: "Saved", has_clicks: true, history_unavailable: true };
    expect(result.creative).toMatchObject(expected);
    expect((await listed(program.id)).creatives[0]).toMatchObject(expected);
  });

  it("sends an active creative to its URL and falls back without losing the id", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "adcash", name: "Adcash landings" },
      201,
    );
    const { program } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "Landing split", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );

    const landing = await addCreative(program.id, "Brand X - landing A", "https://brand.example/a?cid={clickid}");
    expect(landing.tracking_url).toContain(`/c/${program.campaign_key}?`);
    expect(landing.tracking_url).toContain("zoneid=[zone]");
    expect(landing.tracking_url).toContain("campaignid=[campaign]");
    expect(landing.tracking_url).toContain("clickid=[clickid]");
    expect(landing.tracking_url).toContain(`&cr=${landing.id}`);
    expect(landing.tracking_url).not.toContain("%5Bzone%5D");
    const paused = await addCreative(program.id, "Brand X - landing B", "https://brand.example/b");
    await api(
      "PATCH",
      `/api/campaigns/${program.id}/creatives/${paused.id}`,
      { status: "off" },
    );
    const archived = await addCreative(program.id, "Brand X - landing C", "https://brand.example/c");
    const archivedClick = await click(program.campaign_key, `cr=${archived.id}`);
    expect(archivedClick.status).toBe(302);
    await api("DELETE", `/api/campaigns/${program.id}/creatives/${archived.id}`);

    const plain = await click(program.campaign_key, "zoneid=9");
    expect(plain.status).toBe(302);
    const plainUrl = new URL(plain.headers.get("Location")!);
    expect(plainUrl.hostname).toBe("merchant.example.com");
    expect(await storedCreative(plainUrl.searchParams.get("click_id")!)).toBeNull();

    const active = await click(program.campaign_key, `cr=${landing.id}&zoneid=9`);
    expect(active.status).toBe(302);
    const activeUrl = new URL(active.headers.get("Location")!);
    const activeClick = activeUrl.searchParams.get("click_id")!;
    expect(activeUrl.hostname).toBe("brand.example");
    expect(activeUrl.pathname).toBe("/a");
    expect(activeUrl.searchParams.get("cid")).toBe(activeClick);
    expect(await storedCreative(activeClick)).toBe(landing.id);

    const off = await click(program.campaign_key, `cr=${paused.id}`);
    const offUrl = new URL(off.headers.get("Location")!);
    expect(offUrl.hostname).toBe("merchant.example.com");
    expect(await storedCreative(offUrl.searchParams.get("click_id")!)).toBe(paused.id);

    const gone = await click(program.campaign_key, `cr=${archived.id}`);
    const goneUrl = new URL(gone.headers.get("Location")!);
    expect(goneUrl.hostname).toBe("merchant.example.com");
    expect(await storedCreative(goneUrl.searchParams.get("click_id")!)).toBe(archived.id);

    const unknown = await click(program.campaign_key, "cr=not-a-creative");
    const unknownUrl = new URL(unknown.headers.get("Location")!);
    expect(unknownUrl.hostname).toBe("merchant.example.com");
    expect(await storedCreative(unknownUrl.searchParams.get("click_id")!)).toBe("not-a-creative");

    const both = await click(program.campaign_key, `cr=${landing.id}&creativeid=BAN9`);
    const bothUrl = new URL(both.headers.get("Location")!);
    expect(bothUrl.hostname).toBe("brand.example");
    expect(await storedCreative(bothUrl.searchParams.get("click_id")!)).toBe(landing.id);

    const { program: other } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "Other campaign", destination_url: "https://other.example/home" },
      201,
    );
    const foreign = await click(other.campaign_key, `cr=${landing.id}`);
    expect(foreign.status).toBe(302);
    const foreignUrl = new URL(foreign.headers.get("Location")!);
    expect(foreignUrl.hostname).toBe("other.example");
    expect(await storedCreative(foreignUrl.searchParams.get("click_id")!)).toBe(landing.id);

    const { affiliate } = await api<{ affiliate: { code: string } }>(
      "POST",
      `/api/campaigns/${program.id}/affiliates`,
      { name: "Partner" },
      201,
    );
    const affiliateClick = await SELF.fetch(`http://localhost/r/${affiliate.code}?cr=${landing.id}`, {
      redirect: "manual",
      headers: { "User-Agent": UA },
    });
    expect(affiliateClick.status).toBe(302);
    const affiliateUrl = new URL(affiliateClick.headers.get("Location")!);
    expect(affiliateUrl.hostname).toBe("merchant.example.com");
    expect(await storedCreative(affiliateUrl.searchParams.get("click_id")!)).toBeNull();
  });

  it("follows paths when the creative is off and uses the creative URL only when it is active", async () => {
    const { program } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "Paths and creatives", destination_url: MERCHANT },
      201,
    );
    const pathRes = await api<{ path: { id: string } }>(
      "POST",
      `/api/programs/${program.id}/paths`,
      { name: "Direct", flow_type: "direct", direct_url: "https://path.example/land" },
      201,
    );
    expect(pathRes.path.id).toBeTruthy();

    const off = await addCreative(program.id, "Off landing", "https://off.example/land");
    await api("PATCH", `/api/campaigns/${program.id}/creatives/${off.id}`, { status: "off" });
    const active = await addCreative(program.id, "On landing", "https://brand.example/on");

    const plain = await click(program.campaign_key);
    expect(plain.status).toBe(302);
    expect(new URL(plain.headers.get("Location")!).hostname).toBe("path.example");

    const offClick = await click(program.campaign_key, `cr=${off.id}`);
    expect(offClick.status).toBe(302);
    const offUrl = new URL(offClick.headers.get("Location")!);
    expect(offUrl.hostname).toBe("path.example");
    expect(await storedCreative(offUrl.searchParams.get("click_id")!)).toBe(off.id);

    const unknown = await click(program.campaign_key, "cr=missing-creative");
    expect(unknown.status).toBe(302);
    const unknownUrl = new URL(unknown.headers.get("Location")!);
    expect(unknownUrl.hostname).toBe("path.example");
    expect(await storedCreative(unknownUrl.searchParams.get("click_id")!)).toBe("missing-creative");

    const archived = await addCreative(program.id, "Archived landing", "https://archived.example/land");
    await api("DELETE", `/api/campaigns/${program.id}/creatives/${archived.id}`);
    const archivedClick = await click(program.campaign_key, `cr=${archived.id}`);
    const archivedUrl = new URL(archivedClick.headers.get("Location")!);
    expect(archivedUrl.hostname).toBe("path.example");
    expect(await storedCreative(archivedUrl.searchParams.get("click_id")!)).toBe(archived.id);

    const on = await click(program.campaign_key, `cr=${active.id}`);
    expect(on.status).toBe(302);
    const onUrl = new URL(on.headers.get("Location")!);
    expect(onUrl.hostname).toBe("brand.example");
    expect(await storedCreative(onUrl.searchParams.get("click_id")!)).toBe(active.id);

    const nowhere = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "Nothing to send" },
      201,
    );
    expect((await click(nowhere.program.campaign_key)).status).toBe(503);
    expect((await click(nowhere.program.campaign_key, "cr=nope")).status).toBe(503);
    const only = await addCreative(nowhere.program.id, "Only landing", "https://only.example/land");
    const chosen = await click(nowhere.program.campaign_key, `cr=${only.id}`);
    expect(new URL(chosen.headers.get("Location")!).hostname).toBe("only.example");
    await api("PATCH", `/api/campaigns/${nowhere.program.id}/creatives/${only.id}`, { status: "off" });
    expect((await click(nowhere.program.campaign_key, `cr=${only.id}`)).status).toBe(503);
  });

  it("keeps an append-only history and archives a creative that already has clicks", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "propellerads", name: "Propeller landings" },
      201,
    );
    const { program } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "History campaign", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    const unused = await addCreative(program.id, "Unused", "https://unused.example/a");
    expect(unused.tracking_url).toContain(`cr=${unused.id}`);
    expect(unused.tracking_url).toContain("zoneid={zone_id}");
    expect(unused.tracking_url).toContain("creativeid={bannerid}");
    expect(unused.tracking_url).toContain("clickid=${SUBID}");
    expect(unused.tracking_url).not.toContain("%7Bzone_id%7D");

    const removed = await api<{ ok: boolean; archived: boolean; creative: { id: string; status: string } }>(
      "DELETE",
      `/api/campaigns/${program.id}/creatives/${unused.id}`,
    );
    expect(removed.archived).toBe(true);
    expect(removed.creative).toMatchObject({ id: unused.id, status: "archived" });
    const kept = (await listed(program.id)).creatives.find((row) => row.id === unused.id)!;
    expect(kept.status).toBe("archived");
    expect(kept.history.map((row) => row.action)).toEqual(expect.arrayContaining(["created", "status"]));
    const leftover = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM campaign_creative_history WHERE creative_id = ?",
    )
      .bind(unused.id)
      .first<{ n: number }>();
    expect(leftover?.n).toBeGreaterThan(0);

    const creative = await addCreative(program.id, "Brand X - landing A", "https://brand.example/old?cid={clickid}");
    const visit = await click(program.campaign_key, `cr=${creative.id}`);
    const clickId = new URL(visit.headers.get("Location")!).searchParams.get("click_id")!;
    expect(await storedCreative(clickId)).toBe(creative.id);

    const nextUrl = "https://brand.example/new?cid={clickid}";
    await api("PATCH", `/api/campaigns/${program.id}/creatives/${creative.id}`, {
      name: "Brand X - landing A2",
      destination_url: nextUrl,
    });
    expect(await storedCreative(clickId)).toBe(creative.id);

    const after = (await listed(program.id)).creatives.find((row) => row.id === creative.id)!;
    expect(after.has_clicks).toBe(true);
    expect(after.history.map((row) => row.action)).toEqual(expect.arrayContaining(["created", "name", "url"]));
    const urlChange = after.history.find((row) => row.action === "url")!;
    expect(urlChange.destination_url).toContain("brand.example/new");
    expect(urlChange.name).toBe("Brand X - landing A2");
    expect(after.history.every((row) => row.created_at > 0)).toBe(true);
    expect(after.tracking_url).toContain(`cr=${creative.id}`);
    expect(after.tracking_url).toContain("creativeid={bannerid}");

    const archived = await api<{ ok: boolean; archived: boolean; creative: { status: string } }>(
      "DELETE",
      `/api/campaigns/${program.id}/creatives/${creative.id}`,
    );
    expect(archived.archived).toBe(true);
    expect(archived.creative.status).toBe("archived");
    expect(await storedCreative(clickId)).toBe(creative.id);
    const finalRow = (await listed(program.id)).creatives.find((row) => row.id === creative.id)!;
    expect(finalRow.status).toBe("archived");
    expect(finalRow.history.some((row) => row.action === "status" && row.status === "archived")).toBe(true);

    const later = await click(program.campaign_key, `cr=${creative.id}`);
    expect(new URL(later.headers.get("Location")!).hostname).toBe("merchant.example.com");
    expect(await storedCreative(new URL(later.headers.get("Location")!).searchParams.get("click_id")!)).toBe(creative.id);

    const bad = await api<{ error: string }>(
      "POST",
      `/api/campaigns/${program.id}/creatives`,
      { name: "Nope", destination_url: "javascript:alert(1)" },
      400,
    );
    expect(bad.error).toContain("http");
  });

  it("splits the creatives report by campaign creative and network id", async () => {
    const { traffic_source } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "adcash", name: "Adcash report" },
      201,
    );
    const { program } = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "Report split", destination_url: MERCHANT, traffic_source_id: traffic_source.id },
      201,
    );
    const alpha = await addCreative(program.id, "Brand X - landing A", "https://brand.example/a");
    const beta = await addCreative(program.id, "Brand X - landing B", "https://brand.example/b");
    await api("PATCH", `/api/campaigns/${program.id}/creatives/${beta.id}`, { status: "off" });
    const quiet = await addCreative(program.id, "Brand X - landing C", "https://brand.example/c");

    async function visit(query: string) {
      const res = await click(program.campaign_key, query);
      expect(res.status).toBe(302);
      return new URL(res.headers.get("Location")!).searchParams.get("click_id")!;
    }
    const alphaClick = await visit(`cr=${alpha.id}`);
    const oldClick = await visit(`cr=${alpha.id}`);
    await visit(`cr=${beta.id}`);
    await visit("creativeid=BAN77&cost=0.25");
    const postback = await SELF.fetch(
      `http://localhost/click?cnv_id=${alphaClick}&event=ftd&payout=40`,
    );
    expect(postback.status).toBe(200);
    await env.DB.prepare("UPDATE clicks SET created_at = ? WHERE id = ?")
      .bind(Date.now() - 10 * 24 * 60 * 60 * 1000, oldClick)
      .run();

    const report = await api<{
      verdict: { status: string; leader: string; label: string };
      rows: Array<{
        creative: string | null;
        label: string;
        name: string | null;
        status: string | null;
        clicks: number;
        ftds: number;
        revenue_cents: number;
        revenue_currency: string | null;
        leader: boolean;
      }>;
    }>("GET", `/api/reports/creatives?campaign_id=${program.id}&from=${Date.now() - 24 * 60 * 60 * 1000}`);

    expect(report.verdict.status).toBe("not_enough_clicks");
    expect(report.verdict.leader).toBe(alpha.id);
    const byLabel = Object.fromEntries(report.rows.map((row) => [row.label, row]));
    expect(byLabel["Brand X - landing A"]).toMatchObject({
      creative: alpha.id,
      name: "Brand X - landing A",
      status: "active",
      clicks: 1,
      ftds: 1,
      revenue_cents: 4000,
      revenue_currency: "USD",
      leader: true,
    });
    expect(byLabel["Brand X - landing B"]).toMatchObject({
      creative: beta.id,
      status: "off",
      clicks: 1,
      ftds: 0,
      leader: false,
    });
    expect(byLabel["Brand X - landing C"]).toMatchObject({
      creative: quiet.id,
      status: "active",
      clicks: 0,
      name: "Brand X - landing C",
    });
    expect(byLabel.BAN77).toMatchObject({
      creative: "BAN77",
      name: null,
      status: null,
      clicks: 1,
    });
    expect(report.rows.some((row) => row.creative === oldClick)).toBe(false);

    const all = await api<{ rows: Array<{ creative: string; clicks: number }> }>(
      "GET",
      `/api/reports/creatives?campaign_id=${program.id}`,
    );
    expect(all.rows.find((row) => row.creative === alpha.id)?.clicks).toBe(2);
  });
});
