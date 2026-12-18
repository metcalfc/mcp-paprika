# ADR-0031: Pause on a rate limit, and start from a warm cache

**Status:** Accepted (2026-12-18)

## Context

Paprika rate-limits accounts (HTTP 429) without documenting the limit, and a limit, once hit, lasts a long time: over half an hour on the account this was built on. Three behaviors made that worse:

- **429 was retried.** The client treated it like a 5xx: three backoff retries per request, and the sync loop then retried a partly applied cycle every minute. Each retry is one more request against an account that's already over its limit.
- **Boot waited for the initial sync.** The transport connected only after the first cycle finished. Against a rate-limited account, that cycle sat in retries past the MCP client's startup deadline (2 minutes in Claude Desktop), the client killed the server, relaunched it, and the next boot spent more requests.
- **A rate-limited login failed boot.** Login is the bad-credentials fast-fail (#158), so a 429 there stopped the server, even with a complete cache on disk.

The data rarely changes. The user edits occasionally (adding a recipe now and then), and accepts that edits through this server are limited while Paprika is refusing requests: reads from a slightly stale cache are fine.

## Decision

- **A 429 pauses the client.** `PaprikaClient` records a pause until the response's `Retry-After` (seconds or an HTTP date, clamped to 30 seconds through 6 hours), or 15 minutes when there's none. Until then every network call, login included, fails at once with `PaprikaRateLimitedError` (a `PaprikaAPIError` with status 429 and an `until` date) and sends nothing. 429 is no longer retried and doesn't count toward the circuit breaker; 5xx and network errors keep the retry and breaker.
- **Reads keep working.** Tools read from the stores, which hydrate from the disk cache at boot. Local app mode GETs (ADR-0030) are answered before the network path, so they keep working for resources the app was current on at the last status read. A write fails with the rate-limit error, whose message says when to try again.
- **The sync loop sleeps through the pause.** `runSyncLoop` stretches any wait to the end of the client's pause (`networkPausedUntil`), so a rate-limited loop makes no calls at all rather than cycling against a client that would refuse them.
- **A warm cache starts serving immediately.** When the persisted gate state (ADR-0029) records a completed full sync for this account, `buildKernel` runs the initial cycle and the post-sync hooks in the background and returns at once. `Kernel.initialSync` settles when they finish, and the transports start the interval loop only after that, so cycles never overlap. A cold cache still waits, so tools never start against empty stores.
- **A rate-limited login doesn't fail boot.** Bad credentials still do. After the pause, the first request logs in before sending, and concurrent callers share that one login, so the end of a pause doesn't set off a burst of 401s and logins.

## Consequences

- During a pause, data from Paprika's other clients doesn't arrive, and writes fail. Both resume on their own when the pause ends.
- With a warm cache, a hook that fails in the background initial sync is logged instead of failing boot. A store whose cache file is missing still answers "not synced yet" until that cycle fills it, because the gate reconciles any store that isn't synced, whatever the counters say.
- HTTP shutdown waits for a background initial cycle before draining. Under stdio, the process exits when stdin closes, as it already could during an interval cycle.
- A pause is per process. Two servers sharing an account (Claude Code and Claude Desktop) each discover the limit with one request of their own.

## Rejected alternatives

### Keep retrying 429, with longer backoff

Any retry against a rate-limited account is spent in the window that decides when the limit lifts. A pause sends nothing, and it honors `Retry-After` when Paprika gives one.

### Share the pause between processes through the cache directory

That would save one request per extra process. It isn't worth a cross-process file protocol for the two processes this runs as.

### Skip the boot sync entirely with a warm cache

That leaves the interval's first cycle to do it, but the post-sync hooks (the vector index) would then need a second trigger. Backgrounding the same cycle keeps one boot path.
