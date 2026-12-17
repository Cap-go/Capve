import {
  addZonesToBlacklist,
  listDueAutomationRules,
  markRuleRun,
  type AutomationRule,
} from "../db/automation";
import {
  chunkWindows,
  createReportQueryBudget,
  D1QueryBudget,
  getGroupedReport,
  getReportQueryBudget,
} from "../db/reports";
import { getAccountTimezone } from "../db/settings";
import { timeZoneOffsetMinutes } from "../lib/timezone";
import { postToGrokBot, webhookHeaders } from "../lib/agent-webhook";
import { sendEmail } from "../lib/email";
import { computeMetrics } from "../lib/metrics";
import { parseHttpUrl } from "../lib/urls";
import type { Env } from "../types";
import type { ScheduledJob } from "./index";

const HOUR_MS = 60 * 60 * 1000;
/** Rules evaluated per cron run; the rest follow on the next runs (least recently run first). */
const RULES_PER_RUN = 50;

export type RuleEvaluation = {
  rule_id: string;
  fired: boolean;
  message: string | null;
  /** zone_blacklist: zones newly blacklisted by this run. */
  blacklisted: string[];
  notified: { email: boolean; webhook: boolean };
};

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
}

async function notify(
  env: Env,
  rule: AutomationRule,
  message: string,
  now: number,
  payload: Record<string, unknown>,
): Promise<{ email: boolean; webhook: boolean }> {
  const sent = { email: false, webhook: false };
  const appUrl = (env.APP_URL ?? "").replace(/\/$/, "");
  if (rule.notify_email) {
    try {
      await sendEmail(env, {
        to: rule.notify_email,
        subject: `Capve: ${rule.name}`,
        text: `${message}\n\n${appUrl}/app\n\n— Capve`,
        html: `<p>${escapeHtml(message).replace(/\n/g, "<br>")}</p><p><a href="${escapeHtml(appUrl)}/app">Open Capve</a></p>`,
      });
      sent.email = true;
    } catch (err) {
      console.error(`[automation] email failed for ${rule.id}`, err);
    }
  }
  if (rule.webhook_url && parseHttpUrl(rule.webhook_url)) {
    try {
      const event = {
        event_id: crypto.randomUUID(),
        event_type: rule.kind === "alert" ? "campaign.alert" : "zones.blacklisted",
        rule_id: rule.id,
        campaign_id: rule.program_id,
        window_start_ms: now - rule.window_hours * HOUR_MS,
        window_end_ms: now,
      };
      if (rule.grok_bot_key_encrypted !== null) {
        // Never feed user-supplied names, ad parameters or event labels to the bot.
        sent.webhook = await postToGrokBot(env, rule, {
          ...event,
          ...(rule.kind === "alert"
            ? { metrics: payload.metrics, thresholds: payload.thresholds }
            : { newly_blacklisted: Array.isArray(payload.zones) ? payload.zones.length : 0, min_clicks: rule.min_clicks }),
        });
      } else {
        const body = JSON.stringify({ ...event, rule_name: rule.name, kind: rule.kind, message, ...payload });
        const res = await fetch(rule.webhook_url, {
          method: "POST",
          headers: await webhookHeaders(env, rule, body),
          body,
          signal: AbortSignal.timeout(5000),
        });
        sent.webhook = res.ok;
      }
    } catch {
      console.error(`[automation] webhook failed for ${rule.id}`);
    }
  }
  return sent;
}

function estimateRuleD1Calls(rule: AutomationRule, now: number): number {
  const from = now - rule.window_hours * HOUR_MS;
  const clickChunks = chunkWindows(from, now).length;
  const runsReport =
    (rule.kind === "zone_blacklist" && Boolean(rule.dimension)) || rule.kind === "alert";
  // reportProgramIds (1) + 7d click scans + convertedQueries (1) + convRows (1) + costCurrencies (1)
  const reportCalls = runsReport ? 1 + clickChunks + 3 : 0;
  const blacklistCalls = rule.kind === "zone_blacklist" && rule.dimension ? 1 : 0;
  // Euro profit may read revenue by day and the newest stored ECB rate.
  const euroCalls = runsReport ? 2 : 0;
  // getAccountTimezone (1) + report + optional addZonesToBlacklist + markRuleRun (1)
  return 1 + reportCalls + blacklistCalls + 1 + euroCalls;
}

/** Evaluates one rule over its last `window_hours`, blacklists zones and sends alerts. */
export async function evaluateAutomationRule(
  env: Env,
  rule: AutomationRule,
  now = Date.now(),
  budget: D1QueryBudget = getReportQueryBudget(env),
): Promise<RuleEvaluation> {
  budget.assertAvailable(estimateRuleD1Calls(rule, now));
  const from = now - rule.window_hours * HOUR_MS;
  // Reserve timezone, optional blacklist write, and mandatory markRuleRun cooldown update
  // synchronously before the first await so concurrent MCP calls can never send notifications
  // without holding budget for `markRuleRun`.
  const blacklistCalls = rule.kind === "zone_blacklist" && rule.dimension ? 1 : 0;
  budget.reserve(1 + blacklistCalls + 1);
  const window = {
    campaign_id: rule.program_id,
    from,
    to: now,
    tz_offset_minutes: timeZoneOffsetMinutes(await getAccountTimezone(env.DB, rule.user_id), from),
    query_budget: budget,
  };
  const result: RuleEvaluation = {
    rule_id: rule.id,
    fired: false,
    message: null,
    blacklisted: [],
    notified: { email: false, webhook: false },
  };

  if (rule.kind === "zone_blacklist" && rule.dimension) {
    const minClicks = Math.max(rule.min_clicks ?? 1, 1);
    const rows = await getGroupedReport(env.DB, rule.user_id, rule.dimension, {
      ...window,
      storage_env: env,
    });
    const losers = rows.filter((row) => {
      if (row.key == null || row.key === "" || row.metrics.clicks < minClicks) return false;
      const conversions = rule.event ? (row.events[rule.event] ?? 0) : row.metrics.leads;
      return conversions === 0;
    });
    const goal = rule.event ?? "conversions";
    result.blacklisted = await addZonesToBlacklist(
      env.DB,
      { user_id: rule.user_id, program_id: rule.program_id, dimension: rule.dimension, rule_id: rule.id },
      losers.map((row) => ({
        value: row.key as string,
        reason: `${row.metrics.clicks} clicks, 0 ${goal} in ${rule.window_hours}h`,
      })),
    );
    if (result.blacklisted.length > 0) {
      result.fired = true;
      result.message = `${rule.name}: blacklisted ${result.blacklisted.length} ${rule.dimension} value(s) with >= ${minClicks} clicks and 0 ${goal} in the last ${rule.window_hours}h:\n${result.blacklisted.join("\n")}`;
      result.notified = await notify(env, rule, result.message, now, {
        campaign_id: rule.program_id,
        dimension: rule.dimension,
        zones: result.blacklisted,
        min_clicks: minClicks,
        conversion_event: rule.event,
      });
    }
  } else if (rule.kind === "alert") {
    const cooling = rule.last_fired_at != null && now - rule.last_fired_at < rule.window_hours * HOUR_MS;
    const [row] = await getGroupedReport(env.DB, rule.user_id, "campaign", {
      ...window,
      storage_env: env,
    });
    const metrics =
      row?.metrics ?? computeMetrics({ clicks: 0, lp_clicks: 0, leads: 0, revenue_cents: 0, cost_cents: 0 });
    const conditions: boolean[] = [];
    if (rule.roi_below != null) conditions.push(metrics.roi != null && metrics.roi < rule.roi_below);
    if (rule.spend_above_cents != null) conditions.push(metrics.cost_cents > rule.spend_above_cents);
    if (!cooling && conditions.length > 0 && conditions.every(Boolean)) {
      result.fired = true;
      const money = (cents: number) => (cents / 100).toFixed(2);
      result.message = `${rule.name}: last ${rule.window_hours}h — cost ${money(metrics.cost_cents)}, revenue ${money(metrics.revenue_cents)}, ROI ${metrics.roi ?? "n/a"}%, clicks ${metrics.clicks}, conversions ${metrics.leads}.`;
      result.notified = await notify(env, rule, result.message, now, {
        campaign_id: rule.program_id,
        metrics,
        thresholds: { roi_below: rule.roi_below, spend_above_cents: rule.spend_above_cents },
        events: row?.events ?? {},
      });
    }
  }

  await markRuleRun(env.DB, rule.id, now, result.fired);
  return result;
}

/** Cron entry point: evaluates due rules of active campaigns within the configured D1 budget. */
export async function runAutomationRules(env: Env, now = Date.now()): Promise<RuleEvaluation[]> {
  const budget = createReportQueryBudget(env.REPORT_MAX_D1_QUERIES);
  if (!budget.canReserve(1)) return [];
  budget.reserve(1);
  const rules = await listDueAutomationRules(env.DB, RULES_PER_RUN);
  const results: RuleEvaluation[] = [];
  for (const rule of rules) {
    // Defer rules that do not fit in the remaining invocation budget so `last_run_at` stays
    // untouched and the next scheduled tick picks them up first.
    if (!budget.canReserve(estimateRuleD1Calls(rule, now))) continue;
    try {
      results.push(await evaluateAutomationRule(env, rule, now, budget));
    } catch (err) {
      console.error(`[automation] rule ${rule.id} failed`, err);
    }
  }
  return results;
}

export const automationJob: ScheduledJob = {
  name: "automation-rules",
  run: (env, controller) => runAutomationRules(env, controller.scheduledTime),
};
