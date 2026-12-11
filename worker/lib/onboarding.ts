import { approvedStatusSql } from "./metrics";
import { ONBOARDING_STEPS, type OnboardingStatus } from "../../shared/onboarding";

/** Progress comes from one real campaign's funnel, never from clicking a checkbox. */
export async function onboardingStatus(db: D1Database, accountId: string): Promise<OnboardingStatus> {
  return (await onboardingSnapshot(db, accountId)).status;
}

/** Keep the email clock and consent flags in the same database observation. */
export async function onboardingSnapshot(db: D1Database, accountId: string): Promise<{ status: OnboardingStatus; consentAt: number | null }> {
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
          AND NOT (v.event = 'test' AND v.order_id LIKE 'test_%')
          AND ${approvedStatusSql("v")}) AS has_conversion
      FROM programs p WHERE p.user_id = ? AND p.status != 'archived'
      ORDER BY has_conversion DESC, has_click DESC, p.created_at ASC, p.id ASC LIMIT 1`)
      .bind(accountId),
  ]);
  const account = (accountRes.results?.[0] as { email_verified: number; dismissed: number | null; email_tips: number | null; consent_at: number | null } | undefined) ?? null;
  const campaign = (campaignRes.results?.[0] as { id: string; has_click: number; has_conversion: number } | undefined) ?? null;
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
