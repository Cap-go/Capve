export const VERIFIED_ARCHIVE_CHUNK_SIZE: number;

export function retryDelayMs(
  res: { headers?: { get(name: string): string | null } } | null | undefined,
  attempt: number,
  now?: number,
): number;

export function runVerifyR2Archives(options?: {
  accountId?: string;
  apiToken?: string;
  dbId?: string;
  bucket?: string;
  concurrency?: number | string;
  maxRetries?: number | string;
  dryRun?: boolean;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  nowFn?: () => number;
  log?: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}): Promise<{
  skipped: boolean;
  verifiedKeys: number;
  verifiedDays: number;
  runId: string | null;
}>;
