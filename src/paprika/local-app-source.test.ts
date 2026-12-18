import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { useTempDir } from "../../test/support/disk-caches.js";
import { SILENT_LOG } from "../utils/log.js";
import { PaprikaClient } from "./client.js";
import { LocalAppSource, REQUIRED_COLUMNS, statusKeyForPath } from "./local-app-source.js";

const API = "https://paprikaapp.com/api/v2/sync";
const CORE_DATA_EPOCH_S = 978_307_200;
/** Core Data seconds for a LOCAL wall-clock time, so assertions hold in any TZ. */
const coreData = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0) =>
  new Date(y, mo - 1, d, h, mi, s).getTime() / 1000 - CORE_DATA_EPOCH_S;

const tmp = useTempDir("mcp-paprika-local-app-");
let dbPath: string;

/** A Paprika-app-shaped database: every column the source requires, plus a few rows. */
function buildDb(opts: { drop?: string } = {}): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  for (const [table, columns] of Object.entries(REQUIRED_COLUMNS)) {
    const cols = columns.filter((c) => `${table}.${c}` !== opts.drop);
    db.exec(`CREATE TABLE ${table} (${cols.join(", ")})`);
  }
  if (opts.drop !== undefined) return db; // layout-only: the rows below use every column
  db.exec(`
    INSERT INTO ZCOOKBOOK (Z_PK, ZUID) VALUES (1, 'BOOK-1');
    INSERT INTO ZRECIPECATEGORY (Z_PK, Z_OPT, ZUID, ZNAME, ZORDERFLAG, ZPARENT, ZCOOKBOOK, ZSTATUS) VALUES
      (1, 1, 'CAT-B', 'Dinner', 2, NULL, NULL, 'unmodified'), (2, 1, 'CAT-A', 'Soup', 1, 1, 1, 'unmodified');
    INSERT INTO ZRECIPE (Z_PK, Z_OPT, ZUID, ZNAME, ZINGREDIENTS, ZDIRECTIONS, ZSYNCHASH, ZSTATUS, ZRATING,
      ZINTRASH, ZISPINNED, ZONFAVORITES, ZCREATED, ZCOOKBOOK, ZPREPMINUTES, ZSERVINGSMIN, ZPHOTO) VALUES
      (1, 3, 'R1', 'Soup', 'water', 'boil', 'HASH1', 'unmodified', 4, 0, 1, 0, ${coreData(2018, 9, 4, 9, 16, 5)}, 1, 10, 2.5, 'p.jpg'),
      (2, 7, 'R2', 'Edited in app', '', '', 'HASH2', 'modified', 0, 1, 0, 1, NULL, NULL, NULL, NULL, NULL),
      (3, 2, 'R3', 'Gone', '', '', 'HASH3', 'deleted', 0, 0, 0, 0, NULL, NULL, NULL, NULL, NULL);
    INSERT INTO Z_15CATEGORIES (Z_15RECIPES, Z_16CATEGORIES) VALUES (1, 1), (1, 2);
    INSERT INTO ZGROCERYAISLE (Z_PK, Z_OPT, ZUID, ZNAME, ZORDERFLAG, ZSTATUS) VALUES (1, 1, 'AISLE-1', 'Produce', 0, 'unmodified');
    INSERT INTO ZGROCERYLIST (Z_PK, Z_OPT, ZUID, ZNAME, ZORDERFLAG, ZISDEFAULT, ZREMINDERSLIST, ZSTATUS) VALUES
      (1, 1, 'LIST-1', 'Groceries', 0, 1, 'Groceries', 'unmodified');
    INSERT INTO ZGROCERYITEM (Z_PK, Z_OPT, ZUID, ZNAME, ZINGREDIENT, ZAISLENAME, ZAISLE, ZLIST, ZPURCHASED, ZORDERFLAG,
      ZQUANTITY, ZINSTRUCTION, ZRECIPENAME, ZSEPARATE, ZSTATUS) VALUES
      (1, 1, 'ITEM-1', '2 carrots', 'carrots', 'Produce', 1, 1, 1, 5, '2', '', NULL, 0, 'unmodified');
    INSERT INTO ZMEALTYPE (Z_PK, Z_OPT, ZUID, ZNAME, ZCOLOR, ZORDERFLAG, ZORIGINALTYPE, ZEXPORTALLDAY, ZEXPORTTIME, ZSTATUS) VALUES
      (3, 1, 'TYPE-DINNER', 'Dinner', '#2161C9', 2, 2, 0, 64800.0, 'unmodified');
    INSERT INTO ZMEAL (Z_PK, Z_OPT, ZUID, ZRECIPE, ZNAME, ZDATE, ZTYPE, ZORDERFLAG, ZISINGREDIENT, ZSCALE, ZSTATUS) VALUES
      (1, 1, 'MEAL-1', 1, 'Soup', ${coreData(2022, 2, 3)}, 3, 0, 0, NULL, 'unmodified');
    INSERT INTO ZPANTRYITEM (Z_PK, Z_OPT, ZUID, ZINGREDIENT, ZAISLENAME, ZAISLE, ZEXPIRATIONDATE, ZHASEXPIRATION, ZINSTOCK,
      ZPURCHASEDATE, ZQUANTITY, ZLOCATION, ZNOTES, ZSTATUS) VALUES
      (1, 1, 'PANTRY-1', 'rice', 'Grains', NULL, NULL, 0, 1, ${coreData(2021, 6, 30)}, '1 bag', NULL, NULL, 'unmodified');
    INSERT INTO ZSYNCSTATUS (ZNAME, ZREVISION) VALUES ('recipes', 1556), ('groceries', 2998), ('meals', 65);
  `);
  return db;
}

function open(): LocalAppSource {
  return LocalAppSource.open(dbPath, SILENT_LOG).match(
    (s) => s,
    (reason) => {
      throw new Error(reason);
    },
  );
}

const read = (source: LocalAppSource, path: string): unknown =>
  source.read(path)?.match(
    (v) => v,
    (e) => e,
  );

beforeEach(async () => {
  await tmp.setup();
  dbPath = join(tmp.dir(), "Paprika.sqlite");
});
afterEach(async () => {
  await tmp.teardown();
});

describe("LocalAppSource", () => {
  it("refuses a missing database or one missing a column it reads", () => {
    expect(LocalAppSource.open(dbPath, SILENT_LOG)._unsafeUnwrapErr()).toContain("cannot read");
    buildDb({ drop: "ZRECIPE.ZSYNCHASH" }).close();
    const opened = LocalAppSource.open(dbPath, SILENT_LOG);
    expect(opened._unsafeUnwrapErr()).toContain("ZRECIPE.ZSYNCHASH");
  });

  it("serves a recipe in the server's wire shape", () => {
    buildDb().close();
    expect(read(open(), "/recipe/R1/")).toMatchObject({
      uid: "R1",
      name: "Soup",
      ingredients: "water",
      description: "",
      hash: "HASH1",
      categories: ["CAT-A", "CAT-B"],
      rating: 4,
      in_trash: false,
      is_pinned: true,
      on_grocery_list: false,
      created: "2018-09-04 09:16:05",
      photo: "p.jpg",
      photo_large: null,
      photo_url: null,
      image_url: null,
      cookbook_uid: "BOOK-1",
      prep_minutes: 10,
      servings_min: 2.5,
      nutrition: null,
    });
  });

  it("gives an app-edited recipe a hash that moves with each save, and hides deleted ones", () => {
    buildDb().close();
    const source = open();
    expect(read(source, "/recipes/")).toEqual([
      { uid: "R1", hash: "HASH1" },
      { uid: "R2", hash: "HASH2~local-7" },
    ]);
    expect(read(source, "/recipe/R3/")).toMatchObject({ status: 404 });
    expect(read(source, "/recipe/NOPE/")).toMatchObject({ status: 404 });
  });

  it("resolves foreign keys to uids and dates to local wall-clock strings", () => {
    buildDb().close();
    const source = open();
    expect(read(source, "/categories/")).toContainEqual({
      uid: "CAT-A",
      name: "Soup",
      order_flag: 1,
      parent_uid: "CAT-B",
      cookbook_uid: "BOOK-1",
    });
    expect(read(source, "/groceries/")).toEqual([
      {
        uid: "ITEM-1",
        name: "2 carrots",
        ingredient: "carrots",
        aisle: "Produce",
        aisle_uid: "AISLE-1",
        list_uid: "LIST-1",
        purchased: true,
        order_flag: 5,
        quantity: "2",
        instruction: "",
        recipe: null,
        recipe_uid: null,
        separate: false,
      },
    ]);
    expect(read(source, "/meals/")).toEqual([
      {
        uid: "MEAL-1",
        recipe_uid: "R1",
        name: "Soup",
        date: "2022-02-03 00:00:00",
        type: 2,
        type_uid: "TYPE-DINNER",
        order_flag: 0,
        is_ingredient: false,
        scale: null,
      },
    ]);
    expect(read(source, "/mealtypes/")).toMatchObject([{ export_time: 64800, original_type: 2, color: "#2161C9" }]);
    expect(read(source, "/pantry/")).toMatchObject([
      { purchase_date: "2021-06-30 00:00:00", expiration_date: null, aisle_uid: null, in_stock: true },
    ]);
  });

  it("serves only sync read paths, and reports the counters the app applied", () => {
    buildDb().close();
    const source = open();
    expect(source.read("/status/")).toBeUndefined();
    expect(source.read("/bookmarks/")).toBeUndefined();
    expect(source.appliedRevisions()._unsafeUnwrap()).toEqual({ recipes: 1556, groceries: 2998, meals: 65 });
    expect(statusKeyForPath("/recipe/R1/")).toBe("recipes");
    expect(statusKeyForPath("/groceries/")).toBe("groceries");
    expect(statusKeyForPath("/photo/P1/")).toBeUndefined();
    expect(statusKeyForPath("/notify/")).toBeUndefined();
  });

  it("sees the app's changes on the next read", () => {
    const db = buildDb();
    const source = open();
    db.exec(`UPDATE ZRECIPE SET ZNAME = 'Better soup' WHERE ZUID = 'R1'`);
    db.close();
    expect(read(source, "/recipe/R1/")).toMatchObject({ name: "Better soup" });
  });
});

describe("PaprikaClient in local app mode", () => {
  const hits: string[] = [];
  let serverStatus: Record<string, number> = {};
  const server = setupServer(
    http.get(`${API}/status/`, () => {
      hits.push("status");
      return HttpResponse.json({ result: serverStatus });
    }),
    http.get(`${API}/recipes/`, () => {
      hits.push("recipes");
      return HttpResponse.json({ result: [{ uid: "R1", hash: "SERVER-NEWER" }] });
    }),
    http.get(`${API}/groceries/`, () => {
      hits.push("groceries");
      return HttpResponse.json({ result: [] });
    }),
  );
  beforeAll(() => server.listen({ onUnhandledFrame: "error" }));
  afterEach(() => {
    server.resetHandlers();
    hits.length = 0;
  });
  afterAll(() => server.close());

  function client(): PaprikaClient {
    buildDb().close();
    return new PaprikaClient("a@example.com", "pw", SILENT_LOG, { local: open() });
  }

  it("reads over the network until a status read shows the app is current", async () => {
    const c = client();
    expect((await c.listRecipes())._unsafeUnwrap()).toEqual([{ uid: "R1", hash: "SERVER-NEWER" }]);
    expect(hits).toEqual(["recipes"]);
  });

  it("reads a resource locally while the app's applied counter equals the server's", async () => {
    const c = client();
    serverStatus = { recipes: 1556, groceries: 2998 };
    await c.getSyncStatus();
    expect((await c.listRecipes())._unsafeUnwrap()).toHaveLength(2);
    expect((await c.getRecipe("R1"))._unsafeUnwrap().name).toBe("Soup");
    expect((await c.listGroceryItems())._unsafeUnwrap()).toHaveLength(1);
    expect(hits).toEqual(["status"]);
  });

  it("goes to the network for a resource the app is behind on", async () => {
    // Another device (or our own write) moved the server's counter; the app hasn't
    // synced it down, so its copy could be stale and must not be served.
    const c = client();
    serverStatus = { recipes: 1557, groceries: 2998 };
    await c.getSyncStatus();
    expect((await c.listRecipes())._unsafeUnwrap()).toEqual([{ uid: "R1", hash: "SERVER-NEWER" }]);
    expect((await c.listGroceryItems())._unsafeUnwrap()).toHaveLength(1);
    expect(hits).toEqual(["status", "recipes"]);
  });

  it("maps a missing local recipe to the server's 404", async () => {
    const c = client();
    serverStatus = { recipes: 1556 };
    await c.getSyncStatus();
    const e = (await c.getRecipe("NOPE"))._unsafeUnwrapErr();
    expect(e).toMatchObject({ status: 404 });
  });
});
