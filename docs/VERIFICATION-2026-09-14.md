# VERIFICATION — 2026-09-14 (catalog + prepress session)

Rule of this project: no "it works" without the command that proved it. Everything
below was run in this session, in this checkout, on `arena/01a0a1c5-misfit-store`.

## What ran clean

| check | command | result |
|---|---|---|
| type-check | `npm run typecheck` (`tsc --noEmit -p tsconfig.app.json`) | **0 errors** (was 74 — see below) |
| production build | `npm run build` | `dist/index.html 582.50 kB │ gzip: 173.12 kB`, `✓ built in 3.87s` |
| SQL parses | `pglast.parse_sql()` (libpg_query, the real Postgres grammar) | `schema.sql` 17 stmts OK · `sql/migration-full.sql` 6 OK · `sql/migration-storefront-columns.sql` 1 OK · `sql/migration-catalog-reconcile.sql` 13 OK · `sql/seed-catalog.sql` 8 OK |
| prepress, real run | `node tools/print-ready/prep.mjs --in staging/generated/psych-lockup.png --preset dtg-4500 --extract-art --force --product psych-lockup-hoodie --garment Hoodie` | `ok psych-lockup 1024x1024 -> 4500x5400 5.27x 68dpi lanczos3` in 12.3 s; wrote 4.9 MB alpha PNG master + proof + thumb; dropped 2 floating specks |
| engine fallback is loud, not silent | `UPSCALER_BIN=/nonexistent/upscaler node tools/print-ready/prep.mjs ...` | `! furnace-hymn: UPSCALER_BIN failed (spawn ... ENOENT); fell back to lanczos3`, file still produced |
| catalog build | `node tools/print-ready/build-catalog.mjs --write-public` | 4 thumbs copied, `sql/seed-catalog.sql` with **12 products / 72 variant rows** |
| backlog audit | `node tools/print-ready/prep.mjs --in public/images --check -r --preset dtg-4500` | 157 files, none of them print-res (table below) |
| mark generator | `python3 tools/print-ready/misfit-mark.py --front MISFIT --back PSYCH --preset dtg-4500 --frame --subline "ONE KING, ONE BLOOD, ONE WAR"` | `brand/misfit-psych-lockup.svg`, cap 935 px, `metrics=measured` (FreeType, not estimates) |

## Not done / not claimed

* **Nothing was executed against your Postgres.** No Supabase credentials exist in
  this sandbox by design, so `sql/seed-catalog.sql` and the reconcile migration are
  *parser-validated*, not run. Read the two `select`s at the end of each file after
  pasting — that is the check that matters (12 rows, all `draft`, sizes per product).
* **Nothing was pushed to Printify.** `store_variants.variant_id` is seeded empty on
  purpose; a blank variant id is honest, a guessed one ships the wrong shirt.
* `src/data/products.ts` (`SEED_PRODUCTS`) and the `DEFAULT_PRODUCTS` array in
  `src/lib/store.ts` are now **unused** by the storefront — `Store.tsx` renders only
  `useAppData().products`, which is Supabase. Left in place (deleting is your call),
  but do not treat them as the catalog. The catalog is `catalog/manifest.json`.

## Why typecheck went 74 -> 0

`tsconfig.app.json` had no `baseUrl`/`paths`, while `tsconfig.json` did. So every
`@/...` import failed to resolve and tsc cascaded: `Cannot find module '@/lib/store'`,
then implicit-`any` and `{}`-property errors in every file that imported through the
alias. 68 of the 74 errors were that cascade. Adding the alias map to the app project
fixed them all and left six real ones, which are the parts of the UI that had drifted
off the data layer:

| error | what it actually was |
|---|---|
| `Cart.tsx` destructures `createOrder` from the context | the context has no `createOrder` (checkout moved to `startCheckout`) — calling it would have thrown |
| `OwnerBar.tsx` imports `supabaseConfigured` | `src/lib/supabase.ts` never exported it, so OwnerBar's "seed mode, no auth without a backend" guard could not work |
| `Admin.tsx` destructures `resetProducts`, then `handleReset()` calls it | not in the context — the "Reset products" button was a guaranteed `TypeError` |
| `Admin.tsx` `loginAdmin(password)` (1 arg) | context signature is `loginAdmin(email, password)`; the admin login could never succeed, which is a *reason the Hall looked broken* |
| same call, `const success = loginAdmin(...)` on an async fn | the promise is always truthy — a failing sign-in would have looked like a pass |

Fixed: alias map in `tsconfig.app.json`; `supabaseConfigured` exported; `Cart.tsx`
drops the dead `createOrder`/`storeUrl`; `Admin.tsx` signs in with email+password
through Supabase and its toolbar button became "Reload from DB" (`refreshProducts` +
`refreshOrders`) instead of a nonexistent destructive reset.

## The audit that answers "do I really have to upscale all of this"

`--check` against `dtg-4500` (4500x5400 = 15" x 12" at 300 dpi), whole repo:

| group | files | source | x needed | dpi at print size |
|---|---|---|---|---|
| `public/images/hall` | 141 | 512-1200 px (median 1000) | 4.5-10.5x | 30-95 |
| `design-01..04` | 4 | 1000 px | 5.4x | 67 |
| `design-05..07` | 3 | 512 px | 10.55x | **34** |
| `design-08` | 1 | 892x1000 | 5.4x | 67 |
| hero / banner / mission | 3 | 1376-1408 px | 7.0x | 92-94 |

So: at a 12-15" garment print, the best thing in this repo lands at 94 dpi and the
worst at 34. The `hall-*` files carry an `orig` filename in `src/data/hall-map.json`
(pointing at PNGs like `10501356579824279959-634efe35605e48d1.png`) — those originals
are the ones worth hunting. **A 4000 px master built from a 1000 px file is a rescue,
not a restoration**: build it once from the biggest thing you have, and let the tool
record the factor it needed (`upscale` in `catalog/manifest.json`) so a 10x product
never quietly looks the same as a 1.5x one.

## Session guardrails, restated

Mode A (wire the backend to the existing UI), per dossier §1 — no redesign, no
framework swap, no Vite bump (still `7.3.2` as shipped here, `^7` was in `package.json`
before I touched nothing). Prices still come from the DB in `api/checkout.ts`; the
webhook's `TITHE_PERCENTAGE = 20` is untouched and still needs your §4.3 answer. No
secret read, printed, or committed; `--push` reads `SUPABASE_SERVICE_ROLE_KEY` from the
environment and masks it under `--dry-run`. Raster masters and staging live in `out/`
and `staging/`, both gitignored; committed art is the small storefront thumbs plus the
SVG vector source under `brand/`.
