declare global {
  interface Window {
    datafast?: (goal: string, metadata?: Record<string, string | number | boolean>) => void;
  }
}

/** Fire a custom DataFast funnel goal without ever blocking or throwing on client navigation. */
export function trackGoal(goal: string, metadata?: Record<string, string | number | boolean>): void {
  try {
    if (typeof window === "undefined" || typeof window.datafast !== "function") return;
    if (metadata && Object.keys(metadata).length > 0) {
      window.datafast(goal, metadata);
    } else {
      window.datafast(goal);
    }
  } catch {
    // Analytics must never interrupt user actions.
  }
}
