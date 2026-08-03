# THE HALL BUILD DOSSIER — storefront backend spec

D's written spec for wiring this storefront's backend. Parked here for
safekeeping, not yet built against.

## The decoded copy — read the caveat

`THE-HALL-BUILD-DOSSIER-decoded.txt` is a **machine decode, roughly 95%
accurate.** The PDF's embedded font subset defeats normal text extraction, so
the text was recovered by mapping glyph codes by hand. Most of it reads clean;
scattered letters are wrong (e.g. "beinc" for "being", "otorefront" for
"storefront"), and a few identifiers are mangled — notably some table names.

**Treat the PDF as authoritative for anything exact** — table names, env var
spellings, URLs. Use the decode for reading and grepping.

## What it specifies

| Area | Requirement |
|---|---|
| Stack | Vite/React front, Vercel serverless functions, Stripe, Printify, Supabase |
| Pricing | **DB-authoritative.** Server reads price from the products table and ignores any client-sent price. Closes a penny-purchase exploit. |
| Checkout | Line items to Stripe as `metadata.items` — JSON array of `{product_id, size, quantity}` |
| Fulfillment | On successful payment, `POST /v1/shops/{SHOP_ID}/orders.json` with `PRINTIFY_API_KEY` |
| Variant mapping | Printify needs a variant ID **per size**; products store one `printify_product_id` plus a plain size string. `(product, size) -> variant_id` must be mapped — hardcoded map acceptable near-term, a variants table better. Do not assume the size string is a variant ID. |
| Tithe ledger | Each paid order writes a fixed ministry percentage to a `tithe_ledger` table. **Table does not exist yet** — create it and wire the write. |
| Product ingestion | Products must be insertable programmatically by an external media-generation tool. Keep the insert path clean and callable; don't assume hand-entry only. |

## Hard rules D set

1. **Placeholder secrets only.** Never ask for, embed, or hardcode a real key,
   token, or connection string. Every secret is an env var name with a
   placeholder value. D fills in real values himself.
2. All secrets via env vars, never in source.
3. **DB-authoritative pricing must not be broken.** Never trust client-sent
   prices anywhere.
4. **Do not upgrade Vite past ^5.** A forced audit-fix once jumped it to 8 and
   broke the React plugin.
5. In Mode A, **do not replace the UI.** Wire the backend to it. No redesigns,
   no framework swaps, no "improvements" to the frontend.

## Known gotchas he already hit

- **Supabase pooler port:** use the *session* pooler (5432) for migrations. The
  transaction pooler (6543) breaks prepared statements and migrations fail
  silently.
- `SUPABASE_SERVICE_ROLE_KEY` is server-only. If it can reach the browser, the
  build is wrong.

## Blocked — three slots D left open in the dossier

The document has explicit `[ D: ... ]` placeholders that must be filled before
anyone builds to it:

1. **§1 — Mode A or B?** Wire the backend to existing storefront code (A), or
   build the storefront fresh (B)? The backend contract is identical either way.
2. **§4.2 — the Printify `SHOP_ID`** value, or confirmation it's an env var.
3. **§4.3 — the tithe percentage.**

## Definition of done, per the dossier

- Builds and runs locally with placeholder env vars.
- Checkout computes totals server-side from the DB, ignoring client prices.
- A test payment creates an order row, triggers a Printify order call, and
  writes the tithe-ledger row.
- No real secret anywhere in code or output.
- D can drop real keys into `.env` and the Vercel dashboard and go live without
  touching the code.
