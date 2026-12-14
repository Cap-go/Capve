import { afterEach, beforeEach } from "vitest";
import { localWaeStoreRestore, localWaeStoreSnapshot } from "../worker/lib/wae-local";

let snapshot: Map<string, number> | null = null;

beforeEach(() => {
  snapshot = localWaeStoreSnapshot();
});

afterEach(() => {
  if (snapshot) {
    localWaeStoreRestore(snapshot);
    snapshot = null;
  }
});
