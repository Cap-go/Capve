import { describe, expect, it } from "vitest";
import {
  isSetupGuideSettled,
  resumeGettingStartedOnEntry,
  showGettingStartedInNav,
  type OnboardingStatus,
} from "../shared/onboarding";
import { DASHBOARD_PATHS, dashboardEntryHref, legacyDashboardRedirect, legacyDashboardHref } from "../src/lib/dashboard-route";
import { campaignHref } from "../src/lib/campaign-route";

function status(partial: Partial<OnboardingStatus> & Pick<OnboardingStatus, "steps">): OnboardingStatus {
  return {
    accountId: "acc",
    campaignId: null,
    nextStep: null,
    complete: false,
    dismissed: false,
    emailTips: false,
    ...partial,
  };
}

describe("getting started visibility", () => {
  it("keeps the guide for unfinished accounts without traffic", () => {
    const early = status({
      steps: { verify: true, campaign: true, click: false, conversion: false },
      nextStep: "click",
    });
    expect(isSetupGuideSettled(early)).toBe(false);
    expect(showGettingStartedInNav(early)).toBe(true);
    expect(resumeGettingStartedOnEntry(early)).toBe(true);
    expect(resumeGettingStartedOnEntry({ ...early, dismissed: true })).toBe(false);
    expect(showGettingStartedInNav(early)).toBe(true);
  });

  it("hides the Tracking item once setup is complete or the account has clicks/conversions", () => {
    const complete = status({
      complete: true,
      steps: { verify: true, campaign: true, click: true, conversion: true },
    });
    const withClick = status({
      steps: { verify: true, campaign: true, click: true, conversion: false },
      nextStep: "conversion",
    });
    const withConversion = status({
      steps: { verify: false, campaign: true, click: false, conversion: true },
      nextStep: "verify",
    });
    for (const settled of [complete, withClick, withConversion]) {
      expect(isSetupGuideSettled(settled)).toBe(true);
      expect(showGettingStartedInNav(settled)).toBe(false);
      expect(resumeGettingStartedOnEntry(settled)).toBe(false);
      expect(dashboardEntryHref(resumeGettingStartedOnEntry(settled), "", "")).toBe("/app/campaigns");
    }
  });

  it("keeps nav visibility independent of dismiss: settled cache, not entry-done", () => {
    const dismissedUnsettled = status({
      dismissed: true,
      steps: { verify: true, campaign: true, click: false, conversion: false },
      nextStep: "click",
    });
    expect(resumeGettingStartedOnEntry(dismissedUnsettled)).toBe(false);
    expect(showGettingStartedInNav(dismissedUnsettled)).toBe(true);
    expect(isSetupGuideSettled(dismissedUnsettled)).toBe(false);
  });
});

describe("dashboard URLs", () => {
  it("resumes onboarding for attribution parameters while preserving explicit legacy links", () => {
    const search = "?utm_source=newsletter&campaign=welcome";
    expect(legacyDashboardRedirect(search)).toBeNull();
    expect(dashboardEntryHref(true, search, "#setup")).toBe("/app/getting-started?utm_source=newsletter&campaign=welcome#setup");
    expect(dashboardEntryHref(false, search, "#setup")).toBe("/app/campaigns?utm_source=newsletter&campaign=welcome#setup");
    expect(legacyDashboardRedirect("?entity=billing&checkout=success")).toBe("/app/billing?checkout=success");
    expect(legacyDashboardRedirect("?id=prg_123&utm_source=email", "tracking")).toBe("/app/campaigns/prg_123/tracking?utm_source=email");
    expect(legacyDashboardRedirect("?id=prg_123")).toBe("/app/campaigns/prg_123/performance");
    expect(legacyDashboardRedirect("", "tracking")).toBe("/app/campaigns");
  });
  it("gives every page and campaign section a distinct path", () => {
    expect(new Set(Object.values(DASHBOARD_PATHS)).size).toBe(Object.keys(DASHBOARD_PATHS).length);
    expect(DASHBOARD_PATHS.billing).toBe("/app/billing");
    expect(DASHBOARD_PATHS.admin).toBe("/app/admin");
    expect(campaignHref("prg_123", "targeting")).toBe("/app/campaigns/prg_123/targeting");
    expect(campaignHref("prg_123", "clicklog")).toBe("/app/campaigns/prg_123/clicklog");
  });

  it("redirects old page links and preserves Checkout return parameters", () => {
    expect(legacyDashboardHref("?entity=billing&checkout=success")).toBe("/app/billing?checkout=success");
    expect(legacyDashboardHref("?entity=mcp")).toBe("/app/mcp");
    expect(legacyDashboardHref("?entity=sources")).toBe("/app/traffic-sources");
    expect(legacyDashboardHref("?entity=admin")).toBe("/app/admin");
    expect(legacyDashboardHref("")).toBe("/app/campaigns");
  });

  it("preserves campaign bookmarks and normalizes unknown page/section names", () => {
    expect(legacyDashboardHref("?id=prg_123", "tracking")).toBe("/app/campaigns/prg_123/tracking");
    expect(legacyDashboardHref("?entity=campaigns&id=prg_123")).toBe("/app/campaigns/prg_123/performance");
    expect(legacyDashboardHref("?id=prg_123", "unknown")).toBe("/app/campaigns/prg_123/performance");
    expect(legacyDashboardHref("?entity=unknown")).toBe("/app/campaigns");
    expect(legacyDashboardHref("?entity=constructor")).toBe("/app/campaigns");
    expect(legacyDashboardHref("", "tracking")).toBe("/app/campaigns");
    expect(campaignHref("a/b?x=1")).toBe("/app/campaigns/a%2Fb%3Fx%3D1/performance");
  });
});
