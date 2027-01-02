/**
 * Seeds a local Capve install for the unmocked API connections self-test.
 * Requires `bun run dev` (with APP_URL=https://capve.app in .dev.vars) and migrated local D1.
 *
 *   bun scripts/seed-api-connections-real.mjs
 */
const BASE = process.env.REAL_APP_URL ?? "http://127.0.0.1:5173";
const email = process.env.REAL_EMAIL ?? "api-conn-real@example.com";
const password = process.env.REAL_PASSWORD ?? "CapveSelfTest1!";

function cookieFrom(res) {
  const raw = res.headers.getSetCookie?.() ?? [];
  const legacy = res.headers.get("set-cookie");
  const all = raw.length ? raw : legacy ? [legacy] : [];
  for (const line of all) {
    const [pair] = line.split(";");
    const [k, v] = pair.split("=");
    if (k.trim() === "capve_session") return decodeURIComponent(v);
  }
  return null;
}

async function api(method, path, body, cookie, ok = [200, 201]) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(cookie ? { Cookie: `capve_session=${encodeURIComponent(cookie)}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  if (!ok.includes(res.status)) {
    throw new Error(`${method} ${path} ${res.status}: ${text}`);
  }
  return { data, cookie: cookieFrom(res) ?? cookie };
}

async function main() {
  let cookie;
  try {
    ({ cookie } = await api("POST", "/api/auth/register", {
      email,
      password,
      name: "API Conn Real",
    }));
    console.log("registered", email);
  } catch {
    ({ cookie } = await api("POST", "/api/auth/login", { email, password }));
    console.log("logged in", email);
  }
  if (!cookie) throw new Error("no session cookie");

  // Mark verified in local D1 (register starts unverified).
  const verify = Bun.spawnSync({
    cmd: [
      "bunx",
      "wrangler",
      "d1",
      "execute",
      "velo-db",
      "--local",
      "--command",
      `UPDATE users SET email_verified = 1 WHERE email = '${email.toLowerCase()}'`,
    ],
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (verify.exitCode !== 0) {
    console.warn("wrangler verify email failed:", verify.stderr.toString());
  }

  const sources = (await api("GET", "/api/entities/traffic-sources", undefined, cookie)).data;
  const byName = new Map((sources.traffic_sources || []).map((s) => [s.name, s]));

  let adcash = byName.get("Adcash");
  if (!adcash) {
    adcash = (
      await api("POST", "/api/sources/from-template", { template_id: "adcash", name: "Adcash" }, cookie, [201])
    ).data.traffic_source;
  }
  await api(
    "PUT",
    `/api/sources/${adcash.id}/settings`,
    { api_provider: "adcash", api_key: "adcash-reporting-token-demo", status_api_key: null },
    cookie,
  );

  let propeller = byName.get("PropellerAds");
  if (!propeller) {
    propeller = (
      await api(
        "POST",
        "/api/sources/from-template",
        { template_id: "propellerads", name: "PropellerAds" },
        cookie,
        [201],
      )
    ).data.traffic_source;
  }
  await api(
    "PUT",
    `/api/sources/${propeller.id}/settings`,
    { api_provider: "propellerads", api_key: "propeller-token-demo" },
    cookie,
  );

  if (!byName.get("Custom pops")) {
    await api(
      "POST",
      "/api/entities/traffic-sources",
      { name: "Custom pops", cost_type: "cpc", default_cost_cents: 1 },
      cookie,
      [201],
    );
  }

  const programs = (await api("GET", "/api/programs", undefined, cookie)).data;
  let program = (programs.programs || []).find((p) => p.name === "Adcash linked campaign");
  if (!program) {
    program = (
      await api(
        "POST",
        "/api/programs",
        {
          name: "Adcash linked campaign",
          destination_url: "https://record.betsson.co/land?cid={click_id}",
          traffic_source_id: adcash.id,
        },
        cookie,
        [201],
      )
    ).data.program;
  }
  try {
    await api(
      "POST",
      `/api/sources/${adcash.id}/campaign-mappings`,
      { program_id: program.id, external_campaign_id: "459729072" },
      cookie,
      [200, 201],
    );
  } catch {
    // already mapped
  }

  const networks = (await api("GET", "/api/entities/networks", undefined, cookie)).data;
  let network = (networks.networks || []).find((n) => /myaffiliates/i.test(n.name));
  if (!network) {
    network = (
      await api(
        "POST",
        "/api/sources/networks/from-template",
        { template_id: "myaffiliates", name: "MyAffiliates" },
        cookie,
        [201],
      )
    ).data.network;
  }

  const brands = (await api("GET", "/api/entities/brands", undefined, cookie)).data;
  let brand = (brands.brands || []).find((b) => b.name === "Betsson");
  if (!brand) {
    brand = (
      await api(
        "POST",
        "/api/entities/brands",
        { name: "Betsson", click_id_param: "payload" },
        cookie,
        [201],
      )
    ).data.brand;
  } else {
    await api(
      "PATCH",
      `/api/entities/brands/${brand.id}`,
      { name: "Betsson", click_id_param: "payload" },
      cookie,
    );
  }

  const offers = (await api("GET", "/api/entities/offers", undefined, cookie)).data;
  if (!(offers.offers || []).find((o) => o.name === "Betsson MyAffiliates")) {
    await api(
      "POST",
      "/api/entities/offers",
      {
        name: "Betsson MyAffiliates",
        url: "https://record.betsson.co/C.ashx?btag=a_123b_456c_&affid=1&siteid=2&adid=3&c=payload",
        network_id: network.id,
        brand_id: brand.id,
      },
      cookie,
      [201],
    );
  }

  const deals = (await api("GET", `/api/entities/brands/${brand.id}/deals`, undefined, cookie)).data;
  if (!(deals.deals || []).find((d) => d.event_type === "ftd" && d.effective_to == null)) {
    await api(
      "POST",
      `/api/entities/brands/${brand.id}/deals`,
      { event_type: "ftd", amount_cents: 5000, currency: "EUR", effective_from: "2026-01-01" },
      cookie,
      [200, 201],
    );
  }

  const summary = (await api("GET", "/api/sources/api-connections", undefined, cookie)).data;
  const betsson = summary.brands.find((b) => b.name === "Betsson");
  if (!betsson) throw new Error("Betsson missing from summary");
  for (const row of betsson.postback_urls) {
    if (!row.url.startsWith("https://capve.app/click?")) throw new Error(`bad host: ${row.url}`);
    if (!row.url.includes("cnv_id={payload}")) throw new Error(`bad click macro: ${row.url}`);
    if (!row.url.includes("payout={amount}")) throw new Error(`bad payout macro: ${row.url}`);
  }
  if (!summary.missing_required) throw new Error("expected missing_required for Client API token");
  console.log("SEED_OK");
  console.log(JSON.stringify({ email, missing_required: summary.missing_required, betsson: betsson.postback_urls }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
