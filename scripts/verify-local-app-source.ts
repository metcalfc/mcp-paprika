/**
 * Checks local app mode (ADR-0030) against the live server: does the Paprika app
 * database, as `LocalAppSource` reads it, say exactly what Paprika's sync API says?
 *
 *  1. The app's applied counters (`ZSYNCSTATUS`) vs the server's `/sync/status/`. Local
 *     mode trusts a resource only while these are equal, so they must be the same
 *     numbers when the app is up to date.
 *  2. Every list endpoint, row by row and field by field, for resources the app is
 *     current on, plus a few full recipes.
 *
 * Read-only and deliberately gentle: about 18 GETs, one at a time with a pause between,
 * stopping at the first 429. Prints field names and short values, never credentials.
 *
 *   PAPRIKA_EMAIL=… PAPRIKA_PASSWORD=… tsx scripts/verify-local-app-source.ts [--db <Paprika.sqlite>] [--recipes 5]
 */
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

import { DEFAULT_PAPRIKA_APP_DB, LocalAppSource } from "../src/paprika/local-app-source.js";
import { SILENT_LOG } from "../src/utils/log.js";

const { values: args } = parseArgs({
  options: { db: { type: "string", default: DEFAULT_PAPRIKA_APP_DB }, recipes: { type: "string", default: "5" } },
});
/** stdout, not console: the repo's no-console rule covers scripts/ too. */
const say = (line = "") => process.stdout.write(`${line}\n`);
const API = "https://paprikaapp.com/api/v2/sync";
const PACE_MS = 1500;
/** Server-minted per read; never stored by the app (see local-app-source.ts). */
const IGNORED_FIELDS = new Set(["photo_url"]);

const email = process.env["PAPRIKA_EMAIL"];
const password = process.env["PAPRIKA_PASSWORD"];
if (!email || !password) throw new Error("set PAPRIKA_EMAIL and PAPRIKA_PASSWORD");

const local = LocalAppSource.open(args.db, SILENT_LOG).match(
  (s) => s,
  (reason) => {
    throw new Error(reason);
  },
);

let requests = 0;
async function call(url: string, init?: RequestInit): Promise<unknown> {
  if (requests > 0) await sleep(PACE_MS);
  requests++;
  const res = await fetch(url, init);
  if (res.status === 429) throw new Error(`rate limited (429) on request ${requests}; stopping. Try again later.`);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  const body = (await res.json()) as { result?: unknown; error?: unknown };
  if (body.error !== undefined) throw new Error(`error envelope for ${url}: ${JSON.stringify(body.error)}`);
  return body.result;
}

const login = (await call("https://paprikaapp.com/api/v1/account/login/", {
  method: "POST",
  body: new URLSearchParams({ email, password }),
})) as { token: string };
const headers = { Authorization: `Bearer ${login.token}` };
const get = (path: string) => call(`${API}${path}`, { headers });

const short = (v: unknown) => {
  const t = JSON.stringify(v) ?? "undefined";
  return t.length > 60 ? `${t.slice(0, 57)}...` : t;
};
let problems = 0;

// 1. Counters.
const serverStatus = (await get("/status/")) as Record<string, number>;
const applied = local.appliedRevisions().match(
  (r) => r,
  (e) => {
    throw e;
  },
);
const current: string[] = [];
say();
say("resource            server   app");
for (const [key, counter] of Object.entries(serverStatus)) {
  const mark = applied[key] === counter ? "" : "   <- app behind/different";
  if (applied[key] === counter) current.push(key);
  say(`${key.padEnd(18)} ${String(counter).padStart(7)} ${String(applied[key] ?? "-").padStart(5)}${mark}`);
}

// 2. Lists.
function compareRows(label: string, server: unknown, mine: unknown): void {
  const s = new Map((server as Record<string, unknown>[]).map((r) => [r["uid"], r]));
  const m = new Map((mine as Record<string, unknown>[]).map((r) => [r["uid"], r]));
  const onlyServer = [...s.keys()].filter((k) => !m.has(k));
  const onlyLocal = [...m.keys()].filter((k) => !s.has(k));
  const fieldDiffs = new Map<string, { count: number; example: string }>();
  for (const [uid, sr] of s) {
    const mr = m.get(uid);
    if (!mr) continue;
    for (const k of new Set([...Object.keys(sr), ...Object.keys(mr)])) {
      if (IGNORED_FIELDS.has(k)) continue;
      let a = sr[k];
      let b = mr[k];
      if (Array.isArray(a) && Array.isArray(b)) [a, b] = [[...a].sort(), [...b].sort()];
      if (JSON.stringify(a) === JSON.stringify(b)) continue;
      const d = fieldDiffs.get(k) ?? { count: 0, example: `server ${short(sr[k])} vs app ${short(mr[k])}` };
      d.count++;
      fieldDiffs.set(k, d);
    }
  }
  const clean = onlyServer.length === 0 && onlyLocal.length === 0 && fieldDiffs.size === 0;
  if (!clean) problems++;
  say(`${clean ? "ok  " : "DIFF"} ${label}: server ${s.size} rows, app ${m.size}`);
  if (onlyServer.length) say(`       only on server: ${onlyServer.length} (e.g. ${short(onlyServer[0])})`);
  if (onlyLocal.length) say(`       only in app: ${onlyLocal.length} (e.g. ${short(onlyLocal[0])})`);
  for (const [k, d] of fieldDiffs) say(`       ${k}: ${d.count} rows differ, e.g. ${d.example}`);
}

say();
for (const key of ["recipes", ...current.filter((k) => k !== "recipes")]) {
  const path = key === "recipes" ? "/recipes/" : `/${key}/`;
  const mine = local.read(path);
  if (mine === undefined) continue; // resources local mode doesn't serve (bookmarks, …)
  if (!current.includes(key)) {
    say(`skip ${key}: app not current`);
    continue;
  }
  compareRows(
    key,
    await get(path),
    mine.match(
      (v) => v,
      (e) => {
        throw e;
      },
    ),
  );
}

// 3. A few full recipes.
if (current.includes("recipes")) {
  const entries = (local.read("/recipes/")?.match(
    (v) => v,
    () => [],
  ) ?? []) as { uid: string }[];
  const step = Math.max(1, Math.floor(entries.length / Number(args.recipes)));
  const sample = entries.filter((_, i) => i % step === 0).slice(0, Number(args.recipes));
  for (const { uid } of sample) {
    const path = `/recipe/${uid}/`;
    compareRows(
      `recipe ${uid.slice(0, 8)}`,
      [await get(path)],
      [
        local.read(path)?.match(
          (v) => v,
          (e) => {
            throw e;
          },
        ),
      ],
    );
  }
}

say(`\n${requests} requests. ${problems === 0 ? "Everything matches." : `${problems} resource(s) differ.`}`);
process.exit(problems === 0 ? 0 : 1);
