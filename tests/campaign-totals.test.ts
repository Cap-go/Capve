import { describe, expect, it } from "vitest";
import { formatMoney, formatMoneyTotals } from "../src/lib/api";
import {
  BLANK_COUNT,
  campaignCountTotals,
  formatCount,
  formatImportedCount,
  sumReportCounts,
  type CountReport,
} from "../src/lib/campaign-totals";
import { totalEventCostCents } from "../shared/event-cost";

function report(patch: {
  clicks?: number;
  leads?: number;
  registration?: number;
  ftd?: number;
  impressions?: number | null;
}): CountReport {
  return {
    metrics: { clicks: patch.clicks ?? 0, leads: patch.leads ?? 0 },
    events: { registration: patch.registration ?? 0, ftd: patch.ftd ?? 0 },
    impressions: patch.impressions === undefined ? null : patch.impressions,
  };
}

describe("campaign table count totals", () => {
  const reports = new Map<string, CountReport>([
    ["eur", report({ clicks: 12_345, leads: 80, registration: 1_200, ftd: 40, impressions: 50_000 })],
    ["usd", report({ clicks: 678, leads: 7, registration: 30, ftd: 2, impressions: null })],
    ["paused", report({ clicks: 9_000, leads: 1, registration: 10, ftd: 1, impressions: 100 })],
  ]);

  it("sums clicks, registrations, FTD, conversions and imported impressions for the filtered campaigns", () => {
    const filtered = [{ id: "eur" }, { id: "usd" }];
    expect(campaignCountTotals(filtered, reports)).toEqual({
      clicks: 13_023,
      registrations: 1_230,
      ftd: 42,
      conversions: 87,
      impressions: 50_000,
    });
  });

  it("keeps a paused campaign out when the status filter dropped it, and includes every filtered page", () => {
    const filtered = [{ id: "eur" }, { id: "usd" }];
    const firstPage = filtered.slice(0, 1);
    expect(campaignCountTotals(filtered, reports).clicks).toBe(13_023);
    expect(campaignCountTotals(firstPage, reports).clicks).toBe(12_345);
    expect(campaignCountTotals([{ id: "paused" }], reports).ftd).toBe(1);
  });

  it("skips a campaign that has no report yet and does not turn a missing import into zero impressions", () => {
    expect(campaignCountTotals([{ id: "missing" }, { id: "usd" }], reports)).toEqual({
      clicks: 678,
      registrations: 30,
      ftd: 2,
      conversions: 7,
      impressions: null,
    });
  });

  it("sums impressions only from campaigns that imported them", () => {
    expect(
      campaignCountTotals(
        [{ id: "a" }, { id: "b" }, { id: "c" }],
        new Map([
          ["a", report({ impressions: 1_000 })],
          ["b", report({ impressions: null })],
          ["c", report({ impressions: 2_345 })],
        ]),
      ).impressions,
    ).toBe(3_345);
  });

  it("formats counts with thousands separators and leaves a missing import as a dash", () => {
    expect(formatCount(13_023)).toBe("13,023");
    expect(formatCount(1_000_000)).toBe("1,000,000");
    expect(formatCount(0)).toBe("0");
    expect(formatImportedCount(null)).toBe(BLANK_COUNT);
    expect(formatImportedCount(50_000)).toBe("50,000");
  });

  it("does not add euro amounts to dollar amounts", () => {
    expect(formatMoneyTotals({ EUR: 17_847, USD: 50_130 })).toBe(
      `${formatMoney(17_847, "EUR")} + ${formatMoney(50_130, "USD")}`,
    );
  });

  it("leaves Reg cost and FTD cost as spend divided by the summed count", () => {
    const rows = [
      { spendEurCents: 10_000, registrations: 2, ftd: 1 },
      { spendEurCents: 5_000, registrations: 2, ftd: 0 },
    ];
    expect(rows.reduce((sum, row) => sum + row.registrations, 0)).toBe(4);
    expect(rows.reduce((sum, row) => sum + row.ftd, 0)).toBe(1);
    expect(totalEventCostCents(rows.map((row) => ({ spendEurCents: row.spendEurCents, count: row.registrations })))).toBe(3_750);
    expect(totalEventCostCents(rows.map((row) => ({ spendEurCents: row.spendEurCents, count: row.ftd })))).toBe(15_000);
  });
});

describe("report count totals", () => {
  it("sums clicks, landing-page clicks, unique clicks, bots, conversions and each event", () => {
    const totals = sumReportCounts([
      {
        clicks: 1_000,
        lpClicks: 400,
        conversions: 10,
        uniqueClicks: 800,
        botClicks: 5,
        events: { registration: 12, ftd: 3, deposit: 1 },
      },
      {
        clicks: 250,
        lpClicks: 20,
        conversions: 2,
        uniqueClicks: 200,
        botClicks: 0,
        events: { registration: 4, ftd: 1 },
      },
    ]);
    expect(totals).toEqual({
      clicks: 1_250,
      lpClicks: 420,
      conversions: 12,
      uniqueClicks: 1_000,
      botClicks: 5,
      events: { registration: 16, ftd: 4, deposit: 1 },
    });
    expect(formatCount(totals.clicks)).toBe("1,250");
    expect(formatCount(totals.events.registration)).toBe("16");
  });

  it("treats a missing event as zero and does not invent a summed rate", () => {
    const totals = sumReportCounts([
      { clicks: 10, lpClicks: 1, conversions: 1, events: { ftd: 1 } },
      { clicks: 5, lpClicks: 0, conversions: 0 },
    ]);
    expect(totals.events).toEqual({ ftd: 1 });
    expect(totals).not.toHaveProperty("cr");
    expect(totals).not.toHaveProperty("roi");
  });
});
