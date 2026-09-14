# Misfit Store

"The Hall" storefront — a React + Vite + TypeScript e-commerce site backed by Supabase, with Stripe checkout and Printify fulfillment.

## Stack

- React + TypeScript, bundled with Vite
- Supabase (Postgres + auth) for product data and orders
- Stripe for checkout, Printify for fulfillment
- Deployed on Vercel (serverless functions in `api/`)

## Getting started

```bash
npm install
cp .env.example .env.local   # fill in Supabase/Stripe keys
npm run dev
```

- `npm run build` — production build
- `npm run preview` — preview the production build locally

## Project layout

- `src/pages` — routed pages (Store, Admin, Vault)
- `src/components` — shared UI components
- `src/lib` — Supabase client, auth, data access
- `api/` — Vercel serverless functions (Stripe checkout + webhook)
- `sql/` — database migrations; `schema.sql` is the base schema
- `catalog/manifest.json` — **the catalog**: every product row, in one file
- `tools/print-ready/` — prepress + ingestion tools (see below)
- `brand/` — vector brand sources (`.svg`), the only art that never needs upscaling

## Filling the shelves

The storefront is finished architecture with nothing on it. Two commands stand
between a folder of art and live Hall windows:

```bash
npm run tools:install
node tools/print-ready/prep.mjs --in <your-art> --preset dtg-4500 --extract-art --product <catalog-slug>
npm run catalog:build        # manifest -> public thumbs + sql/seed-catalog.sql
```

`docs/HALL-CATALOG-PIPELINE.md` explains the pipeline, the resolution math and
what is still yours to decide. `docs/VERIFICATION-2026-09-14.md` is the evidence
log for what was run here and what was not. `npm run catalog:check` audits the
whole repo against print resolution without writing anything.

See `HANDOFF-FORGE-MODE.md` and `HANDOFF-STRIPE.md` for the latest session notes on in-place editing ("Forge Mode") and the Stripe/Printify integration status.

