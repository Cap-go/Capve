import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { registerTestUser } from "./helpers";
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

describe("campaigns list source link fields", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((s) => s.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  it("returns linked external ids and provider in one list response without secrets", async () => {
    const { traffic_source: adcash } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/sources/from-template",
      { template_id: "adcash", name: "Adcash links" },
      201,
    );
    await api("PUT", `/api/sources/${adcash.id}/settings`, {
      api_provider: "adcash",
      api_key: `reporting-${crypto.randomUUID()}`,
    });

    const { traffic_source: custom } = await api<{ traffic_source: { id: string } }>(
      "POST",
      "/api/entities/traffic-sources",
      { name: "No API source", cost_type: "cpc", default_cost_cents: 1 },
      201,
    );

    const { program: linked } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "Linked Adcash campaign", destination_url: MERCHANT, traffic_source_id: adcash.id },
      201,
    );
    const { program: unlinked } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "Unlinked Adcash campaign", destination_url: MERCHANT, traffic_source_id: adcash.id },
      201,
    );
    const { program: noApi } = await api<{ program: { id: string } }>(
      "POST",
      "/api/programs",
      { name: "Custom source campaign", destination_url: MERCHANT, traffic_source_id: custom.id },
      201,
    );

    await api(
      "POST",
      `/api/sources/${adcash.id}/campaign-mappings`,
      { program_id: linked.id, external_campaign_id: "459729072" },
      201,
    );
    await api(
      "POST",
      `/api/sources/${adcash.id}/campaign-mappings`,
      { program_id: linked.id, external_campaign_id: "459729099" },
      201,
    );

    const { programs } = await api<{
      programs: Array<{
        id: string;
        linked_external_campaign_ids: string[];
        source_api_provider: string | null;
        source_api_provider_name: string | null;
      }>;
    }>("GET", "/api/programs");

    const raw = JSON.stringify(programs);
    expect(raw).not.toMatch(/api_key_sealed|status_api_key_sealed|reporting-/i);

    const linkedRow = programs.find((row) => row.id === linked.id)!;
    expect(linkedRow.source_api_provider).toBe("adcash");
    expect(linkedRow.source_api_provider_name).toBe("Adcash");
    expect(linkedRow.linked_external_campaign_ids.sort()).toEqual(["459729072", "459729099"]);

    const unlinkedRow = programs.find((row) => row.id === unlinked.id)!;
    expect(unlinkedRow.source_api_provider).toBe("adcash");
    expect(unlinkedRow.linked_external_campaign_ids).toEqual([]);

    const noApiRow = programs.find((row) => row.id === noApi.id)!;
    expect(noApiRow.source_api_provider).toBeNull();
    expect(noApiRow.source_api_provider_name).toBeNull();
    expect(noApiRow.linked_external_campaign_ids).toEqual([]);
  });
});
