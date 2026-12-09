import { OAUTH_PREFIX, oauthTokenUser } from "./oauth";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import type { Env, User } from "../types";
import type { SessionUser, TeamRole } from "../types-ops";
import { findUserIdByApiToken } from "../db/api-tokens";
import { findTeamMembership } from "../db/ops";
import { getUserById } from "../db/queries";
import { readAccountContext } from "./account-context";
import { readSessionCookie, verifySession } from "./session";

export async function resolveSession(
  db: D1Database,
  user: User,
  accountId?: string,
): Promise<SessionUser> {
  // Email-matched privileges (platform admin, team membership) need a verified email.
  const verified = user.email_verified === 1;
  const is_platform_admin = verified && user.is_platform_admin === 1;
  const membership =
    verified && accountId !== user.id
      ? await findTeamMembership(db, user.email, accountId)
      : null;
  if (membership) {
    return {
      id: user.id,
      email: user.email,
      role: membership.role,
      account_id: membership.owner_user_id,
      account_email:
        (await getUserById(db, membership.owner_user_id))?.email ?? "",
      impersonating: false,
      is_platform_admin,
      email_verified: verified,
    };
  }
  return {
    id: user.id,
    email: user.email,
    role: "owner",
    account_id: user.id,
    account_email: user.email,
    impersonating: false,
    is_platform_admin,
    email_verified: verified,
  };
}

export function readBearerToken(header: string | undefined): string | null {
  const match = header?.match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

type RequestLike = {
  env: Env;
  req: { header: (name: string) => string | undefined; url?: string; raw?: Request };
};

const identityCache = new WeakMap<Request, Promise<User | null>>();
const operatorCache = new WeakMap<Request, Promise<SessionUser | null>>();

/** Session cookie (dashboard) or `Authorization: Bearer capve_…` API token (MCP, scripts). */
export async function resolveOperator(c: RequestLike): Promise<SessionUser | null> {
  const raw = c.req.raw;
  if (raw) {
    const cached = operatorCache.get(raw);
    if (cached) return cached;
  }
  const promise = resolveOperatorUncached(c);
  if (raw) operatorCache.set(raw, promise);
  return promise;
}

async function resolveOperatorUncached(c: RequestLike): Promise<SessionUser | null> {
  const bearer = readBearerToken(c.req.header("authorization"));
  if (bearer) {
    if (bearer.startsWith(OAUTH_PREFIX)) {
      const userId = await oauthTokenUser(c.env, bearer, c.req.url);
      const user = userId ? await getUserById(c.env.DB, userId) : null;
      if (!user) return null;
      const session = await resolveSession(c.env.DB, user, user.id);
      return { ...session, is_platform_admin: false };
    }
    const userId = await findUserIdByApiToken(c.env.DB, bearer);
    return userId ? sessionForUser(c.env.DB, userId) : null;
  }

  const token = readSessionCookie(c.req.header("cookie") ?? null);
  if (!token) return null;
  const claims = await verifySession(c.env, token);
  if (!claims) return null;

  // Verify the signed account-context cookie before hitting D1 so user + team/impersonation
  // lookups execute in a single D1 batch round trip instead of 2-3 sequential queries.
  const context = await readAccountContext(c, {
    id: claims.sub,
    email: claims.email,
    name: null,
    email_verified: 0,
    is_platform_admin: 0,
    session_version: claims.sv,
    created_at: 0,
  });

  const userSql =
    "SELECT id, email, name, email_verified, is_platform_admin, session_version, created_at FROM users WHERE id = ?";
  const userPromise = c.env.DB.prepare(userSql).bind(claims.sub).first<User>();

  // Run the optional impersonation/team lookup concurrently with the user lookup (1 sequential wave).
  type MembershipRow = { owner_user_id: string; role: "admin" | "viewer"; owner_email: string | null };
  let targetPromise: Promise<User | null> = Promise.resolve(null);
  let membershipPromise: Promise<MembershipRow | null> = Promise.resolve(null);

  if (context?.kind === "impersonation") {
    targetPromise = c.env.DB.prepare(userSql).bind(context.account_id).first<User>();
  } else if (context?.account_id !== claims.sub) {
    const accountFilter = context?.account_id ? "AND tm.owner_user_id = ?" : "";
    const binds = context?.account_id
      ? [claims.email.toLowerCase(), context.account_id]
      : [claims.email.toLowerCase()];
    membershipPromise = c.env.DB
      .prepare(
        `SELECT tm.owner_user_id, tm.role, u.email AS owner_email
         FROM team_members tm
         LEFT JOIN users u ON u.id = tm.owner_user_id
         WHERE tm.email = ? AND tm.accepted_at IS NOT NULL ${accountFilter}
         ORDER BY tm.accepted_at ASC, tm.id ASC LIMIT 1`,
      )
      .bind(...binds)
      .first<MembershipRow>();
  }

  // Wait for every parallel D1 lookup to settle before propagating an error so no D1 read stays dangling.
  const [userRes, targetRes, membershipRes] = await Promise.allSettled([
    userPromise,
    targetPromise,
    membershipPromise,
  ]);
  if (userRes.status === "rejected") throw userRes.reason;
  if (targetRes.status === "rejected") throw targetRes.reason;
  if (membershipRes.status === "rejected") throw membershipRes.reason;
  const user = userRes.value;
  const target = targetRes.value;
  const rawMembership = membershipRes.value;
  if (
    !user ||
    user.email !== claims.email ||
    (user.session_version ?? 0) !== claims.sv
  ) {
    return null;
  }

  if (context?.kind === "impersonation") {
    if (user.email_verified !== 1 || user.is_platform_admin !== 1) return null;
    if (!target) return null;
    return {
      id: user.id,
      email: user.email,
      role: "owner",
      account_id: target.id,
      account_email: target.email,
      impersonating: true,
      is_platform_admin: false,
      email_verified: true,
    };
  }

  const verified = user.email_verified === 1;
  const is_platform_admin = verified && user.is_platform_admin === 1;
  const membership = verified && context?.account_id !== user.id ? rawMembership : null;

  if (membership) {
    return {
      id: user.id,
      email: user.email,
      role: membership.role,
      account_id: membership.owner_user_id,
      account_email: membership.owner_email ?? "",
      impersonating: false,
      is_platform_admin,
      email_verified: verified,
    };
  }
  return {
    id: user.id,
    email: user.email,
    role: "owner",
    account_id: user.id,
    account_email: user.email,
    impersonating: false,
    is_platform_admin,
    email_verified: verified,
  };
}

/** The signed-in person, independent of their selected account or support context. */
export async function resolveIdentity(c: RequestLike): Promise<User | null> {
  const raw = c.req.raw;
  if (raw) {
    const cached = identityCache.get(raw);
    if (cached) return cached;
  }
  const promise = resolveIdentityUncached(c);
  if (raw) identityCache.set(raw, promise);
  return promise;
}

async function resolveIdentityUncached(c: RequestLike): Promise<User | null> {
  const token = readSessionCookie(c.req.header("cookie") ?? null);
  if (!token) return null;
  const claims = await verifySession(c.env, token);
  if (!claims) return null;
  const user = await getUserById(c.env.DB, claims.sub);
  if (
    !user ||
    user.email !== claims.email ||
    (user.session_version ?? 0) !== claims.sv
  )
    return null;
  return user;
}

export async function requireUser(c: RequestLike): Promise<SessionUser | null> {
  const session = await resolveOperator(c);
  const expectedAccount = c.req.header("X-Capve-Account");
  if (session && expectedAccount && session.account_id !== expectedAccount) {
    throw new HTTPException(409, {
      res: Response.json(
        {
          error: "Account changed. Reload the dashboard.",
          code: "account_changed",
        },
        { status: 409 },
      ),
    });
  }
  return session;
}

export function canWrite(role: TeamRole): boolean {
  return role === "owner" || role === "admin";
}

export async function requireWrite(
  c: Context<{ Bindings: Env }>,
): Promise<SessionUser | Response> {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  if (!canWrite(session.role)) return c.json({ error: "Forbidden" }, 403);
  return session;
}

export async function requirePlatformAdmin(
  c: Context<{ Bindings: Env }>,
): Promise<SessionUser | Response> {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  if (!session.is_platform_admin) return c.json({ error: "Forbidden" }, 403);
  return session;
}

export async function sessionForUser(
  db: D1Database,
  userId: string,
): Promise<SessionUser | null> {
  const user = await getUserById(db, userId);
  if (!user) return null;
  return resolveSession(db, user);
}
