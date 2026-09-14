# THE HALL — catalog + print-ready pipeline

Written 2026-09-14. This is the state of the storefront, the three things that
were actually missing, and the tools now in the repo that do the grinding.

---

## 1. What the audit found

`tools/print-ready/prep.mjs --in public/images --check` against a 4000px print
target, across everything shipped in the repo:

| folder | files | largest | median | at print res |
|---|---|---|---|---|
| `public/images/hall` | 141 | 1200 px | 1000 px | **0** |
| `public/images/products` | 8 | 1000 px | 1000 px | **0** |
| hero / mission band | 6 | 1408 px | 1200 px | 0 |

Nothing in the repo is a print file. At a 12" wide DTG chest print, a 1000 px
source is **83 dpi**; Printify wants 150-300 dpi, and the 4500 x 5400 master
they advertise is 300 dpi at 15" x 12". So "get every image to 4000" is exactly
the right instinct — it is a 4x linear, 16x area magnification on a source that
was only ever screen-res.

The second finding: the eight `design-01..08.jpg` "product images" are **social
renders, not artwork** — a phone bezel around a stone-tablet card, a whole
crowd wearing hoodies. They make fine card photos and fine ad creative. They
cannot be sent to a printer. (Also: the "Arabic" on design-01 is machine-garbled
pseudo-script, so it must not reach a garment.) The manifest now carries a
`note` field on every product with that problem, so the debt is recorded in the
same place as the data.

The third finding is why the storefront looks empty even with a working DB:
`src/lib/data.ts` selected a `title` column while `schema.sql`, `api/checkout.ts`
and `api/stripe-webhook.ts` all use `name`. A missing column in a Supabase
`select()` is an error, and `fetchProducts` swallowed it and returned `[]`.
Zero rows, zero red smoke. Both are now handled: the read takes whichever exists,
and `sql/migration-catalog-reconcile.sql` gives the table both names (one
physical, one `generated always as`), so the disagreement cannot recur.

## 2. The pipeline

```
  your originals (vault / any tool)          new type-only marks
        *.png / *.jpg                             misfit-mark.py
              |                                        |  SVG (vector, infinite)
              +-------------+--------------------------+
                            v
          tools/print-ready/prep.mjs           <- the prepress grind, one command
          isolate art -> alpha, tight crop,
          scale to preset, print sharpen,
          300dpi PNG master + on-garment proof
          + storefront thumb, quality-gated
                            v
              out/print-ready/<slug>/          (gitignored: big, regenerable)
                            v
              catalog/manifest.json           <- single source of truth for the catalog
                            v
          tools/print-ready/build-catalog.mjs
            --write-public -> public/images/products/<slug>.jpg
                            v
              sql/seed-catalog.sql            <- idempotent, upserts on slug
                            v
                    Supabase  store_products / store_variants
```

### commands

```bash
npm --prefix tools/print-ready install     # sharp only, into the tool dir

# 1. audit a folder against a print preset (writes nothing)
node tools/print-ready/prep.mjs --in public/images/hall --preset dtg-4500 --check

# 2. turn a rendered design (art on a black square) into a print master + thumb
node tools/print-ready/prep.mjs --in staging/generated/psych-lockup.png \
  --preset dtg-4500 --extract-art --force --product psych-lockup-hoodie --garment Hoodie

# 3. batch a whole folder
node tools/print-ready/prep.mjs --in ~/vault-exports --preset dtg-4500 --jobs 2 --out out/print-ready

# 4. type-only marks, drawn from real metrics — no upscaling involved
python3 tools/print-ready/misfit-mark.py --front MISFIT --back PSYCH \
  --preset dtg-4500 --frame --subline "ONE KING, ONE BLOOD, ONE WAR"

# 5. catalog rows -> SQL (and the storefront thumbs)
node tools/print-ready/build-catalog.mjs --write-public
# then paste, in order: schema.sql, sql/migration-full.sql,
#   sql/migration-storefront-columns.sql, sql/migration-catalog-reconcile.sql,
#   sql/seed-catalog.sql     (session pooler, port 5432)

# 6. or push straight to Supabase, service-role key from the environment only
SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... \
  node tools/print-ready/build-catalog.mjs --push --dry-run
```

Presets are the pixel boxes at 300 dpi: `dtg-4500`, `dtg-3600`, `chest-1050`,
`square-4000`, `poster-12x12/16x20/18x24`, `mug-8-5x3-5`, `sticker-3x3`,
`web-only`. Add more in `PRESETS` in `prep.mjs` (and `PRESETS` in
`misfit-mark.py` — they are deliberately duplicated so each tool runs alone).

## 3. What the tool will not pretend

* **It does not invent detail.** `lanczos3 + unsharp` resamples honestly: a 4x
  upscale of a 1000 px source is clean and printable, and it is *softer* than a
  real super-res result. That is not a bug to hide — soft prints well on fabric,
  artefacting never does.
* **A super-resolver was tested here and cannot run in this sandbox** (2 CPU
  cores, 3 GB RAM; Real-ESRGAN x4 to 4500 x 5400 needs a GPU or minutes-per-image
  per file). On your desktop it is worth it. Wire it in with
  `UPSCALER_BIN=/path/to/realesrgan-ncnn-vulkan` and prep.mjs's scale step hands
  off to it; without that env var the lanczos path runs, and it always runs the
  same sharpen/crop/size/metadata tail so the two paths produce files that match.
* **Refuse rather than ship.** anything needing more than 4x linear magnification
  is reported and skipped unless you pass `--force`; every product row carries the
  upscale factor it was built from. `--check` gives you the whole backlog as a
  table before you burn an hour.
* Nothing here was executed against your real Postgres. Every `.sql` in the repo
  parses clean under libpg_query (`pglast`) and the JS runs clean under `tsc`
  and `vite build` — pasted here rather than promised: see `docs/VERIFICATION-2026-09-14.md`.

## 4. Still yours to do

| # | thing | why it can't be done from here |
|---|---|---|
| 1 | Drop the **original** art files (whatever is bigger than 1200 px) somewhere I can read them — `staging/originals/` in this repo, or tell me where they live | the repo only has the downscaled copies; a 4000 px master made from 1000 px is always a rescue attempt |
| 2 | `PRINTIFY_SHOP_ID` + real `printify_product_id` / variant ids | needs your Printify account; `api/stripe-webhook.ts` still has the fulfilment TODO and `store_variants.variant_id` is empty |
| 3 | Tithe percentage (`TITHE_PERCENTAGE = 20` is hardcoded in the webhook) | dossier §4.3 is an open `[ D: ... ]` slot |
| 4 | Stripe/Vercel keys, `VITE_ADMIN_PASSWORD`, ntfy topic | placeholder-env-vars-only rule; never paste them to a model |
| 5 | Decide the price ladder (`m['pricing'].note` in the manifest is a placeholder) | margin is a decision, not a default |

## 5. Guardrails kept from the dossier

No secret read from disk, printed, or committed; `--push` takes the key from the
environment and masks it in `--dry-run`. DB-authoritative pricing untouched —
`api/checkout.ts` still ignores client prices and re-reads `price_cents`. No UI
redesign: `Store.tsx` was not opened to add features, only `src/lib/data.ts` and
`src/lib/admin.ts` changed to stop the title/name silent-failure, and to stop
writing a column that is generated. Vite is still `^7.3.2` as shipped in this
repo (`package.json`), not bumped by me. Big rasters stay out of git: `out/` and
`staging/` are ignored, storefront thumbs and the SVG brand source are committed.
