import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import wranglerToml from "../wrangler.toml?raw";
import { CRON_JOBS } from "../worker/cron";
import type { FetchFn } from "../worker/cron/cost-providers";
import { mapAdcashCampaignStatus, mapPropellerCampaignStatus } from "../worker/cron/status-map";
import {
  ADCASH_CLIENT_TOKEN_URL,
  assertNetworkReadOnly,
  STATUS_SYNC_CRON,
  STATUS_SYNC_QUERY_BUDGET,
  syncCampaignStatuses,
} from "../worker/cron/status-sync";
import { spendingApiCanSave, type SpendingApiForm } from "../src/lib/cost-api-copy";
import { BROWSER_HEADERS, registerTestUser } from "./helpers";
import { initSql } from "./schema";

const MERCHANT = "https://merchant.example.com/casino";

let authHeaders: Record<string, string>;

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

async function programStatus(id: string): Promise<string> {
  const row = await env.DB.prepare("SELECT status FROM programs WHERE id = ?").bind(id).first<{ status: string }>();
  return row?.status ?? "";
}

async function resetCursor() {
  await env.DB.prepare("DELETE FROM traffic_source_campaign_mapping").run();
  await env.DB.prepare("UPDATE status_sync_progress SET cursor = '' WHERE id = 1").run();
}

type Call = { method: string; url: string; body?: string; authorization?: string | null };

function network(handler: (call: Call) => Response | unknown): { calls: Call[]; fetchFn: FetchFn } {
  const calls: Call[] = [];
  const fetchFn: FetchFn = async (url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const call: Call = {
      method,
      url,
      body: typeof init?.body === "string" ? init.body : undefined,
      authorization: new Headers(init?.headers).get("authorization"),
    };
    calls.push(call);
    if (method !== "GET" && !(method === "POST" && url === ADCASH_CLIENT_TOKEN_URL)) {
      throw new Error(`unexpected write ${method} ${url}`);
    }
    const body = handler(call);
    if (body instanceof Response) return body;
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchFn };
}

function expectReadOnly(calls: Call[]) {
  for (const call of calls) {
    expect(call.method === "GET" || (call.method === "POST" && call.url === ADCASH_CLIENT_TOKEN_URL)).toBe(true);
    if (call.method === "GET") {
      expect(call.url).toMatch(/\/campaigns\/\d+$/);
      expect(call.url).not.toMatch(/\/(play|stop|archive|budget|rates|payouts)/);
    }
  }
}

async function sourceCampaign(template: "adcash" | "propellerads", name: string) {
  const { traffic_source } = await api<{ traffic_source: { id: string } }>(
    "POST",
    "/api/sources/from-template",
    { template_id: template, name },
    201,
  );
  const { program } = await api<{ program: { id: string; campaign_key: string; status: string } }>(
    "POST",
    "/api/programs",
    { name, destination_url: MERCHANT, traffic_source_id: traffic_source.id },
    201,
  );
  return { source: traffic_source, program };
}

async function link(sourceId: string, programId: string, externalId: string) {
  await api(
    "POST",
    `/api/sources/${sourceId}/campaign-mappings`,
    { program_id: programId, external_campaign_id: externalId },
    201,
  );
}

describe("daily campaign status sync", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  it("maps Adcash and PropellerAds statuses onto active or paused", () => {
    expect(mapAdcashCampaignStatus("RUNNING")).toBe("active");
    expect(mapAdcashCampaignStatus(" running ")).toBe("active");
    expect(mapAdcashCampaignStatus("PAUSED")).toBe("paused");
    expect(mapAdcashCampaignStatus("ENDED")).toBe("paused");
    expect(mapAdcashCampaignStatus("STOPPED")).toBe("paused");
    expect(mapAdcashCampaignStatus("REJECTED")).toBe("paused");
    expect(mapAdcashCampaignStatus("FINISHED")).toBe("paused");
    expect(mapAdcashCampaignStatus("ARCHIVED")).toBe("paused");
    expect(mapAdcashCampaignStatus("DRAFT")).toBe("paused");
    expect(mapAdcashCampaignStatus("PENDING")).toBe("paused");
    expect(mapAdcashCampaignStatus("MYSTERY")).toBeNull();
    expect(mapAdcashCampaignStatus(1)).toBeNull();
    expect(mapAdcashCampaignStatus("")).toBeNull();

    expect(mapPropellerCampaignStatus(6, 0)).toBe("active");
    expect(mapPropellerCampaignStatus("6", 0)).toBe("active");
    expect(mapPropellerCampaignStatus("working")).toBe("active");
    for (const code of [1, 2, 3, 7, 8]) expect(mapPropellerCampaignStatus(code, 0)).toBe("paused");
    expect(mapPropellerCampaignStatus(6, 1)).toBe("paused");
    expect(mapPropellerCampaignStatus("6", 1)).toBe("paused");
    expect(mapPropellerCampaignStatus(4, 0)).toBeNull();
    expect(mapPropellerCampaignStatus(5, 0)).toBeNull();
    expect(mapPropellerCampaignStatus(9, 0)).toBeNull();
    expect(mapPropellerCampaignStatus(null, 0)).toBeNull();
  });

  it("refuses network writes and non-status reads", () => {
    expect(() => assertNetworkReadOnly("https://ssp-api.propellerads.com/v5/adv/campaigns/123", "GET")).not.toThrow();
    expect(() => assertNetworkReadOnly("https://adcash.myadcash.com/client-api/v1/campaigns/123", "GET")).not.toThrow();
    expect(() => assertNetworkReadOnly(ADCASH_CLIENT_TOKEN_URL, "POST")).not.toThrow();
    expect(() => assertNetworkReadOnly("https://ssp-api.propellerads.com/v5/adv/campaigns/play", "PUT")).toThrow();
    expect(() => assertNetworkReadOnly("https://ssp-api.propellerads.com/v5/adv/campaigns/stop", "PUT")).toThrow();
    expect(() => assertNetworkReadOnly("https://ssp-api.propellerads.com/v5/adv/campaigns/archive", "POST")).toThrow();
    expect(() => assertNetworkReadOnly("https://adcash.myadcash.com/client-api/v1/campaigns/1/budget", "POST")).toThrow();
    expect(() => assertNetworkReadOnly("https://adcash.myadcash.com/client-api/v1/campaigns/1/payouts", "PATCH")).toThrow();
    expect(() => assertNetworkReadOnly("https://adcash.myadcash.com/api/v2/advertisers/reports", "GET")).toThrow();
    expect(() => assertNetworkReadOnly("https://ssp-api.propellerads.com/v5/adv/statistics", "GET")).toThrow();
  });

  it("registers the daily cron on its own schedule in both wrangler trigger lists", () => {
    expect(CRON_JOBS[STATUS_SYNC_CRON]?.map((job) => job.name)).toEqual(["status-sync"]);
    expect(CRON_JOBS["17 * * * *"]?.some((job) => job.name === "status-sync")).toBe(false);
    const lists = [...wranglerToml.matchAll(/crons = \[([^\]]+)\]/g)].map((match) => match[1]);
    expect(lists).toHaveLength(2);
    for (const list of lists) expect(list).toContain(`"${STATUS_SYNC_CRON}"`);
  });

  it("stores the Adcash Client API token encrypted and never returns it", async () => {
    const { source } = await sourceCampaign("adcash", "Adcash token");
    const token = "long-lived-client-token";
    const saved = await api<{ settings: { has_status_api_key: boolean; has_api_key: boolean } }>(
      "PUT",
      `/api/sources/${source.id}/settings`,
      { api_provider: "adcash", api_key: "reporting-token", status_api_key: token },
    );
    expect(saved.settings.has_status_api_key).toBe(true);
    expect(saved.settings.has_api_key).toBe(true);
    expect(JSON.stringify(saved)).not.toContain(token);
    const kept = await api<{ settings: { has_status_api_key: boolean } }>(
      "PUT",
      `/api/sources/${source.id}/settings`,
      { api_provider: "adcash" },
    );
    expect(kept.settings.has_status_api_key).toBe(true);
    const cleared = await api<{ settings: { has_status_api_key: boolean; has_api_key: boolean } }>(
      "PUT",
      `/api/sources/${source.id}/settings`,
      { status_api_key: null },
    );
    expect(cleared.settings.has_status_api_key).toBe(false);
    expect(cleared.settings.has_api_key).toBe(true);
    const form: SpendingApiForm = {
      busy: false,
      provider: "adcash",
      savedProvider: "adcash",
      apiKey: "",
      hasStoredKey: false,
      statusApiKey: " client-token ",
      linkedCampaigns: 0,
    };
    expect(spendingApiCanSave(form)).toBe(true);
  });

  it("pauses a linked PropellerAds campaign and leaves an unlinked one active", async () => {
    await resetCursor();
    const { source, program } = await sourceCampaign("propellerads", "YesPlay DSK");
    const unlinked = await api<{ program: { id: string; campaign_key: string } }>(
      "POST",
      "/api/programs",
      { name: "Unlinked", destination_url: MERCHANT, traffic_source_id: source.id },
      201,
    );
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await link(source.id, program.id, "459729070");
    const { calls, fetchFn } = network((call) => {
      const id = call.url.split("/").pop();
      return { id: Number(id), status: id === "459729070" ? 8 : 6, is_archived: 0, name: "ZA_DSK_2" };
    });
    const result = await syncCampaignStatuses(env, { fetchFn, pageSize: 200 });
    expect(result.queries_used).toBeLessThanOrEqual(STATUS_SYNC_QUERY_BUDGET);
    expect(result.failed).toBe(0);
    expect(await programStatus(program.id)).toBe("paused");
    expect(await programStatus(unlinked.program.id)).toBe("active");
    expect(calls.some((call) => call.url.endsWith("/459729070"))).toBe(true);
    expect(calls.every((call) => call.method === "GET")).toBe(true);
    expect(calls.every((call) => call.authorization === "Bearer propeller-token")).toBe(true);
    expectReadOnly(calls);
    const paused = await SELF.fetch(`http://localhost/c/${program.campaign_key}`, {
      redirect: "manual",
      headers: BROWSER_HEADERS,
    });
    expect(paused.status).toBe(404);
    const open = await SELF.fetch(`http://localhost/c/${unlinked.program.campaign_key}`, {
      redirect: "manual",
      headers: BROWSER_HEADERS,
    });
    expect(open.status).toBe(302);
  });

  it("lets a later read make the network the source of truth after a manual change", async () => {
    await resetCursor();
    const { source, program } = await sourceCampaign("propellerads", "Manual then network");
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await link(source.id, program.id, "459729071");
    await api("PATCH", `/api/programs/${program.id}`, { status: "paused" });
    expect(await programStatus(program.id)).toBe("paused");
    const { calls, fetchFn } = network(() => ({ status: 6, is_archived: 0 }));
    await syncCampaignStatuses(env, { fetchFn, pageSize: 200 });
    expect(await programStatus(program.id)).toBe("active");
    expectReadOnly(calls);
  });

  it("leaves a campaign unchanged when PropellerAds status is unknown or the call fails", async () => {
    await resetCursor();
    const unknown = await sourceCampaign("propellerads", "Unknown status");
    const failed = await sourceCampaign("propellerads", "Failed status");
    await api("PUT", `/api/sources/${unknown.source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await api("PUT", `/api/sources/${failed.source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await link(unknown.source.id, unknown.program.id, "459729080");
    await link(failed.source.id, failed.program.id, "459729081");
    await api("PATCH", `/api/programs/${unknown.program.id}`, { status: "paused" });
    const { calls, fetchFn } = network((call) => {
      const id = call.url.split("/").pop();
      if (id === "459729081") return new Response("no", { status: 500 });
      if (id === "459729080") return { status: 9, is_archived: 0 };
      return { status: 6, is_archived: 0 };
    });
    const result = await syncCampaignStatuses(env, { fetchFn, pageSize: 200 });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await programStatus(unknown.program.id)).toBe("paused");
    expect(await programStatus(failed.program.id)).toBe("active");
    expectReadOnly(calls);
  });

  it("does not archive a Capve campaign when the network campaign is archived", async () => {
    await resetCursor();
    const { source, program } = await sourceCampaign("propellerads", "Archived network");
    await api("PUT", `/api/sources/${source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await link(source.id, program.id, "459729082");
    await env.DB.prepare("UPDATE programs SET status = 'archived' WHERE id = ?").bind(program.id).run();
    const { calls, fetchFn } = network(() => ({ status: 6, is_archived: 1 }));
    await syncCampaignStatuses(env, { fetchFn, pageSize: 200 });
    expect(await programStatus(program.id)).toBe("archived");
    expect(calls.some((call) => call.url.endsWith("/459729082"))).toBe(false);
  });

  it("reads Adcash status with the Client API token and ignores a reporting-only source", async () => {
    await resetCursor();
    const linked = await sourceCampaign("adcash", "Adcash linked");
    const reportingOnly = await sourceCampaign("adcash", "Adcash reporting only");
    await api("PUT", `/api/sources/${linked.source.id}/settings`, {
      api_provider: "adcash",
      api_key: "reporting-token",
      status_api_key: "client-token",
    });
    await api("PUT", `/api/sources/${reportingOnly.source.id}/settings`, {
      api_provider: "adcash",
      api_key: "reporting-token",
    });
    await link(linked.source.id, linked.program.id, "459729070");
    await link(reportingOnly.source.id, reportingOnly.program.id, "459729099");
    const { calls, fetchFn } = network((call) => {
      if (call.method === "POST") {
        expect(call.body).toBe(JSON.stringify({ api_token: "client-token" }));
        return { data: { access_token: "short-lived-access", token_type: "Bearer", expires_in: 900 } };
      }
      expect(call.authorization).toBe("Bearer short-lived-access");
      return { data: { id: 459729070, status: "PAUSED", name: "ZA_DSK_2" } };
    });
    await syncCampaignStatuses(env, { fetchFn, pageSize: 200 });
    expect(await programStatus(linked.program.id)).toBe("paused");
    expect(await programStatus(reportingOnly.program.id)).toBe("active");
    expect(calls.some((call) => call.url.includes("459729099"))).toBe(false);
    expect(calls.some((call) => call.url === "https://adcash.myadcash.com/api/v2/advertisers/reports")).toBe(false);
    expectReadOnly(calls);
  });

  it("keeps going when the Adcash token exchange fails", async () => {
    await resetCursor();
    const { source, program } = await sourceCampaign("adcash", "Adcash exchange fails");
    await api("PUT", `/api/sources/${source.id}/settings`, {
      api_provider: "adcash",
      status_api_key: "client-token",
    });
    await link(source.id, program.id, "459729083");
    const { calls, fetchFn } = network((call) => {
      if (call.method === "POST") return new Response("unauthorized", { status: 401 });
      throw new Error("campaign read after a failed exchange");
    });
    const result = await syncCampaignStatuses(env, { fetchFn, pageSize: 200 });
    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await programStatus(program.id)).toBe("active");
    expect(calls.every((call) => call.method === "POST")).toBe(true);
    expectReadOnly(calls);
  });

  it("leaves a non-numeric link and a disagreed pair unchanged", async () => {
    await resetCursor();
    const odd = await sourceCampaign("propellerads", "Non numeric");
    const split = await sourceCampaign("propellerads", "Two links");
    await api("PUT", `/api/sources/${odd.source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await api("PUT", `/api/sources/${split.source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await link(odd.source.id, odd.program.id, "ZA_DSK_2");
    await link(split.source.id, split.program.id, "459729084");
    await link(split.source.id, split.program.id, "459729085");
    const { calls, fetchFn } = network((call) => {
      const id = call.url.split("/").pop();
      return { status: id === "459729084" ? 8 : 6, is_archived: 0 };
    });
    await syncCampaignStatuses(env, { fetchFn, pageSize: 200 });
    expect(await programStatus(odd.program.id)).toBe("active");
    expect(await programStatus(split.program.id)).toBe("active");
    expect(calls.some((call) => call.url.includes("ZA_DSK_2"))).toBe(false);
    expectReadOnly(calls);
  });

  it("continues on the next run when the page is full and stays within the D1 budget", async () => {
    await resetCursor();
    const first = await sourceCampaign("propellerads", "Page one");
    const second = await sourceCampaign("propellerads", "Page two");
    await api("PUT", `/api/sources/${first.source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await api("PUT", `/api/sources/${second.source.id}/settings`, { api_provider: "propellerads", api_key: "propeller-token" });
    await link(first.source.id, first.program.id, "459729090");
    await link(second.source.id, second.program.id, "459729091");
    const { calls, fetchFn } = network(() => ({ status: 7, is_archived: 0 }));
    const page = await syncCampaignStatuses(env, { fetchFn, pageSize: 1 });
    expect(page.queries_used).toBeLessThanOrEqual(STATUS_SYNC_QUERY_BUDGET);
    expect(page.updated).toBe(1);
    const paused = [await programStatus(first.program.id), await programStatus(second.program.id)].filter((status) => status === "paused");
    expect(paused).toHaveLength(1);
    const next = await syncCampaignStatuses(env, { fetchFn, pageSize: 1 });
    expect(next.updated).toBe(1);
    expect(await programStatus(first.program.id)).toBe("paused");
    expect(await programStatus(second.program.id)).toBe("paused");
    expectReadOnly(calls);
  });
});
