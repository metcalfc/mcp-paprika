import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";

import { toMessage } from "../utils/log.js";

/**
 * Serves Paprika's sync READ endpoints from the Paprika Mac app's own database (local
 * app mode, ADR-0030). The app keeps that database synced with the cloud; this module
 * only reads it, through short read-only connections, and never writes it: the file
 * is Core Data owned by a running app. (Like any SQLite reader, a connection recreates
 * the empty `-wal`/`-shm` files beside a WAL database when the app has removed them.)
 *
 * Each handled path returns the JSON the server would put in `{ result }`, built to
 * match the live wire shape field for field (`scripts/verify-local-app-source.ts`
 * checks it against the real server). `PaprikaClient` parses it with the same schemas
 * as a network response, and decides per resource whether the app is current enough
 * to be asked at all (`appliedRevisions` vs the server's `/status/`). Unhandled paths
 * return `undefined` and go to the network.
 */
export interface LocalReadSource {
  /** The `{ result }` payload for a GET of `path` (relative to the sync API base), or `undefined` if not served locally. */
  read(path: string): Result<unknown, LocalReadError> | undefined;
  /**
   * The server change counter (`/status/` value) the app last applied, per resource,
   * from its `ZSYNCSTATUS` table. Equal to the server's current counter means the app
   * holds what the server holds for that resource.
   */
  appliedRevisions(): Result<Readonly<Record<string, number>>, LocalReadError>;
}

/** The `/status/` key a GET path's data belongs to, or `undefined` for one not served locally. */
export function statusKeyForPath(path: string): string | undefined {
  if (path === "/recipes/" || /^\/recipe\/[^/]+\/$/.test(path)) return "recipes";
  const list = /^\/([a-z]+)\/$/.exec(path)?.[1];
  return list !== undefined && LIST_KEYS.has(list) ? list : undefined;
}

const LIST_KEYS: ReadonlySet<string> = new Set([
  "categories",
  "photos",
  "groceryaisles",
  "groceryingredients",
  "grocerylists",
  "groceries",
  "meals",
  "mealtypes",
  "menus",
  "menuitems",
  "pantry",
]);

export class LocalReadError extends Error {
  constructor(
    message: string,
    /** 404 for a missing row, so callers keyed on status behave as for the server. */
    readonly status?: number,
  ) {
    super(message);
    this.name = "LocalReadError";
  }
}

export const DEFAULT_PAPRIKA_APP_DB = join(
  homedir(),
  "Library/Group Containers/72KVKW69K8.com.hindsightlabs.paprika.mac.v3/Data/Database/Paprika.sqlite",
);

/** Core Data timestamps count seconds from 2001-01-01T00:00:00Z. */
const CORE_DATA_EPOCH_S = 978_307_200;

/**
 * Columns the mappings below read, per table. Checked once at open: a Paprika update
 * that renames or drops one disables local mode (falling back to the network) instead
 * of serving silently wrong rows that a later whole-object save would write back.
 */
export const REQUIRED_COLUMNS: Readonly<Record<string, ReadonlyArray<string>>> = {
  ZRECIPE: [
    "Z_PK",
    "Z_OPT",
    "ZUID",
    "ZNAME",
    "ZINGREDIENTS",
    "ZDIRECTIONS",
    "ZDESCRIPTIONTEXT",
    "ZNOTES",
    "ZNUTRITIONALINFO",
    "ZSERVINGS",
    "ZDIFFICULTY",
    "ZPREPTIME",
    "ZCOOKTIME",
    "ZTOTALTIME",
    "ZSOURCE",
    "ZSOURCEURL",
    "ZIMAGEURL",
    "ZPHOTO",
    "ZPHOTOHASH",
    "ZPHOTOLARGE",
    "ZSCALE",
    "ZSYNCHASH",
    "ZRATING",
    "ZINTRASH",
    "ZISPINNED",
    "ZONFAVORITES",
    "ZCREATED",
    "ZSTATUS",
    "ZCOOKBOOK",
    "ZMETADATAVERSION",
    "ZPREPMINUTES",
    "ZCOOKMINUTES",
    "ZTOTALMINUTES",
    "ZSERVINGSMIN",
    "ZSERVINGSMAX",
  ],
  Z_15CATEGORIES: ["Z_15RECIPES", "Z_16CATEGORIES"],
  ZRECIPECATEGORY: ["Z_PK", "Z_OPT", "ZUID", "ZNAME", "ZORDERFLAG", "ZPARENT", "ZCOOKBOOK", "ZSTATUS"],
  ZCOOKBOOK: ["Z_PK", "ZUID"],
  ZRECIPEPHOTO: ["Z_PK", "Z_OPT", "ZUID", "ZFILENAME", "ZRECIPEUID", "ZORDERFLAG", "ZNAME", "ZPHOTOHASH", "ZSTATUS"],
  ZGROCERYAISLE: ["Z_PK", "Z_OPT", "ZUID", "ZNAME", "ZORDERFLAG", "ZSTATUS"],
  ZGROCERYINGREDIENT: ["Z_PK", "Z_OPT", "ZUID", "ZNAME", "ZAISLE", "ZSTATUS"],
  ZGROCERYLIST: ["Z_PK", "Z_OPT", "ZUID", "ZNAME", "ZORDERFLAG", "ZISDEFAULT", "ZREMINDERSLIST", "ZSTATUS"],
  ZGROCERYITEM: [
    "Z_PK",
    "Z_OPT",
    "ZUID",
    "ZNAME",
    "ZINGREDIENT",
    "ZAISLENAME",
    "ZAISLE",
    "ZLIST",
    "ZPURCHASED",
    "ZORDERFLAG",
    "ZQUANTITY",
    "ZINSTRUCTION",
    "ZRECIPENAME",
    "ZSEPARATE",
    "ZSTATUS",
  ],
  ZMEAL: [
    "Z_PK",
    "Z_OPT",
    "ZUID",
    "ZRECIPE",
    "ZNAME",
    "ZDATE",
    "ZTYPE",
    "ZORDERFLAG",
    "ZISINGREDIENT",
    "ZSCALE",
    "ZSTATUS",
  ],
  ZMEALTYPE: [
    "Z_PK",
    "Z_OPT",
    "ZUID",
    "ZNAME",
    "ZCOLOR",
    "ZORDERFLAG",
    "ZORIGINALTYPE",
    "ZEXPORTALLDAY",
    "ZEXPORTTIME",
    "ZSTATUS",
  ],
  ZMENU: ["Z_PK", "Z_OPT", "ZUID", "ZNAME", "ZNOTES", "ZORDERFLAG", "ZDAYS", "ZSTATUS"],
  ZMENUITEM: ["Z_PK", "Z_OPT", "ZUID", "ZNAME", "ZMENU", "ZRECIPE", "ZTYPE", "ZDAY", "ZORDERFLAG", "ZSTATUS"],
  ZPANTRYITEM: [
    "Z_PK",
    "Z_OPT",
    "ZUID",
    "ZINGREDIENT",
    "ZAISLENAME",
    "ZAISLE",
    "ZEXPIRATIONDATE",
    "ZHASEXPIRATION",
    "ZINSTOCK",
    "ZPURCHASEDATE",
    "ZQUANTITY",
    "ZLOCATION",
    "ZNOTES",
    "ZSTATUS",
  ],
  ZPANTRYLOCATION: ["Z_PK", "ZUID"],
  ZSYNCSTATUS: ["ZNAME", "ZREVISION"],
};

type Row = Record<string, unknown>;
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));
const strOrNull = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));
const num = (v: unknown): number | null => (typeof v === "number" ? v : typeof v === "bigint" ? Number(v) : null);
const bool = (v: unknown): boolean => num(v) === 1;
/** Core Data's own `ZSTATUS` for a row the app has deleted locally but not yet synced. */
const isDeleted = (r: Row): boolean => /delet/i.test(str(r["ZSTATUS"]));

/** Paprika's date strings are the device's local wall-clock time, "YYYY-MM-DD HH:MM:SS". */
export function coreDataDate(seconds: unknown): string | null {
  const s = num(seconds);
  if (s === null) return null;
  const d = new Date((s + CORE_DATA_EPOCH_S) * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export class LocalAppSource implements LocalReadSource {
  private constructor(
    private readonly dbPath: string,
    private readonly log: Logger,
  ) {}

  /** Opens and validates the database. An `err` means local mode must stay off. */
  static open(dbPath: string, log: Logger): Result<LocalAppSource, string> {
    const source = new LocalAppSource(dbPath, log);
    try {
      return source.withDb((db) => {
        const missing: string[] = [];
        for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
          const have = new Set(
            (db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table) as Row[]).map((r) => String(r["name"])),
          );
          for (const c of columns) if (!have.has(c)) missing.push(`${table}.${c}`);
        }
        return missing.length === 0 ? ok(source) : err(`unexpected app database layout, missing ${missing.join(", ")}`);
      });
    } catch (e) {
      return err(`cannot read the Paprika app database at ${dbPath}: ${toMessage(e)}`);
    }
  }

  read(path: string): Result<unknown, LocalReadError> | undefined {
    const recipe = /^\/recipe\/([^/]+)\/$/.exec(path);
    const handler: ((db: DatabaseSync) => unknown) | undefined = recipe
      ? (db) => this.recipe(db, decodeURIComponent(recipe[1] ?? ""))
      : this.lists[path];
    if (!handler) return undefined;
    try {
      const result = this.withDb(handler);
      return result === undefined ? err(new LocalReadError("Recipe not found.", 404)) : ok(result);
    } catch (e) {
      this.log.warn({ path, err: e }, "paprika app database read failed");
      return err(new LocalReadError(`Paprika app database read failed: ${toMessage(e)}`));
    }
  }

  appliedRevisions(): Result<Readonly<Record<string, number>>, LocalReadError> {
    try {
      const rows = this.withDb((db) => db.prepare(`SELECT ZNAME, ZREVISION FROM ZSYNCSTATUS`).all() as Row[]);
      const revisions: Record<string, number> = {};
      for (const r of rows) {
        const revision = num(r["ZREVISION"]);
        if (typeof r["ZNAME"] === "string" && revision !== null) revisions[r["ZNAME"]] = revision;
      }
      return ok(revisions);
    } catch (e) {
      this.log.warn({ err: e }, "paprika app database read failed");
      return err(new LocalReadError(`Paprika app database read failed: ${toMessage(e)}`));
    }
  }

  /**
   * A fresh read-only connection per read. Each statement is its own short implicit
   * transaction, so the app's WAL checkpoints are never held up, and a database the
   * app replaces (restore, migration) is picked up on the next read.
   */
  private withDb<T>(fn: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(this.dbPath, { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  private readonly lists: Readonly<Record<string, (db: DatabaseSync) => unknown>> = {
    "/recipes/": (db) =>
      (db.prepare(`SELECT ZUID, ZSYNCHASH, ZSTATUS, Z_OPT FROM ZRECIPE WHERE ZUID IS NOT NULL`).all() as Row[])
        .filter((r) => !isDeleted(r))
        .map((r) => ({ uid: str(r["ZUID"]), hash: recipeHash(r) })),
    "/categories/": (db) =>
      this.rows(
        db,
        `SELECT c.*, p.ZUID AS PARENTUID, k.ZUID AS COOKBOOKUID FROM ZRECIPECATEGORY c
         LEFT JOIN ZRECIPECATEGORY p ON p.Z_PK = c.ZPARENT LEFT JOIN ZCOOKBOOK k ON k.Z_PK = c.ZCOOKBOOK`,
      ).map((r) => ({
        uid: str(r["ZUID"]),
        name: str(r["ZNAME"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
        parent_uid: strOrNull(r["PARENTUID"]),
        cookbook_uid: strOrNull(r["COOKBOOKUID"]),
      })),
    "/groceryaisles/": (db) =>
      this.rows(db, `SELECT * FROM ZGROCERYAISLE`).map((r) => ({
        uid: str(r["ZUID"]),
        name: str(r["ZNAME"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
      })),
    "/groceryingredients/": (db) =>
      this.rows(
        db,
        `SELECT i.*, a.ZUID AS AISLEUID FROM ZGROCERYINGREDIENT i LEFT JOIN ZGROCERYAISLE a ON a.Z_PK = i.ZAISLE`,
      ).map((r) => ({ uid: str(r["ZUID"]), name: str(r["ZNAME"]), aisle_uid: strOrNull(r["AISLEUID"]) })),
    "/grocerylists/": (db) =>
      this.rows(db, `SELECT * FROM ZGROCERYLIST`).map((r) => ({
        uid: str(r["ZUID"]),
        name: str(r["ZNAME"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
        is_default: bool(r["ZISDEFAULT"]),
        reminders_list: str(r["ZREMINDERSLIST"]),
      })),
    "/groceries/": (db) =>
      this.rows(
        db,
        `SELECT g.*, a.ZUID AS AISLEUID, l.ZUID AS LISTUID FROM ZGROCERYITEM g
         LEFT JOIN ZGROCERYAISLE a ON a.Z_PK = g.ZAISLE LEFT JOIN ZGROCERYLIST l ON l.Z_PK = g.ZLIST`,
      ).map((r) => ({
        uid: str(r["ZUID"]),
        name: str(r["ZNAME"]),
        ingredient: str(r["ZINGREDIENT"]),
        aisle: str(r["ZAISLENAME"]),
        aisle_uid: strOrNull(r["AISLEUID"]),
        list_uid: str(r["LISTUID"]),
        purchased: bool(r["ZPURCHASED"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
        quantity: str(r["ZQUANTITY"]),
        instruction: str(r["ZINSTRUCTION"]),
        recipe: strOrNull(r["ZRECIPENAME"]),
        // The app keeps only the recipe name, not its uid; the server sends null here too.
        recipe_uid: null,
        separate: bool(r["ZSEPARATE"]),
      })),
    "/meals/": (db) =>
      this.rows(
        db,
        `SELECT m.*, r.ZUID AS RECIPEUID, t.ZUID AS TYPEUID, t.ZORIGINALTYPE AS TYPENUM FROM ZMEAL m
         LEFT JOIN ZRECIPE r ON r.Z_PK = m.ZRECIPE LEFT JOIN ZMEALTYPE t ON t.Z_PK = m.ZTYPE`,
      ).map((r) => ({
        uid: str(r["ZUID"]),
        recipe_uid: strOrNull(r["RECIPEUID"]),
        name: str(r["ZNAME"]),
        date: coreDataDate(r["ZDATE"]) ?? "",
        type: num(r["TYPENUM"]) ?? 0,
        type_uid: strOrNull(r["TYPEUID"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
        is_ingredient: bool(r["ZISINGREDIENT"]),
        scale: strOrNull(r["ZSCALE"]),
      })),
    "/mealtypes/": (db) =>
      this.rows(db, `SELECT * FROM ZMEALTYPE`).map((r) => ({
        uid: str(r["ZUID"]),
        name: str(r["ZNAME"]),
        color: str(r["ZCOLOR"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
        original_type: num(r["ZORIGINALTYPE"]) ?? 0,
        export_all_day: bool(r["ZEXPORTALLDAY"]),
        export_time: Math.round(num(r["ZEXPORTTIME"]) ?? 0),
      })),
    "/menus/": (db) =>
      this.rows(db, `SELECT * FROM ZMENU`).map((r) => ({
        uid: str(r["ZUID"]),
        name: str(r["ZNAME"]),
        notes: str(r["ZNOTES"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
        days: num(r["ZDAYS"]),
      })),
    "/menuitems/": (db) =>
      this.rows(
        db,
        `SELECT i.*, m.ZUID AS MENUUID, r.ZUID AS RECIPEUID, t.ZUID AS TYPEUID FROM ZMENUITEM i
         LEFT JOIN ZMENU m ON m.Z_PK = i.ZMENU LEFT JOIN ZRECIPE r ON r.Z_PK = i.ZRECIPE
         LEFT JOIN ZMEALTYPE t ON t.Z_PK = i.ZTYPE`,
      ).map((r) => ({
        uid: str(r["ZUID"]),
        name: str(r["ZNAME"]),
        menu_uid: strOrNull(r["MENUUID"]),
        recipe_uid: strOrNull(r["RECIPEUID"]),
        type_uid: strOrNull(r["TYPEUID"]),
        day: num(r["ZDAY"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
      })),
    "/photos/": (db) =>
      this.rows(db, `SELECT * FROM ZRECIPEPHOTO`).map((r) => ({
        uid: str(r["ZUID"]),
        filename: str(r["ZFILENAME"]),
        recipe_uid: str(r["ZRECIPEUID"]),
        order_flag: num(r["ZORDERFLAG"]) ?? 0,
        name: str(r["ZNAME"]),
        hash: str(r["ZPHOTOHASH"]),
      })),
    "/pantry/": (db) =>
      this.rows(
        db,
        `SELECT p.*, a.ZUID AS AISLEUID, l.ZUID AS LOCATIONUID FROM ZPANTRYITEM p
         LEFT JOIN ZGROCERYAISLE a ON a.Z_PK = p.ZAISLE LEFT JOIN ZPANTRYLOCATION l ON l.Z_PK = p.ZLOCATION`,
      ).map((r) => ({
        uid: str(r["ZUID"]),
        ingredient: str(r["ZINGREDIENT"]),
        aisle: str(r["ZAISLENAME"]),
        expiration_date: coreDataDate(r["ZEXPIRATIONDATE"]),
        has_expiration: bool(r["ZHASEXPIRATION"]),
        in_stock: bool(r["ZINSTOCK"]),
        purchase_date: coreDataDate(r["ZPURCHASEDATE"]),
        quantity: str(r["ZQUANTITY"]),
        aisle_uid: strOrNull(r["AISLEUID"]),
        location_uid: strOrNull(r["LOCATIONUID"]),
        notes: strOrNull(r["ZNOTES"]),
      })),
  };

  /** Live rows with a uid; rows the app deleted locally are left out, as the server will. */
  private rows(db: DatabaseSync, sql: string): Row[] {
    return (db.prepare(`SELECT * FROM (${sql}) WHERE ZUID IS NOT NULL`).all() as Row[]).filter((r) => !isDeleted(r));
  }

  private recipe(db: DatabaseSync, uid: string): unknown {
    const r = db
      .prepare(
        `SELECT r.*, cb.ZUID AS COOKBOOKUID FROM ZRECIPE r LEFT JOIN ZCOOKBOOK cb ON cb.Z_PK = r.ZCOOKBOOK WHERE r.ZUID = ?`,
      )
      .get(uid) as Row | undefined;
    if (!r || isDeleted(r)) return undefined;
    const categories = (
      db
        .prepare(
          `SELECT c.ZUID AS uid FROM Z_15CATEGORIES j JOIN ZRECIPECATEGORY c ON c.Z_PK = j.Z_16CATEGORIES
           WHERE j.Z_15RECIPES = ? ORDER BY c.ZUID`,
        )
        .all(r["Z_PK"] as number) as Row[]
    ).map((c) => str(c["uid"]));
    return {
      uid: str(r["ZUID"]),
      name: str(r["ZNAME"]),
      ingredients: str(r["ZINGREDIENTS"]),
      directions: str(r["ZDIRECTIONS"]),
      description: str(r["ZDESCRIPTIONTEXT"]),
      notes: str(r["ZNOTES"]),
      nutritional_info: str(r["ZNUTRITIONALINFO"]),
      servings: str(r["ZSERVINGS"]),
      difficulty: str(r["ZDIFFICULTY"]),
      prep_time: str(r["ZPREPTIME"]),
      cook_time: str(r["ZCOOKTIME"]),
      total_time: str(r["ZTOTALTIME"]),
      source: str(r["ZSOURCE"]),
      source_url: str(r["ZSOURCEURL"]),
      image_url: strOrNull(r["ZIMAGEURL"]),
      photo: strOrNull(r["ZPHOTO"]),
      photo_hash: strOrNull(r["ZPHOTOHASH"]),
      photo_large: strOrNull(r["ZPHOTOLARGE"]),
      // A presigned, short-lived S3 URL the server mints per read; the app stores none,
      // and saves never send it.
      photo_url: null,
      scale: strOrNull(r["ZSCALE"]),
      hash: recipeHash(r),
      categories,
      rating: num(r["ZRATING"]) ?? 0,
      in_trash: bool(r["ZINTRASH"]),
      is_pinned: bool(r["ZISPINNED"]),
      on_favorites: bool(r["ZONFAVORITES"]),
      // Not stored by the app. Unused by Paprika 3+ clients (always false on the wire).
      on_grocery_list: false,
      created: coreDataDate(r["ZCREATED"]) ?? "",
      // Paprika 4 keys, carried through `Recipe.extra` (ADR-0028).
      cookbook_uid: strOrNull(r["COOKBOOKUID"]),
      metadata_version: num(r["ZMETADATAVERSION"]),
      // The app column is a row id into its nutrition table, not the wire value. No recipe
      // on the verified account used it; revisit if Paprika starts populating it.
      nutrition: null,
      prep_minutes: num(r["ZPREPMINUTES"]),
      cook_minutes: num(r["ZCOOKMINUTES"]),
      total_minutes: num(r["ZTOTALMINUTES"]),
      servings_min: num(r["ZSERVINGSMIN"]),
      servings_max: num(r["ZSERVINGSMAX"]),
    };
  }
}

/**
 * The server's content hash, as the app last synced it. A recipe edited in the app but
 * not yet uploaded still carries its old hash, so it gets a local variant that changes
 * with each save (`Z_OPT`): the recipe diff then picks the edit up.
 */
function recipeHash(r: Row): string {
  const synced = str(r["ZSYNCHASH"]);
  return str(r["ZSTATUS"]) === "unmodified" && synced !== "" ? synced : `${synced}~local-${str(r["Z_OPT"])}`;
}
