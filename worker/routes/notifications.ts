import { Hono } from "hono";
import { listPendingInviteNotices } from "../db/ops";
import { listAccountNotifications } from "../db/paused-hits";
import { requireUser } from "../lib/access";
import { accountNotification, teamInviteNotification } from "../lib/notifications";
import type { Env } from "../types";

const notifications = new Hono<{ Bindings: Env }>();

notifications.get("/", async (c) => {
  const session = await requireUser(c);
  if (!session) return c.json({ error: "Unauthorized" }, 401);
  const [invites, stored] = await Promise.all([
    listPendingInviteNotices(c.env.DB, session.email),
    listAccountNotifications(c.env.DB, session.account_id),
  ]);
  const items = [
    ...invites.map((row) => teamInviteNotification(row, session.email_verified)),
    ...stored.map(accountNotification),
  ].sort((a, b) => b.created_at - a.created_at);
  return c.json({ unread: items.length, items });
});

export { notifications };
