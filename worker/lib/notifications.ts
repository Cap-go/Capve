import type { PendingInviteNotice } from "../db/ops";
import type { AccountNotificationRow } from "../db/paused-hits";
import { inviteLabel } from "./email";

export type AppNotification = {
  id: string;
  type: "team_invite" | "paused_traffic" | string;
  title: string;
  body: string;
  href: string;
  created_at: number;
  locked: boolean;
  role?: "admin" | "viewer";
  /** Present only when the invite can be accepted. Omitted while the email is unverified. */
  invite_id?: string;
};

function roleOf(role: string): "admin" | "viewer" {
  return role === "admin" ? "admin" : "viewer";
}

/** Team-invite rows become notifications. Unverified emails learn the role only, not who invited them. */
export function teamInviteNotification(row: PendingInviteNotice, emailVerified: boolean): AppNotification {
  const role = roleOf(row.role);
  if (!emailVerified) {
    return {
      id: `team_invite:${row.id}`,
      type: "team_invite",
      title: "You have a pending team invite",
      body: `Role: ${role}. Verify your email to accept or decline.`,
      href: "/verify-email",
      created_at: row.created_at,
      locked: true,
      role,
    };
  }
  const inviter = row.owner_email ? inviteLabel(row.owner_name, row.owner_email) : "Someone";
  return {
    id: `team_invite:${row.id}`,
    type: "team_invite",
    title: `${inviter} invited you to their team as ${role}`,
    body: "Accept or decline this invite.",
    href: "/app/settings",
    created_at: row.created_at,
    locked: false,
    role,
    invite_id: row.id,
  };
}

export function accountNotification(row: AccountNotificationRow): AppNotification {
  return {
    id: row.id,
    type: row.type,
    title: row.title,
    body: row.body,
    href: row.href,
    created_at: row.created_at,
    locked: false,
  };
}
