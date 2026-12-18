# ADR-0029: Gate sync reconciles on Paprika's change counters

**Status:** Accepted (2026-12-18)

## Context

Every sync cycle fetched every entity list. Recipes diff by hash, so a quiet recipe library costs one list call, but the other eleven entities (categories, aisles, meal types, pantry, grocery lists, items and ingredients, meals, menus, menu items, photos) are replace-all and re-download in full each time. A cycle against an unchanged account was about a dozen requests. The default 15-minute interval makes that roughly 1,200 requests a day, and a stdio server boots, and so syncs, with every client session.

Paprika rate-limits per account and per IP (#573, #483), and the data this server mirrors changes rarely. Being a light client is a goal in its own right: the user would rather not be throttled or banned.

Paprika exposes `GET /sync/status/`, a map of change counters with one key per sync list endpoint and the same name (`recipes`, `groceries`, `meals`, …). A counter increments whenever its resource changes. Two independent reverse-engineering efforts (aarons22/paprika-tools and cRotermund/paprika-mcp-go) document this, and the latter traced the official client: it reads the status once per run and skips a resource's download when its stored counter matches the server's.

## Decision

The sync driver reads the counters once at the start of each cycle and skips a gated reconcile whose counter equals the one it last applied durably.

- **Gated: the eleven replace-all entities. Recipes stay ungated.** A recipe cycle with nothing changed is already a single hash-list call, and the recipe reconcile emits a `recipe-changed` event on every cycle that discover's retry latch depends on (#177). Gating it would save one request per cycle and break that self-heal. A contribution opts in with `gate: storeGate(statusKey, store)`.
- **Skip only when the store is synced.** `isSynced()` is the store's `hasSynced`. A cold or wiped store reconciles whatever the counter says.
- **Don't record a counter while the store shields local writes.** After a local write, the row carries a pending mark, and a reconcile keeps our copy of it rather than the server's (#57). That reconcile hasn't applied the server's state, so its counter isn't staged, and the next cycle reconciles again. Recording it would freeze our version of the row: if another client edited the same row in the meantime, its edit would never arrive, and our next write would overwrite it.
- **Record the counter read at cycle start, and commit only after a successful flush.** A change that lands mid-cycle moves the counter past the recorded value, so the next cycle re-fetches. An aborted cycle (`core_aborted`, `core_partial`) or a failed flush commits nothing. A best-effort (reference or additive) reconcile that fails stages nothing, even though its cycle still flushes.
- **Persist across restarts, stamped.** Gate state lives in `<cacheDir>/sync-status.json` with a format version, a SHA-256 stamp of the account email, the counters, and the time of the last full sync. A file with another version or account loads as empty. The cache dir isn't account-scoped, so without the stamp a different login could be served the previous account's rows. Bump the version whenever a change means persisted counters may no longer vouch for the caches beside them.
- **Load gate state before any store hydrates.** A concurrent process sharing the cache dir (two Claude sessions, each running a stdio server) could otherwise commit newer data and counters between this process's hydration and its first cycle, and those counters would then vouch for data this process never loaded.
- **Ignore the gate once a day.** A cycle at least 24 hours after the last fully successful ungated cycle reconciles everything. This hedges against anything the counters miss: a counter that becomes visible before its list reflects the change, a cache file damaged behind the driver's back, or a Paprika change we haven't seen. Whatever it is, it heals within a day.
- **Fail open.** A failed, malformed, or throwing status read, or a key missing from it, runs the reconcile. Non-numeric status values are ignored per key. An unreadable counter file is a full sync, and a failed save stays dirty and retries on the next cycle. The status-unavailable warning is logged once per process, then at debug.

Our own writes bump the counters too, so the cycle after a write re-fetches that entity, and keeps doing so until its pending marks clear.

## Rejected alternatives

### Lengthen the sync interval instead

`PAPRIKA_SYNC_INTERVAL` already exists and users can raise it. But that trades freshness for load linearly, and it does nothing for the per-boot sync a stdio client pays every session. The gate removes the redundant fetches instead of spacing them out. The two compose.

### Gate per cycle (skip the whole cycle when nothing moved)

This is coarser and saves little over per-entity gating, because a typical change (a grocery item ticked off) moves one counter. A whole-cycle skip would also re-fetch all twelve entities whenever any one changed.

### Keep the counters in memory only

That's simpler, but a stdio server's process lives for one client session, so it would pay a full sync on almost every launch. That launch sync is the dominant request source for a local install.

### Use per-row hashes (as recipes do) for every entity

Paprika only serves content hashes for recipes and photos. Other lists come back whole, with no cheaper "what changed" answer than the counters.

## Consequences

- A quiet account costs two requests per cycle: the status read and the recipe hash list. A warm restart costs the same, plus one list call for each entity that is empty on the account, because an empty cache doesn't mark its store synced at boot. Once a day, a cycle costs what every cycle cost before.
- Correctness leans on Paprika bumping a counter on every change, with the daily full sync as the backstop. Deleting `sync-status.json` forces a full sync.
- The driver assumes one cycle at a time. The sync loop never overlaps `syncOnce`.
- Tests that mutate mocked server data between cycles must bump the mocked counters, as real Paprika does (`src/sync-tool-pipeline.test.integration.ts`, `test/support/paprika-msw.ts`).

## References

- aarons22/paprika-tools `API_REFERENCE.md`, "Sync status"
- cRotermund/paprika-mcp-go `docs/paprika-api/notes/sync-model.md`, "Sync Order"
- ADR-0010 (sync tiers), #57 (pending writes), #177 (discover self-heal), #483 and #573 (rate limiting)
