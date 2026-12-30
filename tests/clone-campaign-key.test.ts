import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { BROWSER_HEADERS, registerTestUser } from "./helpers";
import { initSql } from "./schema";
import { seedConvertedClick } from "./wae-helpers";

const MERCHANT = "https://merchant.example.com/pricing";
const OTHER = "https://other.example.com/offer";

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

describe("clone campaign key", () => {
  let authHeaders: Record<string, string>;

  beforeAll(async () => {
    const statements = initSql
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean);
    for (const statement of statements) {
      await env.DB.prepare(statement).run();
    }
    ({ authHeaders } = await registerTestUser());
  });

  async function createProgram(name: string, destination_url = MERCHANT) {
    const res = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name, destination_url }),
    });
    expect(res.status).toBe(201);
    return (
      await json<{ program: { id: string; name: string; campaign_key: string; destination_url: string | null } }>(
        res,
      )
    ).program;
  }

  it("builds campaign_key from the new clone name, not the source copy suffix", async () => {
    const source = await createProgram("Inkabet PE_AND");
    expect(source.campaign_key).toMatch(/^inkabet_pe_and_[a-z0-9]{8}$/);

    const cloneRes = await SELF.fetch(`http://localhost/api/ops/programs/${source.id}/clone`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "Betsson CO_iOS" }),
    });
    expect(cloneRes.status).toBe(201);
    const { program: cloned } = await json<{
      program: { id: string; name: string; campaign_key: string };
    }>(cloneRes);

    expect(cloned.name).toBe("Betsson CO_iOS");
    expect(cloned.campaign_key).toMatch(/^betsson_co_ios_[a-z0-9]{8}$/);
    expect(cloned.campaign_key).not.toContain("copy");
    expect(cloned.campaign_key).not.toContain("inkabet");
  });

  it("copies destination and creative names with optional overrides", async () => {
    const source = await createProgram("Inkabet PE_AND Homepage", MERCHANT);
    const creativeRes = await SELF.fetch(`http://localhost/api/campaigns/${source.id}/creatives`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Inkabet PE_AND_Homepage",
        destination_url: "https://record.inkabet.pe/lp",
      }),
    });
    expect(creativeRes.status).toBe(201);

    const cloneRes = await SELF.fetch(`http://localhost/api/ops/programs/${source.id}/clone`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "Betsson CO_iOS",
        destination_url: OTHER,
        creative_names: ["Betsson CO_iOS_Homepage"],
      }),
    });
    expect(cloneRes.status).toBe(201);
    const { program: cloned } = await json<{
      program: { id: string; destination_url: string | null };
    }>(cloneRes);
    expect(cloned.destination_url).toBe(OTHER);

    const list = await json<{ creatives: Array<{ name: string; destination_url: string }> }>(
      await SELF.fetch(`http://localhost/api/campaigns/${cloned.id}/creatives`, { headers: authHeaders }),
    );
    expect(list.creatives).toHaveLength(1);
    expect(list.creatives[0]?.name).toBe("Betsson CO_iOS_Homepage");
    expect(list.creatives[0]?.destination_url).toBe("https://record.inkabet.pe/lp");
  });

  it("regenerates campaign_key on rename when there are zero clicks", async () => {
    const program = await createProgram("Inkabet PE_AND (copy)");
    expect(program.campaign_key).toMatch(/^inkabet_pe_and_copy_[a-z0-9]{8}$/);

    const patch = await SELF.fetch(`http://localhost/api/programs/${program.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ name: "Betsson CO_iOS" }),
    });
    expect(patch.status).toBe(200);
    const { program: renamed } = await json<{ program: { name: string; campaign_key: string } }>(patch);
    expect(renamed.name).toBe("Betsson CO_iOS");
    expect(renamed.campaign_key).toMatch(/^betsson_co_ios_[a-z0-9]{8}$/);
    expect(renamed.campaign_key).not.toBe(program.campaign_key);
  });

  it("does not change campaign_key on rename after a real click", async () => {
    const program = await createProgram("Live Key Source");
    const clickRes = await SELF.fetch(`http://localhost/c/${program.campaign_key}`, {
      headers: BROWSER_HEADERS,
      redirect: "manual",
    });
    expect([301, 302, 307, 308]).toContain(clickRes.status);

    // Materialize a non-sample converted click so key locking works without depending on WAE readiness.
    const affiliate = await env.DB.prepare(
      "SELECT id FROM affiliates WHERE program_id = ? ORDER BY created_at ASC LIMIT 1",
    )
      .bind(program.id)
      .first<{ id: string }>();
    expect(affiliate?.id).toBeTruthy();
    await seedConvertedClick(env.DB, {
      id: `clk_lock_${crypto.randomUUID().slice(0, 8)}`,
      program_id: program.id,
      affiliate_id: affiliate!.id,
      created_at: Date.now(),
      is_sample: false,
      is_bot: false,
    });

    const patch = await SELF.fetch(`http://localhost/api/programs/${program.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ name: "Renamed After Clicks" }),
    });
    expect(patch.status).toBe(200);
    const { program: renamed } = await json<{ program: { name: string; campaign_key: string } }>(patch);
    expect(renamed.name).toBe("Renamed After Clicks");
    expect(renamed.campaign_key).toBe(program.campaign_key);
  });

  it("still regenerates campaign_key when only sample funnel clicks exist", async () => {
    const program = await createProgram("Sample Only");
    await SELF.fetch(`http://localhost/api/programs/${program.id}/test-funnel`, {
      method: "POST",
      headers: authHeaders,
    });

    const patch = await SELF.fetch(`http://localhost/api/programs/${program.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ name: "After Sample Funnel" }),
    });
    expect(patch.status).toBe(200);
    const { program: renamed } = await json<{ program: { campaign_key: string } }>(patch);
    expect(renamed.campaign_key).toMatch(/^after_sample_funnel_[a-z0-9]{8}$/);
    expect(renamed.campaign_key).not.toBe(program.campaign_key);
  });
});
