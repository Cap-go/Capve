import { describe, expect, it } from "vitest";
import {
  fetchCampaignReport,
  refreshErrorMessage,
  ReportRefreshMemory,
  shouldApplyReportResult,
  StatsRequestGate,
  type ReportLoadSnapshot,
} from "../src/lib/campaign-report-refresh";

function snapshot(patch: Partial<ReportLoadSnapshot> = {}): ReportLoadSnapshot {
  return {
    epoch: 0,
    period: "2026-11-01|2026-11-23",
    account: "acct",
    userId: "user",
    inCampaign: false,
    page: "campaigns",
    locked: false,
    ...patch,
  };
}

describe("campaign report refresh", () => {
  it("aborts the previous stats request so a late result cannot replace a newer one", async () => {
    const gate = new StatsRequestGate();
    const first = gate.begin();
    let resolveFirst: (rows: string[]) => void = () => {};
    const firstResult = fetchCampaignReport(
      () => new Promise((resolve) => {
        resolveFirst = resolve;
      }),
      first.signal,
      { waits: [] },
    );

    const second = gate.begin();
    expect(first.signal.aborted).toBe(true);
    expect(shouldApplyReportResult(gate, first.id, first.signal)).toBe(false);
    expect(shouldApplyReportResult(gate, second.id, second.signal)).toBe(true);

    resolveFirst(["stale"]);
    expect(await firstResult).toEqual({ ok: false, aborted: true });

    const fresh = await fetchCampaignReport(async () => ["fresh"], second.signal, { waits: [] });
    expect(fresh).toEqual({ ok: true, rows: ["fresh"] });
    expect(shouldApplyReportResult(gate, second.id, second.signal)).toBe(true);
    expect(shouldApplyReportResult(gate, first.id, first.signal)).toBe(false);
  });

  it("does not retry after the refresh is aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = await fetchCampaignReport(
      async () => {
        calls += 1;
        controller.abort();
        throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
      },
      controller.signal,
      { waits: [0, 0], sleep: async () => {} },
    );
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: false, aborted: true });
  });

  it("stops waiting to retry once the request is aborted", async () => {
    const controller = new AbortController();
    let calls = 0;
    const result = await fetchCampaignReport(
      async () => {
        calls += 1;
        throw new Error("try again");
      },
      controller.signal,
      {
        waits: [50, 50],
        sleep: async () => {
          controller.abort();
        },
      },
    );
    expect(calls).toBe(1);
    expect(result).toEqual({ ok: false, aborted: true });
  });

  it("returns the new stats rows after a successful refresh", async () => {
    const result = await fetchCampaignReport(
      async () => [{ clicks: 4, registrations: 2 }],
      new AbortController().signal,
      { waits: [] },
    );
    expect(result).toEqual({ ok: true, rows: [{ clicks: 4, registrations: 2 }] });
  });

  it("reports a failure after the retries and leaves the caller able to try again", async () => {
    let calls = 0;
    const result = await fetchCampaignReport(
      async () => {
        calls += 1;
        throw new Error("Request failed");
      },
      new AbortController().signal,
      { waits: [0, 0], sleep: async () => {} },
    );
    expect(calls).toBe(3);
    expect(result).toEqual({ ok: false, aborted: false, error: "Request failed" });
  });

  it("keeps the current rows for a refresh, including the strict-mode effect replay", () => {
    const memory = new ReportRefreshMemory();
    expect(memory.keepRows(snapshot())).toBe(false);
    expect(memory.keepRows(snapshot())).toBe(false);
    expect(memory.keepRows(snapshot({ epoch: 1 }))).toBe(true);
    expect(memory.keepRows(snapshot({ epoch: 1 }))).toBe(true);
  });

  it("drops kept rows when the period, account, or page changes after a refresh", () => {
    const memory = new ReportRefreshMemory();
    memory.keepRows(snapshot());
    expect(memory.keepRows(snapshot({ epoch: 1 }))).toBe(true);
    expect(memory.keepRows(snapshot({ epoch: 1, period: "|" }))).toBe(false);
    expect(memory.keepRows(snapshot({ epoch: 2, period: "|" }))).toBe(true);
    expect(memory.keepRows(snapshot({ epoch: 2, period: "|", account: "other" }))).toBe(false);
    expect(memory.keepRows(snapshot({ epoch: 3, period: "|", account: "other" }))).toBe(true);
    expect(memory.keepRows(snapshot({ epoch: 3, period: "|", account: "other", inCampaign: true }))).toBe(false);
    expect(memory.keepRows(snapshot({ epoch: 3, period: "|", account: "other" }))).toBe(false);
    expect(memory.keepRows(snapshot({ epoch: 4, period: "|", account: "other", userId: "someone-else" }))).toBe(false);
  });

  it("does not show a postback key when the refresh fails", () => {
    expect(refreshErrorMessage(new Error("postback rejected key=secret-value"))).toBe(
      "Could not refresh campaign data.",
    );
    expect(refreshErrorMessage(new Error("Request failed"))).toBe("Request failed");
    expect(refreshErrorMessage("nope")).toBe("Could not refresh campaign data.");
  });
});
