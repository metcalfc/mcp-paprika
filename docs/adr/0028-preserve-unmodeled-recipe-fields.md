# ADR-0028: Preserve unmodeled recipe wire fields on save

**Status:** Accepted (2026-12-18)

## Context

A recipe save is a whole-object replace ([wire-format.md](../wire-format.md#all-fields-required-on-save-writes-are-full-object-replacements)): any key missing from the POST body is cleared server-side. `RecipeSchema` was a plain `z.object`, which strips every key it doesn't model, and `recipeToApiPayload` re-emitted only the modeled keys.

Paprika 4 added keys to the recipe. A live Paprika 4 account (2026-12-18, 399 recipes, a sample of 10) returned 36 keys per recipe, 8 of which this server didn't model: `cook_minutes`, `cookbook_uid`, `metadata_version`, `nutrition`, `prep_minutes`, `servings_max`, `servings_min`, `total_minutes`. All 10 sampled recipes carried them. So every recipe write this server made would have erased the recipe's cookbook, structured nutrition, and minute and servings ranges.

## Decision

Carry unmodeled keys through opaquely and echo them on save.

- `RecipeSchema` parses the modeled fields as before, but over `.loose()`, so unknown keys survive validation. The transform moves them into a new `Recipe.extra` record. They never become stray top-level fields on the camelCase `Recipe`.
- `recipeToApiPayload` spreads `extra` first and the modeled fields after, so a modeled field always wins a key collision.
- `extra` is optional on `RecipeStoredSchema`, so blobs cached before this change still parse.
- Those older blobs lack `extra`, and saving one would still erase the Paprika 4 fields. So `recipes/index.json` now carries a reserved `__format` key. An index without the current format loads as empty, and the next sync re-fetches every recipe once.

This preserves the fields without modeling them. A tool that wants to _edit_ one of them (say, servings ranges) promotes it to a modeled field later. Until then, nothing is lost.

## Rejected alternatives

### Model the 8 Paprika 4 fields explicitly

This is the right move for any field a tool will edit, but it's the wrong safety net. Paprika will add keys again, and each addition would silently resume erasing data until someone noticed. Passthrough fails safe; modeling alone fails open.

### Re-fetch the recipe from the server immediately before each save

This guarantees a fresh pre-image, but it doubles the request count on every write against an API that rate-limits aggressively (#573), and it still drops the keys unless the schema keeps them. It solves staleness, not stripping.

### Detect stale blobs at boot by reading each one

This targets only the blobs that lack `extra`, instead of re-fetching everything. But it reads every recipe file on every boot, adding startup latency where slow startup already drops stdio clients' tools (#603). The format marker costs one re-sync, once.

## Consequences

- The first boot after upgrading re-fetches every recipe.
- The content hash (`computeRecipeHash`) still covers only the 27 modeled fields. On the sampled account, stored hashes matched that algorithm for 1 recipe in 10, and adding the Paprika 4 keys (all `null` in the sample) as `null`, `""` or `0` matched none. The stored hash reflects whichever client last wrote the recipe, so a mismatch is not evidence that the algorithm is wrong for our own writes.
