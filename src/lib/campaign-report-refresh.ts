/** One in-flight campaign-stats load. A newer load aborts the previous one. */
export class StatsRequestGate {
  private current = 0;
  private controller: AbortController | null = null;

  begin(): { id: number; signal: AbortSignal } {
    this.abort();
    const controller = new AbortController();
    this.controller = controller;
    this.current += 1;
    return { id: this.current, signal: controller.signal };
  }

  isCurrent(id: number): boolean {
    return id === this.current;
  }

  abort(): void {
    this.controller?.abort();
  }
}

/** Latest id only, and not a request we already aborted. */
export function shouldApplyReportResult(
  gate: { isCurrent(id: number): boolean },
  id: number,
  signal: AbortSignal,
): boolean {
  return gate.isCurrent(id) && !signal.aborted;
}

export function campaignReportPeriodKey(range: { from?: number | string; to?: number | string }): string {
  return `${range.from ?? ""}|${range.to ?? ""}`;
}

export type ReportLoadSnapshot = {
  epoch: number;
  period: string;
  account: string;
  userId: string;
  inCampaign: boolean;
  page: string;
  locked: boolean;
};

/**
 * Remembers which stats load was a manual refresh.
 * A second call with the same snapshot still keeps rows, so React Strict Mode's
 * extra effect run does not blank the table. A later change of period, account,
 * user, or page does not.
 */
export class ReportRefreshMemory {
  private prev: ReportLoadSnapshot | null = null;
  private refreshEpoch: number | null = null;

  keepRows(next: ReportLoadSnapshot): boolean {
    const onList = next.page === "campaigns" && !next.inCampaign && !next.locked && next.userId !== "";
    const otherChanged =
      this.prev === null ||
      this.prev.period !== next.period ||
      this.prev.account !== next.account ||
      this.prev.userId !== next.userId ||
      this.prev.inCampaign !== next.inCampaign ||
      this.prev.page !== next.page ||
      this.prev.locked !== next.locked;
    const epochAdvanced = this.prev !== null && this.prev.epoch !== next.epoch;
    if (next.epoch > 0 && epochAdvanced && !otherChanged && onList) this.refreshEpoch = next.epoch;
    else if (otherChanged || !onList) this.refreshEpoch = null;
    const keep = this.refreshEpoch === next.epoch && onList && !otherChanged;
    this.prev = next;
    return keep;
  }
}

export function isAbortError(err: unknown): boolean {
  return typeof err === "object" && err !== null && "name" in err && (err as { name: unknown }).name === "AbortError";
}

/** Shown beside the refresh button. Never echo a postback key. */
export function refreshErrorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message.trim() : "";
  if (!message || message.length > 180 || /key\s*=/i.test(message)) return "Could not refresh campaign data.";
  return message;
}

export type ReportLoadResult<T> =
  | { ok: true; rows: T }
  | { ok: false; aborted: true }
  | { ok: false; aborted: false; error: string };

const DEFAULT_RETRY_MS = [400, 1000, 2000];

export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => finish();
    const timer = setTimeout(finish, ms);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve();
    }
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Load campaign stats, retrying transient failures.
 * An aborted signal returns `{ aborted: true }` and does not retry.
 */
export async function fetchCampaignReport<T>(
  load: (signal: AbortSignal) => Promise<T>,
  signal: AbortSignal,
  options?: {
    waits?: number[];
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  },
): Promise<ReportLoadResult<T>> {
  const waits = options?.waits ?? DEFAULT_RETRY_MS;
  const sleep = options?.sleep ?? abortableDelay;
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (signal.aborted) return { ok: false, aborted: true };
    try {
      const rows = await load(signal);
      if (signal.aborted) return { ok: false, aborted: true };
      return { ok: true, rows };
    } catch (err) {
      if (signal.aborted || isAbortError(err)) return { ok: false, aborted: true };
      if (attempt === waits.length) return { ok: false, aborted: false, error: refreshErrorMessage(err) };
      await sleep(waits[attempt] ?? 0, signal);
    }
  }
  return { ok: false, aborted: true };
}
