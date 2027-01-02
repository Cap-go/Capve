import {
  claimPausedHitAlert,
  createAccountNotification,
  listPausedAlertCandidates,
} from "../db/paused-hits";
import { listAutomationRules } from "../db/automation";
import { postToGrokBot, webhookHeaders } from "../lib/agent-webhook";
import { sendEmail } from "../lib/email";
import { parseHttpUrl } from "../lib/urls";
import type { Env } from "../types";
import type { ScheduledJob } from "./index";

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

async function notifyChannels(
  env: Env,
  input: {
    userId: string;
    programId: string;
    programName: string;
    hits: number;
    day: string;
    now: number;
  },
): Promise<void> {
  const appUrl = (env.APP_URL ?? "").replace(/\/$/, "");
  const href = `/app/campaigns/${input.programId}`;
  const visits = input.hits === 1 ? "visit" : "visits";
  const message = `Paused in Capve but still receiving traffic (${input.hits} ${visits} on ${input.day}). Traffic is still tracked. Resume it, or pause it on the advertising platform.`;

  await createAccountNotification(env.DB, {
    userId: input.userId,
    type: "paused_traffic",
    title: `Paused in Capve but still receiving traffic`,
    body: `"${input.programName}": ${message}`,
    href,
    programId: input.programId,
    createdAt: input.now,
  });

  const rules = await listAutomationRules(env.DB, input.userId, input.programId);
  const alertRules = rules.filter(
    (rule) => rule.enabled && rule.kind === "alert" && (rule.notify_email || rule.webhook_url),
  );

  for (const rule of alertRules) {
    if (rule.notify_email) {
      try {
        await sendEmail(env, {
          to: rule.notify_email,
          subject: `Capve: paused traffic on ${input.programName}`,
          text: `${message}\n\n${appUrl}${href}\n\n— Capve`,
          html: `<p>${escapeHtml(message).replace(/\n/g, "<br>")}</p><p><a href="${escapeHtml(appUrl + href)}">Open campaign</a></p>`,
        });
      } catch (err) {
        console.error("[paused-alerts] email failed", err instanceof Error ? err.name : "error");
      }
    }
    if (rule.webhook_url && parseHttpUrl(rule.webhook_url)) {
      try {
        const event = {
          event_id: crypto.randomUUID(),
          event_type: "campaign.paused_traffic",
          rule_id: rule.id,
          campaign_id: input.programId,
          day: input.day,
          hits: input.hits,
          window_end_ms: input.now,
        };
        if (rule.grok_bot_key_encrypted !== null) {
          await postToGrokBot(env, rule, { ...event, hits: input.hits });
        } else {
          const body = JSON.stringify({
            ...event,
            rule_name: rule.name,
            kind: "paused_traffic",
            message,
          });
          await fetch(rule.webhook_url, {
            method: "POST",
            headers: await webhookHeaders(env, rule, body),
            body,
            signal: AbortSignal.timeout(5000),
          });
        }
      } catch {
        console.error("[paused-alerts] webhook failed", rule.id);
      }
    }
  }
}

/** Scan paused campaigns that received traffic today and fire one alert each. */
export async function runPausedTrafficAlerts(env: Env, now = Date.now()): Promise<{ alerted: number }> {
  const candidates = await listPausedAlertCandidates(env.DB, now);
  let alerted = 0;
  for (const candidate of candidates) {
    const claimed = await claimPausedHitAlert(env.DB, candidate.program_id, candidate.day, now);
    if (!claimed) continue;
    try {
      await notifyChannels(env, {
        userId: candidate.user_id,
        programId: candidate.program_id,
        programName: candidate.name,
        hits: candidate.hits,
        day: candidate.day,
        now,
      });
      alerted += 1;
    } catch (err) {
      console.error("[paused-alerts] notify failed", {
        programId: candidate.program_id,
        reason: err instanceof Error ? err.name : "error",
      });
    }
  }
  return { alerted };
}

export const pausedTrafficAlertsJob: ScheduledJob = {
  name: "paused-traffic-alerts",
  run: (env) => runPausedTrafficAlerts(env),
};
