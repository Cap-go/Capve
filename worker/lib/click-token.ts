/**
 * Stateless HMAC-authenticated click IDs (`clk_w_...`) and `/lp/:clickId?t=...` tokens.
 *
 * Why this exists:
 * - Workers Analytics Engine is write-only from Workers and applies equitable sampling
 *   during bursts (>100 writes/s per index). Relying on WAE alone to look up a `click_id`
 *   when a conversion postback arrives could drop real conversions.
 * - Encoding the minimal attribution identity (`program_id`, `affiliate_id`, `offer_id`,
 *   `created_at`, `is_bot`) into a compact ~54-65 char `clk_w_...` ID signed with HMAC-SHA256
 *   guarantees 100% conversion attribution reliability with ZERO D1 writes on the click hot path.
 */

import type { Env } from "../types";

export const SIGNED_CLICK_PREFIX = "clk_w_";
const PREFIX_SIGNED_CLICK = SIGNED_CLICK_PREFIX;
const HEX_ID_RE = /^(prg|aff|off)_([0-9a-f]{16})$/;
/** Safe URL length budget well under Cloudflare Workers' 16 KB URL limit. */
export const MAX_LP_URL_BYTES = 12_000;
const MAX_LP_TOKEN_CHARS = 8_192;

/** Returns the active signing secret for new signed click IDs and LP tokens. */
export function getClickSigningSecret(env: Pick<Env, "AUTH_SECRET" | "CLICK_SIGNING_SECRET">): string | null {
  const dedicated = env.CLICK_SIGNING_SECRET?.trim();
  if (dedicated) return dedicated;
  const auth = env.AUTH_SECRET?.trim();
  return auth || null;
}

/**
 * Returns all valid verification secrets (current + retired rotation keys + AUTH_SECRET fallback),
 * deduplicated and trimmed, so outstanding click IDs remain valid across secret rotations.
 */
export function getClickVerifySecrets(
  env: Pick<Env, "AUTH_SECRET" | "CLICK_SIGNING_SECRET" | "CLICK_SIGNING_PREVIOUS_SECRETS">,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw?: string | null) => {
    const trimmed = raw?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  };
  add(env.CLICK_SIGNING_SECRET);
  if (env.CLICK_SIGNING_PREVIOUS_SECRETS) {
    for (const part of env.CLICK_SIGNING_PREVIOUS_SECRETS.split(",")) {
      add(part);
    }
  }
  add(env.AUTH_SECRET);
  return out;
}

function normalizeSecrets(secret: string | readonly string[]): string[] {
  if (typeof secret === "string") {
    const trimmed = secret.trim();
    return trimmed ? [trimmed] : [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const s of secret) {
    const trimmed = s.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export type SignedClickPayload = {
  program_id: string;
  affiliate_id: string;
  offer_id: string | null;
  created_at: number; // Unix ms
  is_bot: boolean;
};

export type SignedLpPayload = {
  id: string;
  program_id: string;
  affiliate_id: string;
  affiliate_code: string;
  campaign_key: string | null;
  path_id: string | null;
  lander_id: string | null;
  offer_id: string;
  /** Cached offer URL; may be null when omitted to keep LP URLs under the Workers URL limit. */
  offer_url: string | null;
  traffic_source_id?: string | null;
  creative_id?: string | null;
  country: string | null;
  packed_geo?: string | null;
  ip?: string | null;
  user_agent?: string | null;
  region?: string | null;
  asn?: number | null;
  device_type?: string | null;
  os?: string | null;
  browser?: string | null;
  external_id: string | null;
  subs: Record<string, string | null>;
  is_bot: boolean;
  is_unique?: boolean;
  created_at: number;
};

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlToBytes(input: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) return null;
  const padded = input + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(padded.replace(/-/g, "+").replace(/_/g, "/"));
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    // Reject non-canonical trailing padding bits so no two distinct strings decode identically.
    if (bytesToBase64Url(out) !== input) return null;
    return out;
  } catch {
    return null;
  }
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

async function hmacSha256(secret: string, domain: string, data: Uint8Array): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(`${domain}:${secret}`),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, data as BufferSource);
  return new Uint8Array(sig);
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function isSignedClickId(clickId: string): boolean {
  return clickId.startsWith(PREFIX_SIGNED_CLICK);
}

/**
 * Generates a compact, URL-safe, HMAC-signed click ID (`clk_w_...`, ~54-65 chars for standard IDs).
 * Fits comfortably inside every affiliate network's subid/clickid parameter limit.
 */
export async function makeSignedClickId(secret: string, payload: SignedClickPayload): Promise<string> {
  const tsSec = Math.max(0, Math.floor(payload.created_at / 1000));
  const nonce = crypto.getRandomValues(new Uint8Array(6));
  const prgMatch = HEX_ID_RE.exec(payload.program_id);
  const affMatch = HEX_ID_RE.exec(payload.affiliate_id);
  const offMatch = payload.offer_id ? HEX_ID_RE.exec(payload.offer_id) : null;

  let body: Uint8Array;
  if (
    prgMatch?.[1] === "prg" &&
    affMatch?.[1] === "aff" &&
    (!payload.offer_id || offMatch?.[1] === "off")
  ) {
    const hasOffer = Boolean(offMatch);
    const flags = (payload.is_bot ? 1 : 0) | (hasOffer ? 2 : 0);
    body = new Uint8Array(1 + 1 + 4 + 6 + 8 + 8 + (hasOffer ? 8 : 0));
    body[0] = 0x02;
    body[1] = flags;
    const view = new DataView(body.buffer);
    view.setUint32(2, tsSec >>> 0, false);
    body.set(nonce, 6);
    body.set(hexToBytes(prgMatch[2]), 12);
    body.set(hexToBytes(affMatch[2]), 20);
    if (offMatch) body.set(hexToBytes(offMatch[2]), 28);
  } else {
    const jsonBytes = new TextEncoder().encode(
      JSON.stringify({
        p: payload.program_id,
        a: payload.affiliate_id,
        ...(payload.offer_id ? { o: payload.offer_id } : {}),
        t: tsSec,
        ...(payload.is_bot ? { b: 1 } : {}),
        n: bytesToHex(nonce),
      }),
    );
    body = new Uint8Array(1 + jsonBytes.length);
    body[0] = 0x03;
    body.set(jsonBytes, 1);
  }

  const mac = (await hmacSha256(secret, "capve:click-id:v2", body)).subarray(0, 8);
  const combined = new Uint8Array(body.length + mac.length);
  combined.set(body, 0);
  combined.set(mac, body.length);
  return `${PREFIX_SIGNED_CLICK}${bytesToBase64Url(combined)}`;
}

/** Verifies an HMAC-signed `clk_w_...` ID against one or more secrets and returns its embedded attribution payload, or null if invalid. */
export async function verifySignedClickId(
  secret: string | readonly string[],
  clickId: string,
): Promise<SignedClickPayload | null> {
  if (!isSignedClickId(clickId)) return null;
  const secrets = normalizeSecrets(secret);
  if (secrets.length === 0) return null;
  const raw = base64UrlToBytes(clickId.slice(PREFIX_SIGNED_CLICK.length));
  if (!raw || raw.length < 12) return null;
  const body = raw.subarray(0, raw.length - 8);
  const mac = raw.subarray(raw.length - 8);
  let matched = false;
  for (const candidate of secrets) {
    const expected = (await hmacSha256(candidate, "capve:click-id:v2", body)).subarray(0, 8);
    if (timingSafeEqual(mac, expected)) {
      matched = true;
      break;
    }
  }
  if (!matched) return null;

  const version = body[0];
  if (version === 0x02) {
    if (body.length < 28) return null;
    const flags = body[1];
    const isBot = (flags & 1) !== 0;
    const hasOffer = (flags & 2) !== 0;
    if (body.length !== (hasOffer ? 36 : 28)) return null;
    const tsSec = new DataView(body.buffer, body.byteOffset, body.byteLength).getUint32(2, false);
    const programId = `prg_${bytesToHex(body.subarray(12, 20))}`;
    const affiliateId = `aff_${bytesToHex(body.subarray(20, 28))}`;
    const offerId = hasOffer ? `off_${bytesToHex(body.subarray(28, 36))}` : null;
    return {
      program_id: programId,
      affiliate_id: affiliateId,
      offer_id: offerId,
      created_at: tsSec * 1000,
      is_bot: isBot,
    };
  }
  if (version === 0x03) {
    try {
      const parsed = JSON.parse(new TextDecoder().decode(body.subarray(1))) as {
        p?: string;
        a?: string;
        o?: string;
        t?: number;
        b?: number;
      };
      if (!parsed.p || !parsed.a || typeof parsed.t !== "number") return null;
      return {
        program_id: parsed.p,
        affiliate_id: parsed.a,
        offer_id: parsed.o ?? null,
        created_at: parsed.t * 1000,
        is_bot: parsed.b === 1,
      };
    } catch {
      return null;
    }
  }
  return null;
}

// Signing alone would expose the visitor's IP and user agent in the landing URL.
async function lpEncryptionKey(secret: string) {
  const key = await hmacSha256(secret, "capve:lp-encryption:v1", new Uint8Array());
  return crypto.subtle.importKey("raw", new Uint8Array(key), "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Signs a compact `/lp/:clickId?t=...` token so LP clicks resolve with zero D1 writes. */
export async function signLpToken(secret: string, payload: SignedLpPayload): Promise<string> {
  const buildCompact = (includeOfferUrl: boolean): Record<string, unknown> => {
    const compact: Record<string, unknown> = {
      id: payload.id,
      p: payload.program_id,
      a: payload.affiliate_id,
      ac: payload.affiliate_code,
      o: payload.offer_id,
      ts: Math.max(0, Math.trunc(payload.created_at)),
    };
    if (includeOfferUrl && payload.offer_url) compact.ou = payload.offer_url;
    if (payload.campaign_key) compact.ck = payload.campaign_key;
    if (payload.path_id) compact.pa = payload.path_id;
    if (payload.lander_id) compact.l = payload.lander_id;
    if (payload.traffic_source_id) compact.ts_id = payload.traffic_source_id;
    if (payload.creative_id) compact.cr = payload.creative_id;
    if (payload.ip) compact.ip = payload.ip;
    if (payload.user_agent) compact.ua = payload.user_agent.slice(0, 512);
    if (payload.country) compact.c = payload.country;
    if (payload.packed_geo) compact.geo = payload.packed_geo;
    else if (payload.region) compact.rg = payload.region;
    if (typeof payload.asn === "number" && Number.isFinite(payload.asn) && payload.asn > 0) {
      compact.as = Math.trunc(payload.asn);
    }
    if (payload.device_type) compact.dt = payload.device_type;
    if (payload.os) compact.os = payload.os;
    if (payload.browser) compact.br = payload.browser;
    if (payload.external_id) compact.x = payload.external_id;
    if (payload.is_bot) compact.b = 1;
    if (payload.is_unique === false) compact.u = 0;
    const nonEmptySubs: Record<string, string> = {};
    for (const [k, v] of Object.entries(payload.subs)) {
      if (v) nonEmptySubs[k] = v;
    }
    if (Object.keys(nonEmptySubs).length > 0) compact.s = nonEmptySubs;
    return compact;
  };

  let body = new TextEncoder().encode(JSON.stringify(buildCompact(true)));
  if (Math.ceil((body.length * 4) / 3) > MAX_LP_TOKEN_CHARS) {
    // Omit offer_url first (the LP handler resolves the current offer URL by offer_id from D1).
    body = new TextEncoder().encode(JSON.stringify(buildCompact(false)));
  }
  if (Math.ceil((body.length * 4) / 3) > MAX_LP_TOKEN_CHARS) {
    // Authenticate compressed bytes before decoding. Never discard routing macros.
    const stream = new Blob([body]).stream().pipeThrough(new CompressionStream("gzip"));
    const compressed = new Uint8Array(await new Response(stream).arrayBuffer());
    if (compressed.length < body.length) body = compressed;
  }
  if (payload.ip || payload.user_agent) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await lpEncryptionKey(secret), body);
    body = new Uint8Array([1, ...iv, ...new Uint8Array(encrypted)]);
  }
  const mac = (await hmacSha256(secret, "capve:lp-token:v1", body)).subarray(0, 16);
  return `${bytesToBase64Url(body)}.${bytesToBase64Url(mac)}`;
}

/** Verifies a `/lp/:clickId?t=...` token against one or more secrets and ensures it belongs to `expectedClickId`. */
export async function verifyLpToken(
  secret: string | readonly string[],
  token: string,
  expectedClickId: string,
): Promise<SignedLpPayload | null> {
  const secrets = normalizeSecrets(secret);
  if (secrets.length === 0) return null;
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const body = base64UrlToBytes(token.slice(0, dot));
  const mac = base64UrlToBytes(token.slice(dot + 1));
  if (!body || !mac || mac.length !== 16) return null;
  let matched: string | undefined;
  for (const candidate of secrets) {
    const expected = (await hmacSha256(candidate, "capve:lp-token:v1", body)).subarray(0, 16);
    if (timingSafeEqual(mac, expected)) {
      matched = candidate;
      break;
    }
  }
  if (!matched) return null;

  try {
    const plain = body[0] === 1
      ? new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: body.slice(1, 13) },
          await lpEncryptionKey(matched), body.slice(13)))
      : body;
    const json = plain[0] === 0x1f
      ? await new Response(new Blob([new Uint8Array(plain)]).stream().pipeThrough(new DecompressionStream("gzip"))).text()
      : new TextDecoder().decode(plain);
    const parsed = JSON.parse(json) as {
      id?: string;
      p?: string;
      a?: string;
      ac?: string;
      ck?: string;
      pa?: string;
      l?: string;
      o?: string;
      ou?: string;
      ts_id?: string;
      cr?: string;
      c?: string;
      geo?: string;
      ip?: string;
      ua?: string;
      rg?: string;
      as?: number;
      dt?: string;
      os?: string;
      br?: string;
      x?: string;
      s?: Record<string, string>;
      b?: number;
      u?: number;
      ts?: number;
    };
    if (!parsed.id || parsed.id !== expectedClickId || !parsed.p || !parsed.a || !parsed.ac || !parsed.o) {
      return null;
    }
    const rawTs = parsed.ts ?? 0;
    const createdAt = rawTs >= 1e12 ? rawTs : rawTs * 1000;
    return {
      id: parsed.id,
      program_id: parsed.p,
      affiliate_id: parsed.a,
      affiliate_code: parsed.ac,
      campaign_key: parsed.ck ?? null,
      path_id: parsed.pa ?? null,
      lander_id: parsed.l ?? null,
      offer_id: parsed.o,
      offer_url: parsed.ou ?? null,
      traffic_source_id: parsed.ts_id ?? null,
      creative_id: parsed.cr ?? null,
      country: parsed.c ?? null,
      ip: parsed.ip ?? null,
      user_agent: parsed.ua ?? null,
      packed_geo: parsed.geo ?? null,
      region: parsed.rg ?? null, // Legacy region-only tokens
      asn:
        typeof parsed.as === "number" && Number.isFinite(parsed.as) && parsed.as > 0
          ? Math.trunc(parsed.as)
          : null,
      device_type: parsed.dt ?? null,
      os: parsed.os ?? null,
      browser: parsed.br ?? null,
      external_id: parsed.x ?? null,
      subs: parsed.s ?? {},
      is_bot: parsed.b === 1,
      is_unique: parsed.u !== 0,
      created_at: createdAt,
    };
  } catch {
    return null;
  }
}

/** Per-campaign 24h uniqueness cookie helpers (zero D1 reads in WAE hot path). */
export function uniqueCookieName(programId: string): string {
  const clean = programId.replace(/[^A-Za-z0-9]/g, "").slice(-12);
  return `velo_u_${clean}`;
}

export function hasUniqueCookie(cookieHeader: string | null, programId: string): boolean {
  if (!cookieHeader) return false;
  const name = `${uniqueCookieName(programId)}=`;
  for (const part of cookieHeader.split(";")) {
    if (part.trim().startsWith(name)) return true;
  }
  return false;
}

export function uniqueCookieHeader(programId: string, secure: boolean): string {
  return `${uniqueCookieName(programId)}=1; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

const LP_DEDUPE_COOKIE = "velo_lp";
const MAX_LP_DEDUPE_IDS = 20;

function lpClickTag(clickId: string): string {
  return clickId.replace(/[^A-Za-z0-9_-]/g, "").slice(-16);
}

function readLpCookieTags(cookieHeader: string | null): string[] {
  if (!cookieHeader) return [];
  const prefix = `${LP_DEDUPE_COOKIE}=`;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed
        .slice(prefix.length)
        .split(".")
        .filter((s) => s.length > 0);
    }
  }
  return [];
}

/** Fast browser-side check preventing repeat/double-click LP events for the same click_id. */
export function hasLpClickedCookie(cookieHeader: string | null, clickId: string): boolean {
  const tag = lpClickTag(clickId);
  return tag.length > 0 && readLpCookieTags(cookieHeader).some(t => t === tag || t === "~" + tag);
}

// A tilde records event delivery without claiming that archive repair was queued.
export function needsLpRepairCookie(cookieHeader: string | null, clickId: string): boolean {
  return readLpCookieTags(cookieHeader).includes("~" + lpClickTag(clickId));
}

export function lpClickedCookieHeader(
  cookieHeader: string | null,
  clickId: string,
  secure: boolean,
  retryRepair = false,
): string {
  const tag = lpClickTag(clickId);
  const existing = readLpCookieTags(cookieHeader).filter((t) => t !== tag && t !== "~" + tag);
  existing.push(retryRepair ? "~" + tag : tag);
  const value = existing.slice(-MAX_LP_DEDUPE_IDS).join(".");
  return `${LP_DEDUPE_COOKIE}=${value}; Path=/lp; Max-Age=86400; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}
