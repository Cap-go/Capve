import { runCostWork } from "./cron/cost-sync";
import { onboarding } from "./routes/onboarding";
import { assistant } from "./routes/assistant";
import platforms from "./routes/platforms";
import { discovery, oauth } from "./routes/oauth";
import { oauthIssuer, OAUTH_SCOPE, registeredOAuthOrigin } from "./lib/oauth";
import { billing } from "./routes/billing";
import { requireReports } from "./lib/billing";
import { Hono } from "hono";
import { accepts } from "hono/accepts";
import { HTTPException } from "hono/http-exception";
import type { Env } from "./types";
import { describeApiError } from "./lib/api-error";
import { accounts } from "./routes/accounts";
import { admin } from "./routes/admin";
import { antifraud } from "./routes/antifraud";
import { auth } from "./routes/auth";
import { convert } from "./routes/convert";
import { entities } from "./routes/entities";
import { postback } from "./routes/postback";
import { postbacks } from "./routes/postbacks";
import { programs } from "./routes/programs";
import { notifications } from "./routes/notifications";
import { ops } from "./routes/ops";
import { reports } from "./routes/reports";
import { campaign, lp, redirect } from "./routes/redirect";
import { routing } from "./routes/routing";
import { creatives } from "./routes/creatives";
import { campaignCosts, campaignMappings, sources } from "./routes/sources";
import { tokens } from "./routes/tokens";
import { auditMutation } from "./lib/audit";
import { readBearerToken, requireUser } from "./lib/access";
import type { SessionUser } from "./types-ops";
import { handleMcpRequest } from "./mcp/server";
import { bidding } from "./routes/bidding";
import { automation } from "./routes/automation";
import { drilldown } from "./routes/drilldown";
import { settings } from "./routes/settings";
import { trackingDomains } from "./routes/tracking-domains";
import { hostGate, isAppHost } from "./lib/host-gate";
import { runScheduled } from "./cron";
import { attachServerTiming, setRequestCacheStatus, withRequestTiming } from "./lib/timing";
import {
  buildReportCacheKey,
  invalidateAccountReportCache,
  isCacheableReportPath,
  readReportCache,
  reportCacheTtlSeconds,
  writeReportCache,
} from "./lib/report-cache";
import { backgroundTasks } from "./lib/background";
import {
  getReportQueryBudget,
  MCP_REPLAY_OVERHEAD_D1_CALLS,
  withReportQueryBudget,
} from "./db/reports";

const app = new Hono<{ Bindings: Env }>();

app.onError((err, c) => {
  if (err instanceof HTTPException) return err.getResponse();
  const path = new URL(c.req.url).pathname;
  console.error("[api]", c.req.method, path, describeApiError(err));
  return c.text("Internal Server Error", 500);
});

function isClientAppRoute(pathname: string): boolean {
  return (
    pathname === "/app" ||
    pathname.startsWith("/app/") ||
    pathname === "/login" ||
    pathname === "/register" ||
    pathname === "/forgot-password" ||
    pathname === "/reset-password" ||
    pathname === "/verify-email" ||
    pathname === "/oauth/consent"
  );
}

app.use("*", async (c, next) => {
  const url = new URL(c.req.url);
  const path = url.pathname;
  const isMachineEndpoint =
    path.startsWith("/.well-known/") ||
    path.startsWith("/api/") ||
    path.startsWith("/oauth/") ||
    path === "/mcp" ||
    path === "/mcp.json" ||
    path.startsWith("/r/") ||
    path.startsWith("/c/") ||
    path.startsWith("/lp/") ||
    path === "/click" ||
    path.startsWith("/click/");
  if ((c.req.method === "GET" || c.req.method === "HEAD") && !isMachineEndpoint) {
    let changed = false;
    if (url.hostname.toLowerCase() === "www.capve.app") {
      url.hostname = "capve.app";
      changed = true;
    }
    if (path === "/index.html") {
      url.pathname = "/";
      changed = true;
    } else if (path.length > 1 && path.endsWith("/")) {
      url.pathname = path.replace(/\/+$/, "") || "/";
      changed = true;
    }
    if (changed) {
      return c.redirect(url.toString(), 301);
    }
  }
  await next();
  c.header("X-Content-Type-Options", "nosniff");
});

// MCP requires 403 for invalid Origins, even before host routing or authentication.
app.use("/mcp", async (c, next) => {
  const origin = c.req.header("Origin");
  const url = new URL(c.req.url);
  if (origin !== undefined && (!isAppHost(url.hostname, c.env) || (origin !== url.origin && !(await registeredOAuthOrigin(c.env.DB, origin))))) {
    return c.json({ jsonrpc: "2.0", error: { code: -32000, message: "Forbidden origin" } }, 403);
  }
  const cors = () => {
    if (!origin) return;
    c.header("Access-Control-Allow-Origin", origin);
    c.header("Vary", "Origin");
    c.header("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    c.header("Access-Control-Allow-Headers", "Content-Type, Authorization, MCP-Protocol-Version, MCP-Session-Id, Mcp-Method, Mcp-Name");
    c.header("Access-Control-Expose-Headers", "WWW-Authenticate, MCP-Session-Id");
  };
  if (origin && c.req.method === "OPTIONS") {
    cors();
    return c.body(null, 204);
  }
  await next();
  cors();
});

// Custom tracking domains serve only /r, /c, /lp, /click; unknown hosts get 404.
app.use("*", hostGate);

app.use("/api/*", async (c, next) => {
  const method = c.req.method.toUpperCase();
  const audits = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
  // Read the actor first. logout-all bumps session_version inside the handler,
  // so a lookup after next() no longer sees this request's session.
  let actor: SessionUser | null = null;
  if (audits) {
    try {
      actor = await requireUser(c);
    } catch {
      actor = null;
    }
  }
  await next();
  if (!audits || !actor) return;
  if (c.res.status < 200 || c.res.status >= 300) return;
  await Promise.all([
    auditMutation(c.env.DB, actor, method, new URL(c.req.url).pathname, {
      viaApi: Boolean(c.req.header("authorization")),
    }),
    invalidateAccountReportCache(actor.account_id),
  ]);
});

app.route("/.well-known", discovery);
app.route("/oauth", oauth);

app.get("/api/health", (c) => c.json({ ok: true, service: "capve" }));

// Cover chart/report data, raw logs and exports, including MCP requests replayed through /api.
app.use("/api/reports/*", requireReports);
for (const prefix of ["/api/programs", "/api/campaigns"]) {
  for (const suffix of ["stats", "clicks", "conversions"]) app.use(`${prefix}/:id/${suffix}`, requireReports);
}

// Per-account short-TTL report cache (runs AFTER requireReports so auth + billing locks always apply).
app.use("/api/*", async (c, next) => {
  if (c.req.method !== "GET") return next();
  const url = new URL(c.req.url);
  if (!isCacheableReportPath(url.pathname)) return next();
  const ttl = reportCacheTtlSeconds(c.env);
  if (ttl <= 0) return next();

  const session = await requireUser(c);
  if (!session) return next();

  const bypass = url.searchParams.get("fresh") === "1";
  const cacheKey = await buildReportCacheKey(session.account_id, url);

  if (!bypass) {
    const hit = await readReportCache(cacheKey);
    if (hit) {
      setRequestCacheStatus(c.req.raw, "hit");
      return new Response(hit.body, {
        status: 200,
        headers: {
          "Content-Type": hit.contentType,
          "Cache-Control": "no-store",
          "X-Capve-Cache": "HIT",
        },
      });
    }
  }

  await next();
  setRequestCacheStatus(c.req.raw, bypass ? "bypass" : "miss");

  if (c.res.status === 200) {
    const contentType = c.res.headers.get("Content-Type") ?? "";
    if (contentType.includes("application/json")) {
      const body = await c.res.clone().text();
      backgroundTasks(c)(writeReportCache(cacheKey, body, contentType, ttl));
    }
  }
});
app.route("/api/onboarding", onboarding);
function reserveMcpReplayOverhead(env: Env): Response | null {
  try {
    getReportQueryBudget(env).reserve(MCP_REPLAY_OVERHEAD_D1_CALLS);
    return null;
  } catch (err) {
    if (err instanceof HTTPException) return err.getResponse();
    throw err;
  }
}

// Reuse the MCP catalog with the browser's selected account, without minting a personal token.
assistant.post("/mcp", (c) => {
  const mcpEnv = withReportQueryBudget(c.env);
  return handleMcpRequest(c.req.raw, ({ method, path, query, body }) => {
    const budgetExceeded = reserveMcpReplayOverhead(mcpEnv);
    if (budgetExceeded) return Promise.resolve(budgetExceeded);
    const url = new URL(path, c.req.url);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    }
    return Promise.resolve(app.fetch(new Request(url, {
      method,
      headers: {
        cookie: c.req.header("cookie")!,
        "X-Capve-Account": c.req.header("X-Capve-Account")!,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: c.req.raw.signal,
    }), mcpEnv, c.executionCtx));
  });
});
app.route("/api/assistant", assistant);

app.route("/api/billing", billing);
app.route("/api/auth", accounts);
app.route("/api/auth", auth);
app.route("/api/admin", admin);
app.route("/api/antifraud", antifraud);
app.route("/api/entities", entities);
app.route("/api/programs", programs);
app.route("/api/programs", routing);
app.route("/api/campaigns", programs);
app.route("/api/campaigns", routing);
app.route("/api/programs", campaignCosts);
app.route("/api/campaigns", campaignCosts);
app.route("/api/programs", creatives);
app.route("/api/campaigns", creatives);
app.route("/api/sources", sources);
app.route("/api/sources", campaignMappings);
app.route("/api/platforms", platforms);
app.route("/api/v1/convert", convert);
app.route("/api/ops", ops);
app.route("/api/notifications", notifications);
app.route("/api/reports/drilldown", drilldown);
app.route("/api/reports", reports);
app.route("/api/settings", settings);
app.route("/api/automation", automation);
app.route("/api/bidding", bidding);
app.route("/api/tracking-domains", trackingDomains);
app.route("/api/tokens", tokens);
app.route("/api/postbacks", postbacks);
app.route("/r", redirect);
app.route("/c", campaign);
app.route("/lp", lp);
app.route("/click", postback);

for (const path of ["/mcp.json", "/.well-known/mcp.json"]) {
  app.get(path, (c) => c.json({
    mcpServers: { capve: { url: `${oauthIssuer(c.env, c.req.url)}/mcp` } },
  }, 200, {
    "Access-Control-Allow-Origin": "*",
    "Cache-Control": "public, max-age=3600",
  }));
}

// Browser visits and plain discovery probes lead to the public setup guide.
app.get("/mcp", (c, next) => {
  c.header("Vary", "Accept");
  c.header("Cache-Control", "no-store");
  if (c.req.header("Authorization") || c.req.header("MCP-Protocol-Version") || c.req.header("Mcp-Method")) return next();
  const representation = accepts(c, {
    header: "Accept", supports: ["text/html"], default: "text/html",
    match: (values) => {
      const accepted = values.filter(({ q }) => q > 0).map(({ type }) => type);
      if (accepted.some((type) => type === "application/json" || type === "text/event-stream")) return "";
      return accepted.some((type) => ["text/html", "text/*", "*/*"].includes(type)) ? "text/html" : "";
    },
  });
  return representation === "text/html" ? c.redirect("/docs/mcp", 302) : next();
});

// MCP server: every tool replays an /api request with the caller's bearer token.
app.all("/mcp", async (c) => {
  const authorization = c.req.header("authorization");
  if (!readBearerToken(authorization) || !(await requireUser(c))) {
    return c.json({ error: "Sign in with OAuth or use a Capve API token." }, 401, {
      'WWW-Authenticate': `Bearer realm="capve", resource_metadata="${oauthIssuer(c.env, c.req.url)}/.well-known/oauth-protected-resource/mcp", scope="${OAUTH_SCOPE}"${authorization ? ', error="invalid_token"' : ""}`,
    });
  }
  const origin = new URL(c.req.url).origin;
  const mcpEnv = withReportQueryBudget(c.env);
  return handleMcpRequest(c.req.raw, ({ method, path, query, body }) => {
    const budgetExceeded = reserveMcpReplayOverhead(mcpEnv);
    if (budgetExceeded) return Promise.resolve(budgetExceeded);
    const url = new URL(path, origin);
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
    }
    return Promise.resolve(
      app.fetch(
        new Request(url, {
          method,
          headers: { authorization: authorization!, "content-type": "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
        mcpEnv,
        c.executionCtx,
      ),
    );
  }, c.req.header("Origin")); // The /mcp middleware has validated this registered origin.
});

import { ATTRIBUTION_SNIPPET } from "./lib/urls";

app.get("/api/v1/snippet", (c) => {
  return c.text(ATTRIBUTION_SNIPPET, 200, {
    "Content-Type": "text/javascript; charset=utf-8",
  });
});

// The home page is prerendered to home.html (scripts/prerender.tsx); index.html stays the empty
// SPA shell that Cloudflare serves for /app and other client routes.
app.get("/", (c) => {
  const assets = c.env.ASSETS;
  if (!assets) return c.text("Capve API running. Build the frontend with `bun run build`.", 404);
  return assets.fetch(new Request(new URL("/home", c.req.url), c.req.raw));
});
app.get("/home", (c) => c.redirect("/", 301));

app.all("*", async (c) => {
  const assets = c.env.ASSETS;
  if (!assets) {
    return c.text("Capve API running. Build the frontend with `bun run build`.", 404);
  }
  const path = new URL(c.req.url).pathname;
  if (isClientAppRoute(path)) {
    const res = await assets.fetch(new Request(new URL("/", c.req.url), c.req.raw));
    const headers = new Headers(res.headers);
    headers.set("X-Robots-Tag", "noindex, nofollow");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  }
  const res = await assets.fetch(c.req.raw);
  if (res.status === 404 || path === "/404") {
    const headers = new Headers(res.headers);
    headers.set("X-Robots-Tag", "noindex, nofollow");
    return new Response(res.body, { status: 404, statusText: "Not Found", headers });
  }
  return res;
});

export default {
  async fetch(request: Request, env?: unknown, ctx?: ExecutionContext) {
    const typedEnv = env as Env;
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/") || !typedEnv?.DB) {
      return app.fetch(request, typedEnv ? withReportQueryBudget(typedEnv) : typedEnv, ctx);
    }
    const { env: timedEnv, timing } = withRequestTiming(request, typedEnv);
    const response = await app.fetch(request, withReportQueryBudget(timedEnv), ctx);
    return attachServerTiming(response, timing);
  },
  /** Cron triggers (wrangler.toml [triggers]) dispatched by worker/cron/index.ts. */
  scheduled: runScheduled,
  async queue(_batch: MessageBatch, env: Env) { await runCostWork(env); },
};
