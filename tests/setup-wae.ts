import { afterEach, beforeEach } from "vitest";
import { localWaeStoreRestore, localWaeStoreSnapshot, type LocalWaePoint } from "../worker/lib/wae-local";

let snapshot: Map<string, LocalWaePoint[]> | null = null;

beforeEach(() => {
  snapshot = localWaeStoreSnapshot();
});

afterEach(() => {
  if (snapshot) {
    localWaeStoreRestore(snapshot);
    snapshot = null;
  }
});
