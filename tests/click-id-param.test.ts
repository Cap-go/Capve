import { describe, expect, it } from "vitest";
import {
  clickIdTrackingHint,
  detectAffiliateClickIdParam,
  normalizeClickIdParam,
  parseClickIdParam,
  resolveExtraClickIdParam,
  suggestClickIdParamFromUrl,
  urlHasClickIdPlaceholder,
} from "../shared/click-id-param";
import { appendAttributionParams } from "../worker/lib/routing";

describe("click-id-param helpers", () => {
  it("normalizes and validates brand click_id_param values", () => {
    expect(normalizeClickIdParam(" payload ")).toBe("payload");
    expect(normalizeClickIdParam("")).toBeNull();
    expect(normalizeClickIdParam("bad param")).toBeNull();
    expect(normalizeClickIdParam("aff_click_id")).toBe("aff_click_id");
    expect(parseClickIdParam("afp")).toEqual({ ok: true, value: "afp" });
    expect(parseClickIdParam("")).toEqual({ ok: true, value: null });
    expect(parseClickIdParam(null)).toEqual({ ok: true, value: null });
    expect(parseClickIdParam(undefined)).toEqual({ ok: true, value: undefined });
    expect(parseClickIdParam("no spaces")).toMatchObject({ ok: false });
    expect(parseClickIdParam(12)).toMatchObject({ ok: false });
  });

  it("detects Capve and source click-id placeholders", () => {
    expect(urlHasClickIdPlaceholder("https://x.test/?cid={click_id}")).toBe(true);
    expect(urlHasClickIdPlaceholder("https://x.test/?cid={clickid}")).toBe(true);
    expect(urlHasClickIdPlaceholder("https://x.test/?cid=[clickid]")).toBe(true);
    expect(urlHasClickIdPlaceholder("https://x.test/?cid=%5Bclickid%5D")).toBe(true);
    expect(urlHasClickIdPlaceholder("https://x.test/?cid=${SUBID}")).toBe(true);
    expect(urlHasClickIdPlaceholder("https://record.inkabet.pe/_abc/1/")).toBe(false);
  });

  it("auto-detects MyAffiliates record.* tracking links as payload", () => {
    const inkabet = "https://record.inkabet.pe/_4GH1L7a-oLyNh3zv6JTtXGNd7ZgqdRLk/1/";
    const betsson = "https://record.betsson.co/_TokenHere/1/";
    expect(detectAffiliateClickIdParam(inkabet)).toBe("payload");
    expect(detectAffiliateClickIdParam(betsson)).toBe("payload");
    expect(suggestClickIdParamFromUrl(inkabet)).toBe("payload");
    expect(detectAffiliateClickIdParam("https://record.example.com/not-ma")).toBeNull();
    expect(detectAffiliateClickIdParam("https://merchant.example/offer")).toBeNull();
  });

  it("resolves extra param with brand winning over auto-detect", () => {
    const ma = "https://record.inkabet.pe/_abc/1/";
    expect(resolveExtraClickIdParam(ma, null)).toBe("payload");
    expect(resolveExtraClickIdParam(ma, "afp")).toBe("afp");
    expect(resolveExtraClickIdParam(`${ma}?x={click_id}`, "payload")).toBeNull();
    expect(resolveExtraClickIdParam("https://x.test/land", null)).toBeNull();
  });

  it("builds UI hints for missing, brand, auto, and placeholder", () => {
    expect(clickIdTrackingHint("")).toBeNull();
    expect(clickIdTrackingHint("not-a-url")).toBeNull();
    expect(clickIdTrackingHint("https://x.test/a")).toEqual({ kind: "missing" });
    expect(clickIdTrackingHint("https://x.test/a", "payload")).toEqual({
      kind: "brand",
      param: "payload",
    });
    expect(
      clickIdTrackingHint("https://record.inkabet.pe/_abc/1/"),
    ).toEqual({ kind: "auto", param: "payload" });
    expect(clickIdTrackingHint("https://x.test/?cid={clickid}")).toEqual({ kind: "placeholder" });
  });
});

describe("appendAttributionParams", () => {
  const ctx = {
    velo_ref: "c_partner",
    click_id: "clk_abc",
    brand_click_id_param: null as string | null,
  };

  it("always appends velo_ref and click_id", () => {
    const url = appendAttributionParams(new URL("https://merchant.example/land"), ctx, "https://merchant.example/land");
    expect(url.searchParams.get("velo_ref")).toBe("c_partner");
    expect(url.searchParams.get("click_id")).toBe("clk_abc");
    expect(url.searchParams.get("payload")).toBeNull();
  });

  it("appends brand click_id_param when no placeholder", () => {
    const url = appendAttributionParams(
      new URL("https://merchant.example/land"),
      { ...ctx, brand_click_id_param: "payload" },
      "https://merchant.example/land",
    );
    expect(url.searchParams.get("payload")).toBe("clk_abc");
    expect(url.searchParams.get("click_id")).toBe("clk_abc");
  });

  it("auto-appends payload for MyAffiliates record links", () => {
    const raw = "https://record.inkabet.pe/_4GH1L7a-oLyNh3zv6JTtXGNd7ZgqdRLk/1/";
    const url = appendAttributionParams(new URL(raw), ctx, raw);
    expect(url.searchParams.get("payload")).toBe("clk_abc");
  });

  it("does not duplicate when the param is already present", () => {
    const raw = "https://record.inkabet.pe/_abc/1/?payload=keep";
    const url = appendAttributionParams(new URL(raw), ctx, raw);
    expect(url.searchParams.get("payload")).toBe("keep");
  });

  it("does not append brand param when a click-id placeholder was substituted", () => {
    const raw = "https://merchant.example/offer?payload={click_id}";
    const substituted = new URL("https://merchant.example/offer?payload=clk_abc");
    const url = appendAttributionParams(
      substituted,
      { ...ctx, brand_click_id_param: "payload" },
      raw,
    );
    expect(url.searchParams.getAll("payload")).toEqual(["clk_abc"]);
  });
});
