import type { Context } from "hono";
import { getUserById } from "../db/queries";
import type { Env } from "../types";
import { backgroundTasks } from "./background";
import { inviteLabel, sendEmail, teamInviteEmail } from "./email";

/** Queues the invite email after the response. A send failure does not roll back the invite. */
export function queueTeamInvite(
  c: Context<{ Bindings: Env }>,
  input: { accountId: string; fallbackEmail: string; to: string; role: "admin" | "viewer" },
): void {
  backgroundTasks(c)((async () => {
    const owner = await getUserById(c.env.DB, input.accountId);
    const inviter = inviteLabel(owner?.name, owner?.email || input.fallbackEmail);
    const mail = teamInviteEmail(c.env.APP_URL, { inviter, role: input.role });
    await sendEmail(c.env, { to: input.to, ...mail });
  })());
}
