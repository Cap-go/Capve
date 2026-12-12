import { approvedStatusSql } from "./metrics";
import { ONBOARDING_STEPS, type OnboardingStatus } from "../../shared/onboarding";
import type { Env } from "../types";
import { isWaeReadReady, queryWaeProgramsWithRealClicks, resolveClickStorageMode } from "./wae-clicks";

/** Progress comes from one real campaign's funnel, never from clicking a checkbox. */
export async function onboardingStatus(
  db: D1Database,
  accountId: string,
  env?: Env,
): Promise<OnboardingStatus> {
  return (await onboardingSnapshot(db, accountId, env)).status;
}

/** Keep the email clock and consent flags in the same database observation. */
export async function onboardingSnapshot(
  db: D1Database,
  accountId: string,
  env?: Env,
): Promise<{ status: OnboardingStatus; consentAt: number | null }> {
  const [accountRes, campaignRes] = await db.batch([
    db.prepare(`SELECT u.email_verified, o.dismissed, o.email_tips, o.consent_at
      FROM users u LEFT JOIN account_onboarding o ON o.account_id = u.id WHERE u.id = ?`)
      .bind(accountId),
    // Prefer the furthest-along campaign so unrelated clicks/conversions cannot complete the funnel.
    // Exclude synthetic report-preview records created by POST /api/programs/:id/test-funnel so live
    // integration onboarding still verifies a real tracking redirect and network postback.
    db.prepare(`SELECT p.id,
      EXISTS (SELECT 1 FROM clicks c WHERE c.program_id = p.id AND c.is_bot = 0
        AND COALESCE(c.user_agent, '') != 'Capve Funnel Test') AS has_click,
      EXISTS (SELECT 1 FROM conversions v JOIN clicks c ON c.id = v.click_id
        WHERE c.program_id = p.id AND v.program_id = p.id AND c.is_bot = 0
          AND COALESCE(c.user_agent, '') != 'Capve Funnel Test'
          AND ${approvedStatusSql("v")}) AS has_conversion
      FROM programs p WHERE p.user_id = ? AND p.status != 'archived'
      ORDER BY has_conversion DESC, has_click DESC, p.created_at ASC, p.id ASC LIMIT 1`)
      .bind(accountId),
  ]);
  const account = (accountRes.results?.[0] as { email_verified: number; dismissed: number | null; email_tips: number | null; consent_at: number | null } | undefined) ?? null;
  let campaign = (campaignRes.results?.[0] as { id: string; has_click: number; has_conversion: number } | undefined) ?? null;

  // When WAE-only or R2-archived click storage is active and D1 has no non-conversion click yet,
  // check WAE + archived days so real clicks complete the onboarding click milestone.
  if (campaign && !campaign.has_click && env) {
    let clickedProgramId: string | null = null;
    if (resolveClickStorageMode(env) === "wae" && isWaeReadReady(env)) {
      const programsRes = await db
        .prepare(
          "SELECT id FROM programs WHERE user_id = ? AND status != 'archived' ORDER BY created_at ASC, id ASC",
        )
        .bind(accountId)
        .all<{ id: string }>();
      const programIds = (programsRes.results ?? []).map((r) => r.id);
      if (programIds.length > 0) {
        try {
          for (let i = 0; i < programIds.length && !clickedProgramId; i += 50) {
            const chunk = programIds.slice(i, i + 50);
            const waeHit = await queryWaeProgramsWithRealClicks(env, chunk);
            clickedProgramId = chunk.find((pid) => waeHit.has(pid)) ?? null;
          }
        } catch {
          // Treat WAE query errors/timeouts as unavailable and fall through to archive check.
        }
      }
    }
    if (!clickedProgramId && env.CLICKS_ARCHIVE) {
      try {
        const archHit = await db
          .prepare(
            `SELECT a.program_id
             FROM click_archive_days a
             JOIN programs p ON p.id = a.program_id
             WHERE p.user_id = ? AND p.status != 'archived' AND a.real_clicks_count > 0
             ORDER BY p.created_at ASC, p.id ASC
             LIMIT 1`,
          )
          .bind(accountId)
          .first<{ program_id: string }>();
        if (archHit?.program_id) clickedProgramId = archHit.program_id;
      } catch {
        // Table not migrated in minimal test schemas.
      }
    }
    if (clickedProgramId) {
      campaign = { ...campaign, id: clickedProgramId, has_click: 1 };
    }
  }

  const steps = {
    verify: account?.email_verified === 1,
    campaign: !!campaign,
    click: !!campaign?.has_click,
    conversion: !!campaign?.has_conversion,
  };
  const nextStep = ONBOARDING_STEPS.find((step) => !steps[step]) ?? null;
  return { consentAt: account?.consent_at ?? null, status: {
    accountId, campaignId: campaign?.id ?? null, steps, nextStep, complete: nextStep === null,
    dismissed: account?.dismissed === 1, emailTips: account?.email_tips === 1,
  } };
}
