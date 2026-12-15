import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
  brandIdFromCampaignName,
  brandIdFromOffer,
  brandIdFromUrls,
  brandMatchKey,
  hostLabels,
  inferCampaignBrandId,
} from "../worker/lib/campaign-brand";
import { BROWSER_HEADERS, registerTestUser } from "./helpers";
import { initSql } from "./schema";

describe("campaign brand inference", () => {
  it("matches brand names in affiliate hosts", () => {
    expect(hostLabels("https://record.betsson.co/land?x=1")).toEqual(["record", "betsson", "co"]);
    expect(brandMatchKey("Betsson")).toBe("betsson");
    expect(
      brandIdFromUrls(["https://record.betsson.co/offer"], [
        { id: "brd_bet", name: "Betsson" },
        { id: "brd_ink", name: "Inkabet" },
      ]),
    ).toBe("brd_bet");
    expect(
      brandIdFromUrls(
        ["https://record.betsson.co/a", "https://go.inkabet.pe/b"],
        [
          { id: "brd_bet", name: "Betsson" },
          { id: "brd_ink", name: "Inkabet" },
        ],
      ),
    ).toBeNull();
  });

  it("matches a campaign name prefix and prefers the longest brand", () => {
    const brands = [
      { id: "brd_bet", name: "Betsson" },
      { id: "brd_bet_casino", name: "Betsson Casino" },
    ];
    expect(brandIdFromCampaignName("Betsson Casino DE Prop", brands)).toBe("brd_bet_casino");
    expect(brandIdFromCampaignName("Betsson-DE", brands)).toBe("brd_bet");
    expect(brandIdFromCampaignName("BetssonX", brands)).toBeNull();
  });

  it("uses the offer brand before URL or name", () => {
    const brands = [{ id: "brd_bet", name: "Betsson" }];
    const offers = [
      { id: "ofr_1", brand_id: "brd_ink", url: "https://network.example/token1" },
    ];
    expect(
      inferCampaignBrandId(
        {
          name: "Betsson Push",
          offer_id: "ofr_1",
          offer_locked: 1,
          destination_url: "https://record.betsson.co/x",
          urls: [],
        },
        brands,
        offers,
      ),
    ).toBe("brd_ink");
    expect(
      brandIdFromOffer(
        { offer_id: null, offer_locked: 0, destination_url: "https://network.example/token1" },
        offers,
      ),
    ).toBe("brd_ink");
  });
});

describe("campaign brand API", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  });

  async function auth() {
    return registerTestUser(`brand-${crypto.randomUUID()}@example.com`);
  }

  async function createBrand(headers: Record<string, string>, name: string) {
    const res = await SELF.fetch("http://localhost/api/entities/brands", {
      method: "POST",
      headers: { ...headers, ...BROWSER_HEADERS },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    return (await res.json<{ brand: { id: string; name: string } }>()).brand;
  }

  it("auto-links from offer, host, and name; never overwrites a locked brand", async () => {
    const { authHeaders } = await auth();
    const betsson = await createBrand(authHeaders, "Betsson");
    const inkabet = await createBrand(authHeaders, "Inkabet");

    const offerRes = await SELF.fetch("http://localhost/api/entities/offers", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        name: "Inkabet CPA",
        url: "https://network.example/inka99",
        brand_id: inkabet.id,
      }),
    });
    expect(offerRes.status).toBe(201);
    const offer = (await offerRes.json<{ offer: { id: string } }>()).offer;

    const fromOffer = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        name: "Random Push",
        destination_url: "https://network.example/inka99?sub={click_id}",
      }),
    });
    expect(fromOffer.status).toBe(201);
    const offerProgram = (await fromOffer.json<{ program: { id: string; brand_id: string | null; brand_name: string | null } }>()).program;
    expect(offerProgram.brand_id).toBe(inkabet.id);
    expect(offerProgram.brand_name).toBe("Inkabet");

    const fromHost = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        name: "Host only",
        destination_url: "https://record.betsson.co/land?cid={click_id}",
      }),
    });
    expect(fromHost.status).toBe(201);
    const hostProgram = (await fromHost.json<{ program: { id: string; brand_id: string | null } }>()).program;
    expect(hostProgram.brand_id).toBe(betsson.id);

    const fromName = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({ name: "Betsson — FB" }),
    });
    expect(fromName.status).toBe(201);
    const nameProgram = (await fromName.json<{ program: { id: string; brand_id: string | null } }>()).program;
    expect(nameProgram.brand_id).toBe(betsson.id);

    const locked = await SELF.fetch(`http://localhost/api/programs/${nameProgram.id}`, {
      method: "PATCH",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({ brand_id: inkabet.id, brand_locked: 1 }),
    });
    expect(locked.status).toBe(200);
    expect((await locked.json<{ program: { brand_id: string; brand_locked: number } }>()).program).toMatchObject({
      brand_id: inkabet.id,
      brand_locked: 1,
    });

    const rename = await SELF.fetch(`http://localhost/api/programs/${nameProgram.id}`, {
      method: "PATCH",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({ name: "Betsson — FB renamed", destination_url: "https://record.betsson.co/x" }),
    });
    expect(rename.status).toBe(200);
    expect((await rename.json<{ program: { brand_id: string; brand_locked: number } }>()).program).toMatchObject({
      brand_id: inkabet.id,
      brand_locked: 1,
    });

    // Creating with an explicit offer still links; offer id without lock is treated as locked choice.
    const withOffer = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        name: "Explicit offer",
        offer_id: offer.id,
        offer_locked: 1,
      }),
    });
    expect(withOffer.status).toBe(201);
    expect((await withOffer.json<{ program: { brand_id: string | null } }>()).program.brand_id).toBe(inkabet.id);
  });

  it("locks a brand chosen on create and skips auto-link", async () => {
    const { authHeaders } = await auth();
    const betsson = await createBrand(authHeaders, "Betsson");
    const inkabet = await createBrand(authHeaders, "Inkabet");

    const created = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        name: "Betsson locked create",
        destination_url: "https://go.inkabet.pe/land",
        brand_id: betsson.id,
        brand_locked: 1,
      }),
    });
    const body = await created.json<{
      program?: { brand_id: string | null; brand_locked: number; brand_name: string | null };
      error?: string;
    }>();
    expect(created.status, JSON.stringify(body)).toBe(201);
    expect(body.program).toMatchObject({
      brand_id: betsson.id,
      brand_locked: 1,
      brand_name: "Betsson",
    });
    // Host would otherwise suggest Inkabet; locked Betsson must stay.
    expect(body.program?.brand_id).not.toBe(inkabet.id);
  });

  it("links and unlinks campaigns on a brand with a locked brand_id", async () => {
    const { authHeaders } = await auth();
    const betsson = await createBrand(authHeaders, "Betsson");
    const offerRes = await SELF.fetch("http://localhost/api/entities/offers", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        name: "Betsson offer",
        url: "https://network.example/bets99",
        brand_id: betsson.id,
      }),
    });
    expect(offerRes.status).toBe(201);
    const offer = (await offerRes.json<{ offer: { id: string } }>()).offer;

    const created = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({ name: "Unbranded push" }),
    });
    expect(created.status).toBe(201);
    const program = (await created.json<{ program: { id: string } }>()).program;

    const linked = await SELF.fetch(`http://localhost/api/programs/${program.id}`, {
      method: "PATCH",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        brand_id: betsson.id,
        brand_locked: 1,
        offer_id: offer.id,
        offer_locked: 1,
      }),
    });
    expect(linked.status).toBe(200);
    expect((await linked.json<{ program: { brand_id: string; brand_locked: number; offer_id: string } }>()).program).toMatchObject({
      brand_id: betsson.id,
      brand_locked: 1,
      offer_id: offer.id,
    });

    const unlinked = await SELF.fetch(`http://localhost/api/programs/${program.id}`, {
      method: "PATCH",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({ brand_id: null, brand_locked: 1 }),
    });
    expect(unlinked.status).toBe(200);
    const after = (await unlinked.json<{ program: { brand_id: string | null; brand_locked: number } }>()).program;
    expect(after.brand_id).toBeNull();
    expect(after.brand_locked).toBe(1);

    // Auto-link stays off after an explicit unlink even when the offer still matches.
    const renamed = await SELF.fetch(`http://localhost/api/programs/${program.id}`, {
      method: "PATCH",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({ name: "Betsson should not relink" }),
    });
    expect(renamed.status).toBe(200);
    expect((await renamed.json<{ program: { brand_id: string | null; brand_locked: number } }>()).program).toMatchObject({
      brand_id: null,
      brand_locked: 1,
    });
  });

  it("links from a creative destination host on create", async () => {
    const { authHeaders } = await auth();
    const betsson = await createBrand(authHeaders, "Betsson");
    const created = await SELF.fetch("http://localhost/api/programs", {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({ name: "Creative host" }),
    });
    expect(created.status).toBe(201);
    const program = (await created.json<{ program: { id: string; brand_id: string | null } }>()).program;
    expect(program.brand_id).toBeNull();

    const creative = await SELF.fetch(`http://localhost/api/programs/${program.id}/creatives`, {
      method: "POST",
      headers: { ...authHeaders, ...BROWSER_HEADERS },
      body: JSON.stringify({
        name: "Landing",
        destination_url: "https://record.betsson.co/creatives/1",
      }),
    });
    expect(creative.status).toBe(201);

    const listed = await SELF.fetch("http://localhost/api/programs", {
      headers: { ...authHeaders, ...BROWSER_HEADERS },
    });
    expect(listed.status).toBe(200);
    const row = (await listed.json<{ programs: Array<{ id: string; brand_id: string | null }> }>()).programs.find(
      (item) => item.id === program.id,
    );
    expect(row?.brand_id).toBe(betsson.id);
  });
});
