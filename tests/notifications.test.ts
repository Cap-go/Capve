import { createExecutionContext, env, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import worker from "../worker";
import { teamInviteEmail } from "../worker/lib/email";
import type { Env } from "../worker/types";
import { ACCOUNT_CONTEXT_COOKIE } from "../worker/lib/account-context";
import { cookieFrom, registerTestUser, settle } from "./helpers";
import { initSql } from "./schema";

async function json<T>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

function api(path: string, headers: Record<string, string>, method = "GET", body?: unknown) {
  return SELF.fetch(`http://localhost${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function withWait(path: string, headers: Record<string, string>, bindings: Env, method = "GET", body?: unknown) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    bindings,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return response;
}

describe("notifications", () => {
  beforeAll(async () => {
    for (const statement of initSql.split(";").map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  });

  it("builds an invite email that links to login and carries no token", () => {
    const mail = teamInviteEmail("https://capve.app", { inviter: "Ava <script>\r\nBcc", role: "admin" });
    expect(mail.subject).toBe("Ava <script> Bcc invited you to their Capve team");
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.text).toContain("https://capve.app/login");
    expect(mail.text).toContain("as admin");
    expect(mail.html).toContain("https://capve.app/login");
    expect(mail.html).toContain("Ava &lt;script&gt; Bcc");
    expect(mail.html).not.toContain("<script>");
    expect(`${mail.subject}\n${mail.text}\n${mail.html}`).not.toContain("token=");
    expect(mail.disableTracking).toBe(true);
  });

  it("lists invite notifications for a verified email and drops them after decline", async () => {
    const owner = await registerTestUser();
    const other = await registerTestUser();
    const invitee = await registerTestUser();
    await env.DB.prepare("UPDATE users SET name = ? WHERE email = ?").bind("Northwind Media", owner.email).run();
    await env.DB.prepare("UPDATE users SET name = NULL WHERE email = ?").bind(other.email).run();
    expect((await api("/api/ops/team", owner.authHeaders, "POST", { email: invitee.email, role: "admin" })).status).toBe(201);
    expect((await api("/api/ops/team", other.authHeaders, "POST", { email: invitee.email, role: "viewer" })).status).toBe(201);

    const notes = await json<{
      unread: number;
      items: Array<{ type: string; title: string; href: string; locked: boolean; role: string; invite_id?: string }>;
    }>(await api("/api/notifications", invitee.authHeaders));
    expect(notes.unread).toBe(2);
    expect(notes.items.map((item) => item.role).sort()).toEqual(["admin", "viewer"]);
    const named = notes.items.find((item) => item.role === "admin");
    const emailed = notes.items.find((item) => item.role === "viewer");
    expect(named?.title).toBe("Northwind Media invited you to their team as admin");
    expect(named?.locked).toBe(false);
    expect(named?.href).toBe("/app/settings");
    expect(named?.type).toBe("team_invite");
    expect(named?.invite_id).toBeTruthy();
    expect(emailed?.title).toBe(`${other.email} invited you to their team as viewer`);

    const stranger = await registerTestUser();
    const empty = await json<{ unread: number; items: unknown[] }>(await api("/api/notifications", stranger.authHeaders));
    expect(empty.unread).toBe(0);
    expect(empty.items).toEqual([]);
    expect((await api("/api/notifications", {})).status).toBe(401);

    const decline = await api(`/api/ops/invites/${named!.invite_id}/decline`, invitee.authHeaders, "POST");
    expect(decline.status).toBe(200);
    const after = await json<{ unread: number }>(await api("/api/notifications", invitee.authHeaders));
    expect(after.unread).toBe(1);
  });

  it("locks invite notifications until the email is verified", async () => {
    const owner = await registerTestUser();
    const invitee = await registerTestUser(undefined, { verified: false });
    await env.DB.prepare("UPDATE users SET name = ? WHERE email = ?").bind("Hidden Owner", owner.email).run();
    expect((await api("/api/ops/team", owner.authHeaders, "POST", { email: invitee.email, role: "viewer" })).status).toBe(201);

    const notes = await json<{ unread: number; items: Array<Record<string, unknown>> }>(
      await api("/api/notifications", invitee.authHeaders),
    );
    expect(notes.unread).toBe(1);
    expect(notes.items[0]).toMatchObject({
      type: "team_invite",
      title: "You have a pending team invite",
      body: "Role: viewer. Verify your email to accept or decline.",
      href: "/verify-email",
      locked: true,
      role: "viewer",
    });
    expect(notes.items[0]?.invite_id).toBeUndefined();
    const serialized = JSON.stringify(notes);
    expect(serialized).not.toContain(owner.email);
    expect(serialized).not.toContain("Hidden Owner");
    expect(serialized).not.toContain("owner_email");
  });

  it("emails the invite without blocking the response, and resend is owner-only and rate limited", async () => {
    const owner = await registerTestUser();
    const admin = await registerTestUser();
    const invitee = await registerTestUser(undefined, { verified: false });
    await env.DB.prepare("UPDATE users SET name = ? WHERE email = ?").bind("Northwind Media", owner.email).run();

    const sent: Array<{ to: string; text?: string; html?: string }> = [];
    const emailEnv = {
      ...env,
      APP_URL: "http://localhost:5173",
      EMAIL: {
        send: async (message: { to: string; text?: string; html?: string }) => {
          sent.push(message);
          return { messageId: "invite" };
        },
      },
    } as Env;
    const created = await withWait("/api/ops/team", owner.authHeaders, emailEnv, "POST", {
      email: invitee.email,
      role: "viewer",
    });
    expect(created.status).toBe(201);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(invitee.email);
    expect(sent[0]?.text).toContain("http://localhost:5173/login");
    expect(sent[0]?.text).toContain("Northwind Media invited you to their Capve team as viewer");
    expect(`${sent[0]?.text}\n${sent[0]?.html}`).not.toContain("token=");

    const broken = {
      ...env,
      APP_URL: "http://localhost:5173",
      EMAIL: { send: async () => { throw new Error("smtp down"); } },
    } as Env;
    const stillCreated = await withWait("/api/ops/team", owner.authHeaders, broken, "POST", {
      email: `other-${crypto.randomUUID()}@example.com`,
      role: "admin",
    });
    expect(stillCreated.status).toBe(201);
    await settle();

    const { member } = await json<{ member: { id: string } }>(created);
    const team = await json<{ members: Array<{ id: string; email: string; accepted_at: number | null }> }>(
      await api("/api/ops/team", owner.authHeaders),
    );
    const pending = team.members.find((item) => item.email === invitee.email);
    expect(pending?.id).toBe(member.id);

    sent.length = 0;
    const resent = await withWait(`/api/ops/team/${member.id}/resend`, owner.authHeaders, emailEnv, "POST");
    expect(resent.status).toBe(200);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe(invitee.email);

    expect((await api(`/api/ops/team/${member.id}/resend`, {}, "POST")).status).toBe(401);
    expect((await api(`/api/ops/team/${member.id}/resend`, admin.authHeaders, "POST")).status).toBe(404);

    expect((await api("/api/ops/team", owner.authHeaders, "POST", { email: admin.email, role: "admin" })).status).toBe(201);
    const listed = await json<{ invites: Array<{ id: string }> }>(await api("/api/ops/invites", admin.authHeaders));
    expect((await api(`/api/ops/invites/${listed.invites[0]!.id}/accept`, admin.authHeaders, "POST")).status).toBe(200);
    const switched = await api("/api/auth/switch-account", admin.authHeaders, "POST", {
      account_id: (await json<{ user: { id: string } }>(await api("/api/auth/me", owner.authHeaders))).user.id,
    });
    expect(switched.status).toBe(200);
    const token = cookieFrom(switched, ACCOUNT_CONTEXT_COOKIE);
    const adminOnTeam = {
      ...admin.authHeaders,
      Cookie: `${admin.authHeaders.Cookie}; ${ACCOUNT_CONTEXT_COOKIE}=${encodeURIComponent(token!)}`,
    };
    const forbidden = await api(`/api/ops/team/${member.id}/resend`, adminOnTeam, "POST");
    expect(forbidden.status).toBe(403);

    const limited = {
      ...emailEnv,
      AUTH_EMAIL_LIMITER: { limit: async () => ({ success: false }) },
    } as Env;
    sent.length = 0;
    const blocked = await withWait(`/api/ops/team/${member.id}/resend`, owner.authHeaders, limited, "POST");
    expect(blocked.status).toBe(429);
    expect(sent).toHaveLength(0);

    expect((await api(`/api/ops/invites/${member.id}/accept`, invitee.authHeaders, "POST")).status).toBe(403);
    await env.DB.prepare("UPDATE users SET email_verified = 1 WHERE email = ?").bind(invitee.email).run();
    expect((await api(`/api/ops/invites/${member.id}/accept`, invitee.authHeaders, "POST")).status).toBe(200);
    const gone = await api(`/api/ops/team/${member.id}/resend`, owner.authHeaders, "POST");
    expect(gone.status).toBe(409);
  });
});
