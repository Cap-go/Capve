import { Hono } from "hono";
import { listPendingInviteNotices } from "../db/ops";
import { requireUser } from "../lib/access";
import { teamInviteNotification } from "../lib/notifications";
import type { Env } from "../types";

const notifications = new Hono<{ Bindings: Env }>();

notifications.get("/", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  // One indexed lookup on team_members(email, accepted_at). Pending invites are the unread set.
  const rows = await listPendingInviteNotices(c.env.DB, session.email);
  const items = rows.map((row) => teamInviteNotification(row, session.email_verified));
  return c.json({ unread: items.length, items });
});

export { notifications };
