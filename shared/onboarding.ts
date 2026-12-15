export const ONBOARDING_STEPS = ["verify", "campaign", "click", "conversion"] as const;
export type OnboardingStep = typeof ONBOARDING_STEPS[number];
export type OnboardingStatus = {
  accountId: string;
  campaignId: string | null;
  steps: Record<OnboardingStep, boolean>;
  nextStep: OnboardingStep | null;
  complete: boolean;
  dismissed: boolean;
  emailTips: boolean;
};
export type OnboardingPreferences = { dismissed?: boolean; emailTips?: boolean };

/** Checklist finished, or the account already has real traffic (a campaign click or conversion). */
export function isSetupGuideSettled(
  status: Pick<OnboardingStatus, "complete"> & { steps?: OnboardingStatus["steps"] | null },
): boolean {
  return Boolean(status.complete || status.steps?.click || status.steps?.conversion);
}

/** Keep Getting started in the Tracking nav until the account is settled. */
export function showGettingStartedInNav(
  status: Pick<OnboardingStatus, "complete"> & { steps?: OnboardingStatus["steps"] | null },
): boolean {
  return !isSetupGuideSettled(status);
}

/** `/app` resumes the guide only while setup is unfinished and the owner has not skipped it. */
export function resumeGettingStartedOnEntry(
  status: Pick<OnboardingStatus, "complete" | "dismissed"> & { steps?: OnboardingStatus["steps"] | null },
): boolean {
  return !status.dismissed && showGettingStartedInNav(status);
}
