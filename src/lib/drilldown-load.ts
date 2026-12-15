export type DrilldownLoadAction = "defer" | "reuse" | "fetch";

/**
 * Coordinates drilldown requests across parent `defer` toggles and rapid filter switches.
 * Tracks requests by monotonic ID so a canceled in-flight request never blocks deferral
 * for a later A -> B -> A switch or clobbers a newer request when it settles.
 */
export class DrilldownRequestTracker {
  private loadedKey = "";
  private active: { key: string; id: number } | null = null;
  private nextId = 0;

  shouldDefer(queryKey: string, defer: boolean): boolean {
    return defer && this.loadedKey !== queryKey && this.active?.key !== queryKey;
  }

  plan(queryKey: string, defer: boolean): DrilldownLoadAction {
    if (this.shouldDefer(queryKey, defer)) return "defer";
    if (this.loadedKey === queryKey) return "reuse";
    return "fetch";
  }

  start(queryKey: string): number {
    const id = ++this.nextId;
    this.active = { key: queryKey, id };
    return id;
  }

  cancel(id: number): void {
    if (this.active?.id === id) this.active = null;
  }

  complete(id: number, queryKey: string): void {
    if (this.active?.id === id) {
      this.active = null;
      this.loadedKey = queryKey;
    }
  }

  /** Clear loaded identity when displaying stale rows for another query before revalidation finishes. */
  invalidateLoaded(): void {
    this.loadedKey = "";
  }

  finish(id: number): void {
    if (this.active?.id === id) this.active = null;
  }
}
