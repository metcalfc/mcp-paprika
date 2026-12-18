import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { ResultAsync } from "neverthrow";
import { z } from "zod";

import type { CacheError } from "../cache/disk-cache.js";
import type { AppliedCounterStore, AppliedSyncState } from "./sync.js";

import { cacheError, enoentOk, writeFileAtomic } from "../cache/disk-cache.js";

/**
 * Bump when a change means persisted counters may no longer vouch for the entity
 * caches beside them: a new cache shape, or a change in how a reconcile maps rows to
 * stored entities. A file of any other version loads as empty, so every gate
 * reconciles once.
 */
const FORMAT_VERSION = 1;

const AppliedFileSchema = z.object({
  version: z.number(),
  account: z.string(),
  lastFullSyncAt: z.number().nullable(),
  counters: z.record(z.string(), z.number()),
});

const EMPTY: AppliedSyncState = { counters: new Map(), lastFullSyncAt: null };

/**
 * A one-way stamp of the Paprika account, so a cache dir reused under a different login
 * (the dir isn't account-scoped) doesn't serve one account's data as another's. Hashed,
 * so the address itself isn't written to disk.
 */
export function accountStamp(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase(), "utf8").digest("hex");
}

/**
 * The status gate's memory across restarts: `<cacheDir>/sync-status.json`. It sits beside
 * the entity caches it vouches for, so wiping the cache dir wipes it too. It is trusted
 * only for the same account and format version; anything else, including a missing or
 * unreadable file, loads as empty, which costs one full sync and nothing more.
 */
export function fileAppliedCounterStore(
  cacheDir: string,
  account: string,
): AppliedCounterStore & { load(): ResultAsync<AppliedSyncState, CacheError> } {
  const path = join(cacheDir, "sync-status.json");
  return {
    load: () =>
      ResultAsync.fromPromise(readFile(path, "utf-8"), cacheError(`read ${path}`))
        .orElse(enoentOk<string | null>(null))
        .map((raw): AppliedSyncState => {
          if (raw === null) return EMPTY;
          let parsed: unknown;
          try {
            parsed = JSON.parse(raw);
          } catch {
            return EMPTY;
          }
          const result = AppliedFileSchema.safeParse(parsed);
          if (!result.success || result.data.version !== FORMAT_VERSION || result.data.account !== account) {
            return EMPTY;
          }
          return {
            counters: new Map(Object.entries(result.data.counters)),
            lastFullSyncAt: result.data.lastFullSyncAt,
          };
        }),
    save: (state): ResultAsync<void, CacheError> =>
      writeFileAtomic(
        path,
        JSON.stringify(
          {
            version: FORMAT_VERSION,
            account,
            lastFullSyncAt: state.lastFullSyncAt,
            counters: Object.fromEntries(state.counters),
          },
          null,
          2,
        ),
      ),
  };
}
