import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { CacheError } from "../cache/disk-cache.js";
import type { AnySyncResult, SyncError } from "../paprika/sync-types.js";
import type { PaprikaConfig } from "../utils/config.js";
import type { ErasedModule } from "./registry.js";
import type { ErasedSync, SyncTier } from "./sync.js";

import { useTempDir } from "../../test/support/disk-caches.js";
import { makeKernelInfra } from "../../test/support/kernel-harness.js";
import { PaprikaError } from "../paprika/errors.js";
import { accountStamp } from "./applied-counters.js";
import { buildKernel } from "./registry.js";
import { FULL_SYNC_INTERVAL_MS } from "./sync.js";

/**
 * The status gate (ADR-0029): the driver reads Paprika's change counters once per
 * cycle and skips a gated reconcile whose counter is unchanged since it last applied
 * durably, provided its store is synced and holds no shielded local writes. A cycle
 * ignores the gate once a day, and persisted state is trusted only for its account.
 */

const tmp = useTempDir("mcp-paprika-sync-gate-");
beforeEach(async () => {
  await tmp.setup();
});
afterEach(async () => {
  vi.useRealTimers();
  await tmp.teardown();
});

function fakeModule(
  id: string,
  syncs: ReadonlyArray<ErasedSync>,
  flush?: () => ResultAsync<void, CacheError>,
): ErasedModule {
  return {
    id,
    dependsOn: [],
    build: async () => ({ state: {}, api: {}, tools: [], resources: undefined, syncs, onIndexReady: undefined, flush }),
  } as unknown as ErasedModule;
}

/** A mutable `/sync/status/` answer plus a gated reconcile spy over one counter. */
function harness(opts: { statusKey?: string; tier?: SyncTier; email?: string } = {}) {
  const state = {
    status: { things: 1 } as unknown,
    statusErr: false,
    statusThrows: false,
    synced: true,
    pending: false,
    reconcileErr: false,
  };
  const reconcile = vi.fn((): ResultAsync<AnySyncResult | void, SyncError> =>
    state.reconcileErr ? errAsync(new PaprikaError("boom")) : okAsync(undefined),
  );
  const sync: ErasedSync = {
    tier: opts.tier ?? "core",
    reconcile,
    gate: {
      statusKey: opts.statusKey ?? "things",
      isSynced: () => state.synced,
      hasPendingWrites: () => state.pending,
    },
  };
  const getSyncStatus = vi.fn(() => {
    if (state.statusThrows) throw new TypeError("getSyncStatus is not a function");
    return state.statusErr ? errAsync(new PaprikaError("status down")) : okAsync(state.status);
  });
  const email = opts.email ?? "test@example.com";
  const infra = () =>
    makeKernelInfra({
      cacheDir: tmp.dir(),
      client: { getSyncStatus },
      config: {
        paprika: { email, password: "password" },
        transport: "stdio",
        sync: { enabled: true, pendingWriteTtl: 60_000, interval: 60_000, recipeFetchConcurrency: 4 },
      } as unknown as PaprikaConfig,
    });
  return { state, reconcile, sync, getSyncStatus, infra };
}

describe("status-gated sync", () => {
  it("skips an unchanged, synced entity and re-fetches once its counter moves", async () => {
    const h = harness();
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    expect(h.reconcile).toHaveBeenCalledTimes(1); // boot: nothing applied yet

    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(1); // unchanged → skipped
    expect(h.getSyncStatus).toHaveBeenCalledTimes(2); // still one status read per cycle

    h.state.status = { things: 2 };
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2);
  });

  it("always reconciles a store that isn't synced, whatever the counter says", async () => {
    const h = harness();
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    h.state.synced = false; // e.g. a wiped store
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2);
  });

  it("keeps reconciling while the store shields local writes, then settles", async () => {
    // A local edit marks a row pending; another client then edits the same row. The
    // reconcile keeps our row (it's shielded), so it hasn't applied the server's state:
    // recording the counter would freeze the row at our version forever.
    const h = harness();
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    h.state.status = { things: 2 };
    h.state.pending = true;
    await kernel.syncOnce();
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(3); // not recorded while pending

    h.state.pending = false; // marks cleared (observed or swept)
    await kernel.syncOnce();
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(4); // one more pass, then skipped
  });

  it("falls back to a full sync when the status call fails, is malformed, or throws", async () => {
    const h = harness();
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    h.state.statusErr = true;
    expect((await kernel.syncOnce()).outcome).toBe("ok");
    expect(h.reconcile).toHaveBeenCalledTimes(2);

    h.state.statusErr = false;
    h.state.status = ["not", "a", "map"];
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(3);

    h.state.statusThrows = true; // e.g. a client double lacking the method
    expect((await kernel.syncOnce()).outcome).toBe("ok");
    expect(h.reconcile).toHaveBeenCalledTimes(4);
  });

  it("ignores non-numeric status values instead of disabling the gate", async () => {
    const h = harness();
    h.state.status = { things: 1, cookbooks: null };
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(1);
  });

  it("reconciles when the counter key is missing from the status answer", async () => {
    const h = harness({ statusKey: "unlisted" });
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2);
  });

  it("retries a failed best-effort reconcile next cycle even though the cycle flushed", async () => {
    // Additive/reference failures don't abort the cycle, so the flush (and counter
    // commit) still happens: the failed one must not have its counter recorded.
    const h = harness({ tier: "additive" });
    h.state.reconcileErr = true;
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    h.state.reconcileErr = false;
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2);
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2); // recorded once it succeeded
  });

  it("doesn't commit counters when the flush fails", async () => {
    const h = harness();
    let flushOk = false;
    const flush = () =>
      flushOk ? okAsync(undefined) : errAsync({ kind: "io", message: "disk full" } as unknown as CacheError);
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync], flush)]);
    flushOk = true;
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2); // boot's counter never became durable
  });

  it("records the counter read at cycle start, so a mid-cycle change is re-fetched", async () => {
    const h = harness();
    h.reconcile.mockImplementationOnce(() => {
      h.state.status = { things: 2 }; // someone edits while we're fetching
      return okAsync(undefined);
    });
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2);
  });

  it("persists gate state, so a restart with nothing changed fetches nothing", async () => {
    const h = harness();
    await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    const file = JSON.parse(await readFile(join(tmp.dir(), "sync-status.json"), "utf-8")) as Record<string, unknown>;
    expect(file).toMatchObject({ version: 1, account: accountStamp("test@example.com"), counters: { things: 1 } });
    expect(JSON.stringify(file)).not.toContain("test@example.com"); // stamped, not stored

    const restarted = harness();
    const kernel = await buildKernel(restarted.infra(), [fakeModule("things", [restarted.sync])]);
    await kernel.initialSync; // a warm cache runs the initial cycle in the background
    expect(restarted.getSyncStatus).toHaveBeenCalledTimes(1);
    expect(restarted.reconcile).not.toHaveBeenCalled();
  });

  it("waits for the initial cycle on a cold cache, but not on a warm one (ADR-0031)", async () => {
    const cold = harness();
    let release = (): void => undefined;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    cold.reconcile.mockImplementationOnce(() => okAsync(undefined)); // the cold boot's cycle
    const first = await buildKernel(cold.infra(), [fakeModule("things", [cold.sync])]);
    expect(cold.reconcile).toHaveBeenCalledTimes(1); // done before buildKernel returned
    await first.initialSync;

    const warm = harness();
    warm.state.status = { things: 2 }; // changed since: the background cycle must reconcile
    warm.reconcile.mockImplementationOnce(() => ResultAsync.fromSafePromise(blocked.then(() => undefined)));
    const kernel = await buildKernel(warm.infra(), [fakeModule("things", [warm.sync])]);
    let settled = false;
    void kernel.initialSync.then(() => {
      settled = true;
    });
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(settled).toBe(false); // buildKernel returned while the cycle is still running
    release();
    await kernel.initialSync;
    expect(warm.reconcile).toHaveBeenCalledTimes(1);
  });

  it("distrusts persisted state written for a different account", async () => {
    const first = harness({ email: "alice@example.com" });
    await buildKernel(first.infra(), [fakeModule("things", [first.sync])]);

    const other = harness({ email: "bob@example.com" });
    await buildKernel(other.infra(), [fakeModule("things", [other.sync])]);
    expect(other.reconcile).toHaveBeenCalledTimes(1);
  });

  it("distrusts persisted state of another format version", async () => {
    await writeFile(
      join(tmp.dir(), "sync-status.json"),
      JSON.stringify({
        version: 999,
        account: accountStamp("test@example.com"),
        lastFullSyncAt: Date.now(),
        counters: { things: 1 },
      }),
    );
    const h = harness();
    await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    expect(h.reconcile).toHaveBeenCalledTimes(1);
  });

  it("ignores the gate once a day, healing anything the counters missed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const h = harness();
    const kernel = await buildKernel(h.infra(), [fakeModule("things", [h.sync])]);
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + FULL_SYNC_INTERVAL_MS);
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2); // full sync, counter unchanged
    await kernel.syncOnce();
    expect(h.reconcile).toHaveBeenCalledTimes(2); // and the clock reset
  });

  it("leaves ungated reconciles running every cycle", async () => {
    const h = harness();
    const ungated = vi.fn(() => okAsync(undefined));
    const kernel = await buildKernel(h.infra(), [
      fakeModule("things", [h.sync]),
      fakeModule("other", [{ tier: "additive", reconcile: ungated }]),
    ]);
    await kernel.syncOnce();
    expect(ungated).toHaveBeenCalledTimes(2);
    expect(h.reconcile).toHaveBeenCalledTimes(1);
  });
});
