#!/usr/bin/env node
// tools/print-ready/build-catalog.mjs
//
// catalog/manifest.json  ->  sql/seed-catalog.sql  (+ storefront thumbs, + optional push)
//
// This is the ingestion seam the dossier asked for: "products must be insertable
// programmatically by an external media-generation tool — keep the insert path
// clean and callable, don't assume hand-entry only."
//
//   node tools/print-ready/build-catalog.mjs                    # write sql/seed-catalog.sql
//   node tools/print-ready/build-catalog.mjs --write-public     # also copy thumbs into public/images/products
//   node tools/print-ready/build-catalog.mjs --live             # seed as status='live' (default: 'draft')
//   node tools/print-ready/build-catalog.mjs --only psych-lockup-hoodie,one-king-tee
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node tools/print-ready/build-catalog.mjs --push [--dry-run]
//
// Order of operations on a fresh DB:
//   1. schema.sql
//   2. sql/migration-full.sql
//   3. sql/migration-storefront-columns.sql
//   4. sql/migration-catalog-reconcile.sql     <- adds slug/display_order/title bridge
//   5. sql/seed-catalog.sql                    <- this file
//
// Secrets: nothing is read from disk and nothing is printed. --push takes the key
// from the environment only, and --dry-run prints the shape of the request with
// the key masked.

import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const MANIFEST = path.join(REPO, 'catalog', 'manifest.json');
const SQL_OUT = path.join(REPO, 'sql', 'seed-catalog.sql');
const PUBLIC_PRODUCTS = path.join(REPO, 'public', 'images', 'products');

export const APPAREL_SIZES = ['XS', 'S', 'M', 'L', 'XL', '2XL', '3XL'];
export const ONE_SIZE = ['One Size'];
export const PRINT_SIZES = ['8x10', '11x14', '16x20', '18x18', '24x24'];

function parseArgs(argv) {
  const o = { status: 'draft', writePublic: false, push: false, dryRun: false, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--live') o.status = 'live';
    else if (a === '--write-public') o.writePublic = true;
    else if (a === '--push') o.push = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--only') o.only = String(argv[++i]).split(',').map((x) => x.trim());
    else if (a === '--help' || a === '-h') { console.log('see the header comment of this file'); process.exit(0); }
    else { console.error(`unknown flag: ${a}`); process.exit(2); }
  }
  return o;
}

/** SQL string literal, single quotes doubled. null/undefined -> NULL. */
export const q = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);
const arr = (list) => `array[${list.map(q).join(',')}]`;
const jsonb = (o) => q(JSON.stringify(o ?? {})) + '::jsonb';

export function sizesFor(p) {
  if (Array.isArray(p.sizes) && p.sizes.length) return p.sizes;
  const t = String(p.product_type || p.type || '').toLowerCase();
  if (/hoodie|tee|t-shirt|shirt|sweat/.test(t)) return APPAREL_SIZES;
  if (/cap|hat|beanie/.test(t)) return ONE_SIZE;
  if (/print|poster|canvas|art/.test(t)) return PRINT_SIZES.slice(0, 3);
  return ONE_SIZE;
}

function assetFor(manifest, p) {
  const list = manifest.assets || [];
  return list.find((a) => a.product === p.slug) || list.find((a) => a.slug === p.art) || null;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const manifest = JSON.parse(await fs.readFile(MANIFEST, 'utf8'));
  if (!Array.isArray(manifest.products) || manifest.products.length === 0) {
    console.error(`${path.relative(REPO, MANIFEST)} has no "products" array — add catalog rows there first.`);
    process.exit(1);
  }
  const chosen = manifest.products.filter((p) => !opt.only || opt.only.includes(p.slug));

  // ---- resolve images (copy thumbs to public/ first so the SQL can reference them)
  for (const p of chosen) {
    const asset = assetFor(manifest, p);
    if (opt.writePublic && asset?.thumb) {
      const src = path.resolve(REPO, asset.thumb);
      const ok = await fs.stat(src).catch(() => null);
      if (ok) {
        await fs.mkdir(PUBLIC_PRODUCTS, { recursive: true });
        const destName = `${p.slug}.jpg`;
        await fs.copyFile(src, path.join(PUBLIC_PRODUCTS, destName));
        p.image = `/images/products/${destName}`;
        if (asset.master && !p.print_file) p.print_file = path.relative(REPO, path.resolve(REPO, asset.master));
        console.log(`thumb   ${p.slug} -> public/images/products/${destName}`);
      } else {
        console.warn(`thumb   ${p.slug}: ${asset.thumb} not found, leaving image_url as-is`);
      }
    }
    if (!p.image) {
      console.error(`refusing to seed "${p.slug}": no image. Run prep.mjs --product ${p.slug}, or set "image" in the manifest.`);
      process.exit(1);
    }
    p.sizes = sizesFor(p);
    p.variants = p.printify_variant_ids || {};
  }

  // ---- SQL --------------------------------------------------------------
  const L = [];
  L.push(`-- sql/seed-catalog.sql`);
  L.push(`-- GENERATED by tools/print-ready/build-catalog.mjs — do not hand-edit.`);
  L.push(`-- Edit catalog/manifest.json, re-run the tool, paste this file.`);
  L.push(`-- Generated: ${new Date().toISOString()}`);
  L.push(`-- Upserts on store_products.slug, so it is safe to re-run after every art change.`);
  L.push(`-- Requires sql/migration-catalog-reconcile.sql (adds slug, display_order, title bridge).`);
  L.push(`-- Run on the SESSION pooler (port 5432). The transaction pooler (6543) breaks it.`);
  L.push(``);
  L.push(`begin;`);
  L.push(``);
  L.push(`drop table if exists _seed;`);
  L.push(`create temporary table _seed (`);
  L.push(`  slug text primary key, name text, description text, price_cents int,`);
  L.push(`  product_type text, category text, image_url text, back_image_url text,`);
  L.push(`  featured bool, status text, printify_product_id text, display_order int,`);
  L.push(`  sizes text[], variants jsonb`);
  L.push(`) on commit drop;`);
  L.push(``);
  L.push(`insert into _seed values`);
  L.push(chosen.map((p, i) => '  (' + [
    q(p.slug), q(p.name), q(p.description ?? ''), Number(p.price_cents),
    q(p.product_type ?? 'T-Shirt'), q(p.category ?? 'Misfit Army'), q(p.image), q(p.backImage ?? ''),
    String(!!p.featured), q(opt.status), q(p.printify_product_id ?? null), p.display_order ?? (i + 1) * 10,
    arr(p.sizes), jsonb(p.variants),
  ].join(', ') + ')').join(',\n') + ';');
  L.push(``);
  L.push(`-- 1. products ------------------------------------------------------------------`);
  L.push('-- "name" is the physical column; "title" is a generated copy of it (see the');
  L.push("-- reconcile migration) so the storefront's title/name disagreement cannot recur.");
  L.push(`insert into store_products`);
  L.push(`       (slug, name, description, price_cents, product_type, category, image_url,`);
  L.push(`        back_image_url, featured, status, printify_product_id, display_order)`);
  L.push(`  select slug, name, description, price_cents, product_type, category, image_url,`);
  L.push(`         back_image_url, featured, status, printify_product_id, display_order`);
  L.push(`    from _seed`);
  L.push(`on conflict (slug) do update set`);
  L.push(`  name               = excluded.name,`);
  L.push(`  description        = excluded.description,`);
  L.push(`  price_cents        = excluded.price_cents,`);
  L.push(`  product_type       = excluded.product_type,`);
  L.push(`  category           = excluded.category,`);
  L.push(`  image_url          = excluded.image_url,`);
  L.push(`  back_image_url     = coalesce(nullif(excluded.back_image_url, ''), store_products.back_image_url),`);
  L.push(`  featured           = excluded.featured,`);
  L.push(`  printify_product_id= coalesce(excluded.printify_product_id, store_products.printify_product_id),`);
  L.push(`  display_order      = excluded.display_order,`);
  L.push(`  updated_at         = now()`);
  L.push(`  where store_products.status <> 'hidden';   -- never un-hide something you shuttered by hand`);
  L.push(``);
  L.push(`-- 2. sizes / printify variants -------------------------------------------------`);
  L.push("-- one row per (product, size). variant_id stays empty until Printify returns real");
  L.push(`-- variant ids: the size string is NOT a variant id.`);
  L.push(`insert into store_variants (product_id, size, variant_id)`);
  L.push(`  select p.id, s.size, coalesce(sd.variants ->> s.size, '')`);
  L.push(`    from store_products p`);
  L.push(`    join _seed sd on sd.slug = p.slug`);
  L.push(`    cross join lateral unnest(sd.sizes) as s(size)`);
  L.push(`   where p.slug in (select slug from _seed)`);
  L.push(`on conflict (product_id, size) do update`);
  L.push(`  set variant_id = coalesce(nullif(excluded.variant_id, ''), store_variants.variant_id);`);
  L.push(``);
  L.push(`-- 3. drop sizes nobody sells any more ------------------------------------------`);
  L.push(`delete from store_variants v`);
  L.push(` using store_products p`);
  L.push(` where v.product_id = p.id`);
  L.push(`   and p.slug in (select slug from _seed)`);
  L.push(`   and not (v.size = any((select sizes from _seed s where s.slug = p.slug)));`);
  L.push(``);
  L.push(`commit;`);
  L.push(``);
  L.push(`-- verify: expect ${chosen.length} row(s), all '${opt.status}'`);
  L.push(`--   select display_order, slug, name, price_cents, product_type, status, image_url`);
  L.push(`--     from store_products where slug in (select slug from _seed) order by display_order;`);
  L.push(`--   select p.slug, count(v.id) sizes from store_products p`);
  L.push(`--     left join store_variants v on v.product_id = p.id`);
  L.push(`--    where p.slug in (select slug from _seed) group by p.slug;`);
  L.push(``);

  await fs.mkdir(path.dirname(SQL_OUT), { recursive: true });
  await fs.writeFile(SQL_OUT, L.join('\n'));
  const totalVariants = chosen.reduce((n, p) => n + p.sizes.length, 0);
  console.log(`sql     ${path.relative(REPO, SQL_OUT)}  ${chosen.length} product(s), ${totalVariants} variant row(s)`);

  // keep the resolved image refs in the manifest so the repo and the DB agree
  if (opt.writePublic) {
    await fs.writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + '\n');
    console.log(`manifest ${path.relative(REPO, MANIFEST)} updated with the copied image paths`);
  }

  // ---- optional push ----------------------------------------------------
  if (opt.push) {
    const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) {
      console.error('--push needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment. Nothing sent.');
      process.exit(1);
    }
    const body = chosen.map((p) => ({
      slug: p.slug, name: p.name, description: p.description ?? '', price_cents: p.price_cents,
      product_type: p.product_type, category: p.category, image_url: p.image, back_image_url: p.backImage ?? '',
      featured: !!p.featured, status: opt.status, printify_product_id: p.printify_product_id ?? null,
      display_order: p.display_order,
    }));
    const endpoint = `${url.replace(/\/$/, '')}/rest/v1/store_products?on_conflict=slug`;
    if (opt.dryRun) {
      console.log(`dry-run POST ${endpoint}`);
      console.log(`             ${body.length} row(s): ${body.map((b) => b.slug).join(', ')}`);
      console.log(`             headers: apikey=<redacted> Authorization=Bearer <redacted> Prefer=resolution=merge-duplicates`);
    } else {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
                   Prefer: 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify(body),
      });
      console.log(`push    ${res.status} ${res.statusText}`);
      if (!res.ok) { console.log((await res.text()).slice(0, 2000)); process.exit(1); }
    }
  }
}

main().catch((e) => { console.error(e.stack || e.message); process.exit(1); });
