import { lazy, type ComponentType, type LazyExoticComponent } from "react";

const RELOAD_KEY = "capve:chunk-reload";

/** A failed dynamic import after a deploy (old tab, new asset names). */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "ChunkLoadError" ||
    /dynamically imported module|Importing a module script failed|Failed to fetch dynamically imported module/i.test(error.message)
  );
}

/**
 * Loads a split chunk. On a chunk-load failure, reload once so the next document
 * picks up the new asset names. A second failure surfaces to the error boundary.
 */
export function importWithReload<T>(factory: () => Promise<T>): Promise<T> {
  return factory()
    .then((mod) => {
      try {
        globalThis.sessionStorage?.removeItem(RELOAD_KEY);
      } catch {
        // Private mode can reject storage. The module still loaded.
      }
      return mod;
    })
    .catch((error: unknown) => {
      if (!isChunkLoadError(error)) throw error;
      let already = false;
      try {
        already = globalThis.sessionStorage.getItem(RELOAD_KEY) === "1";
        // Leave the guard set after giving up, so a later import does not reload again.
        if (!already) globalThis.sessionStorage.setItem(RELOAD_KEY, "1");
      } catch {
        throw error;
      }
      if (already) throw error;
      globalThis.location.reload();
      return new Promise<T>(() => {});
    });
}

export function lazyReload<T extends ComponentType<any>>(
  factory: () => Promise<{ default: T }>,
): LazyExoticComponent<T> {
  return lazy(() => importWithReload(factory));
}
