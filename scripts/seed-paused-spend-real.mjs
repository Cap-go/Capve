/**
 * Seeds a local Capve install for the unmocked paused-traffic + mapping-suggestion self-test.
 * Requires `bun run dev` (APP_URL=https://capve.app in .dev.vars) and migrated local D1.
 *
 *   bun scripts/seed-paused-spend-real.mjs
 */
const BASE = process.env.REAL_APP_URL ?? "http://127.0.0.1:5173";
const email = process.env.REAL_EMAIL ?? "paused-spend-real@example.com";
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

function wrangler(command) {
  const result = Bun.spawnSync({
    cmd: ["bunx", "wrangler", "d1", "execute", "velo-db", "--local", "--command", command],
    cwd: new URL("..", import.meta.url).pathname,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(`wrangler d1 failed: ${result.stderr.toString() || result.stdout.toString()}`);
  }
  return result.stdout.toString();
}

function sqlStr(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function main() {
  let cookie;
  try {
    ({ cookie } = await api("POST", "/api/auth/register", {
      email,
      password,
      name: "Paused Spend Real",
    }));
    console.log("registered", email);
  } catch {
    ({ cookie } = await api("POST", "/api/auth/login", { email, password }));
    console.log("logged in", email);
  }
  if (!cookie) throw new Error("no session cookie");

  wrangler(`UPDATE users SET email_verified = 1 WHERE email = ${sqlStr(email.toLowerCase())}`);

  const me = (await api("GET", "/api/auth/me", undefined, cookie)).data.user;
  const userId = me.id;

  const sources = (await api("GET", "/api/entities/traffic-sources", undefined, cookie)).data;
  let adcash = (sources.traffic_sources || []).find((s) => s.name === "Adcash");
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

  const programs = (await api("GET", "/api/programs", undefined, cookie)).data;
  let program = (programs.programs || []).find((p) => p.name === "Adcash — PE_AND");
  if (!program) {
    program = (
      await api(
        "POST",
        "/api/programs",
        {
          name: "Adcash — PE_AND",
          destination_url: "https://record.betsson.co/land?cid={click_id}",
          traffic_source_id: adcash.id,
        },
        cookie,
        [201],
      )
    ).data.program;
  }
  // Start Active so the self-test can pause it in the UI.
  await api("PATCH", `/api/programs/${program.id}`, { status: "active" }, cookie);
  wrangler(`DELETE FROM paused_hits WHERE program_id = ${sqlStr(program.id)}`);
  wrangler(`DELETE FROM paused_hit_alerts WHERE program_id = ${sqlStr(program.id)}`);
  wrangler(`DELETE FROM account_notifications WHERE program_id = ${sqlStr(program.id)}`);

  const now = Date.now();
  const suggestions = [
    {
      id: "mapsug_land_real",
      external: "459729072",
      program: program.id,
      kind: "landing_url",
      detail: "https://capve.app/c/" + program.campaign_key,
      name: "PE_AND Capve",
      spend: 1840,
    },
    {
      id: "mapsug_unread_real",
      external: "459729099",
      program: null,
      kind: "unread",
      detail:
        "Couldn't read this campaign's landing URL from the advertising platform, so Capve can't tell which campaign it belongs to. Link it manually below if it's yours.",
      name: null,
      spend: 920,
    },
    {
      id: "mapsug_ext_real",
      external: "459725070",
      program: null,
      kind: "external",
      detail: "creatives do not point at Capve",
      name: "Other Adcash campaign",
      spend: 3100,
    },
  ];
  for (const row of suggestions) {
    wrangler(
      `INSERT INTO traffic_source_mapping_suggestions (
         id, user_id, traffic_source_id, external_campaign_id, suggested_program_id,
         match_kind, match_detail, external_name, spend_cents, ignored, updated_at
       ) VALUES (
         ${sqlStr(row.id)}, ${sqlStr(userId)}, ${sqlStr(adcash.id)}, ${sqlStr(row.external)},
         ${row.program ? sqlStr(row.program) : "NULL"}, ${sqlStr(row.kind)}, ${sqlStr(row.detail)},
         ${row.name == null ? "NULL" : sqlStr(row.name)}, ${row.spend}, 0, ${now}
       )
       ON CONFLICT(traffic_source_id, external_campaign_id) DO UPDATE SET
         suggested_program_id = excluded.suggested_program_id,
         match_kind = excluded.match_kind,
         match_detail = excluded.match_detail,
         external_name = excluded.external_name,
         spend_cents = excluded.spend_cents,
         ignored = 0,
         updated_at = excluded.updated_at,
         user_id = excluded.user_id`,
    );
  }

  const tracking = (await api("GET", `/api/programs/${program.id}/tracking`, undefined, cookie)).data.tracking;
  if (!String(tracking.campaign_url || "").startsWith("https://capve.app/c/")) {
    throw new Error(`expected capve.app campaign URL, got ${tracking.campaign_url}`);
  }
  if (!String(tracking.postback_url || "").startsWith("https://capve.app/click?")) {
    throw new Error(`expected capve.app postback URL, got ${tracking.postback_url}`);
  }

  console.log("SEED_OK");
  console.log(
    JSON.stringify(
      {
        email,
        program_id: program.id,
        campaign_key: program.campaign_key,
        campaign_url: tracking.campaign_url,
        source_id: adcash.id,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
