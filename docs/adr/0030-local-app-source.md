# ADR-0030: Read through the Paprika Mac app's database (local app mode)

**Status:** Accepted (2026-12-18)

## Context

Even with the status gate (ADR-0029), this server mirrors Paprika's cloud through its sync API. A cold cache costs one request per recipe: about 400 for the account this was built on, which was enough to get it rate-limited (HTTP 429) for over half an hour on first launch. Every warm cycle still costs a status read and a recipe list.

On a Mac running Paprika, a complete and current copy of the same data is already on disk: the app's Core Data store (`~/Library/Group Containers/72KVKW69K8.com.hindsightlabs.paprika.mac.v3/Data/Database/Paprika.sqlite`). The app keeps it synced with the cloud. It also stores, per resource, the server change counter it last applied (`ZSYNCSTATUS.ZREVISION`, named like the `/sync/status/` keys), and each recipe's server content hash (`ZRECIPE.ZSYNCHASH`).

## Decision

When `PAPRIKA_LOCAL_APP_DB` is set (a path, or `auto` for the app's standard location), the client reads through the app's database instead of the network wherever that database is current.

- **Reads at the client seam, not in the sync steps.** `LocalAppSource` answers the sync read paths (`/recipes/`, `/recipe/<uid>/`, and the eleven list endpoints) with the JSON the server would return. `PaprikaClient.request()` consults it for GETs, and parses its answer with the same schemas as a network response. Reconciles, stores, caches and the status gate are unchanged. Anything else goes to the network: logins, writes, `/status/`, and photo download links.
- **Serve a resource locally only while the app is current on it.** Each `getSyncStatus` (one network request per cycle) compares the server's counters with the app's applied counters. A resource is read locally only when they're equal, and it's read over the network otherwise. The app falls behind whenever another device, or our own write, changes data and the app hasn't synced it down yet, for example because it isn't running. A stale local copy there isn't merely old: saves replace whole objects, so an edit built on it would overwrite the newer server data. Before the first status read, nothing is served locally.
- **Never write the app's database.** It's a Core Data store owned by a running app, with its own sync bookkeeping. Writes go to the API, and the app picks them up on its next sync. Until then the app is behind on that resource, so the rule above routes its reads to the network.
- **Validate the layout at boot, and fall back rather than fail.** `LocalAppSource.open` checks every column the mappings read. A missing file, or a Paprika update that changes the schema, logs a warning and leaves the client on the network: correct, just heavier.
- **Match the wire exactly.** Field names, null vs `""`, booleans, foreign keys resolved to uids, and dates as local wall-clock `YYYY-MM-DD HH:MM:SS` strings (Core Data stores seconds since 2001). `scripts/verify-local-app-source.ts` compares every list endpoint and a sample of recipes against the live server, field by field, with about 18 paced requests. Run it after a Paprika update.
- **Short read-only connections.** One per read, so the app's WAL checkpoints are never held up, and a replaced database file is picked up on the next read.

## Rejected alternatives

### Seed the cache from the app once, then sync over the API

That fixes the cold start, but every warm cycle still reads lists over the network, and the server keeps no copy fresher than the app's anyway. The seeder was built and verified, then superseded by this.

### Trust the app database unconditionally

This is simplest and needs no requests per cycle. But it serves stale data whenever the app is closed or behind, and the whole-object saves turn that staleness into lost edits from other devices. One status request per cycle is the price of never serving older data than the server has.

### Write through the app's database

We could insert or modify Core Data rows and let the app upload them. But this means writing Core Data's private schema (`Z_PK`, `Z_OPT`, `Z_ENT`, relationship tables, sync flags) underneath a running app, with no way to coordinate with its in-memory context. One mistake corrupts the user's library.

### Read the app database instead of the cache (no stores)

This would make the database the only local copy, with no stores or disk caches. But the stores carry the pending-write shield (#57), the search index and the change events the tools depend on. Feeding them from a different source keeps every invariant they enforce.

## Consequences

- Cost: one login per boot, plus one status request per cycle while the app is current. A resource the app is behind on costs what it did before, until the app catches up. A cold start with a current app fetches no recipes from the server at all.
- Local mode only works where the Paprika Mac app is installed and syncing. Freshness is the app's: an edit made in the app reaches us after the app uploads it and the server counter moves.
- Reading another app's container may need macOS's "access data from other apps" consent for whatever launches the server.
- The mappings depend on Paprika's private Core Data schema. The boot check catches a removed or renamed column, and the verifier catches a changed meaning.
- `nutrition` (a Paprika 4 recipe key) is always served as null. The app column is a row id into its nutrition table, and no verified recipe used it.

## References

- ADR-0028 (unmodeled recipe keys), ADR-0029 (status gate), #57 (pending writes)
