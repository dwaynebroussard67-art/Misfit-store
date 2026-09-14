-- ============================================================
-- sql/migration-catalog-reconcile.sql
--
-- Makes one table satisfy every name the code already uses, so the
-- "the Hall is empty" class of bug cannot come back.
--
-- Why this exists:
--   * schema.sql / api/checkout.ts / api/stripe-webhook.ts use  name
--   * src/lib/data.ts selects                                    title
--   * Forge Mode expects display_order, price, image
-- Whichever one the live DB happens to be missing, the storefront
-- silently renders nothing (fetchProducts swallows the error and
-- returns []) — which looks like "no products" and is not.
--
-- Everything below is conditional: safe to run on a DB that already has
-- some of it, safe to run twice, no data destroyed. Run on the SESSION
-- pooler (port 5432) — the transaction pooler (6543) breaks DDL.
-- ============================================================

-- 1. slug: the stable key the catalog tool upserts on -------------------
do $$ begin
  if not exists (select 1 from information_schema.columns
                  where table_name='store_products' and column_name='slug') then
    alter table store_products add column slug text;
  end if;
end $$;

update store_products
   set slug = lower(regexp_replace(coalesce(name, 'product'), '[^a-zA-Z0-9]+', '-', 'g'))
 where slug is null or slug = '';

-- make it unique-ish per row, then add the constraint the upsert needs
do $$ begin
  if exists (select slug from store_products group by slug having count(*) > 1) then
    raise exception 'store_products.slug has duplicates — fix them (they are the upsert key) before continuing';
  end if;
end $$;

create unique index if not exists store_products_slug_key on store_products (slug);

-- 2. display_order ------------------------------------------------------
do $$ begin
  if not exists (select 1 from information_schema.columns
                  where table_name='store_products' and column_name='display_order') then
    alter table store_products add column display_order integer not null default 0;
    create index if not exists store_products_display_order_idx on store_products (display_order);
    -- keep existing order stable: number the rows by creation time
    with ranked as (
      select id, row_number() over (order by created_at, name) * 10 as n from store_products
    )
    update store_products p set display_order = r.n from ranked r where p.id = r.id;
  end if;
end $$;

-- 3. the title/name bridge (generated columns, never a rename) ---------
do $$ begin
  if exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='name')
     and not exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='title') then
    execute 'alter table store_products add column title text generated always as (name) stored';
    raise notice 'store_products.title added as a generated copy of name';
  end if;

  if exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='title')
     and not exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='name') then
    execute 'alter table store_products add column name text generated always as (title) stored';
    raise notice 'store_products.name added as a generated copy of title';
  end if;
end $$;

-- price / image, the two names Forge Mode reads
do $$ begin
  if exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='price_cents')
     and not exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='price') then
    execute 'alter table store_products add column price numeric generated always as (price_cents::numeric / 100.0) stored';
  end if;
  if exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='image_url')
     and not exists (select 1 from information_schema.columns
              where table_name='store_products' and column_name='image') then
    alter table store_products add column image text generated always as (image_url) stored;
  end if;
end $$;

-- 4. status: allow 'draft' (store.ts has three states, schema.sql allowed two)
do $$
declare r record;
begin
  for r in
    select con.conname, pg_get_constraintdef(con.oid) as def
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid
     where c.relname = 'store_products' and con.contype = 'c'
       and pg_get_constraintdef(con.oid) ilike '%status%'
  loop
    execute format('alter table store_products drop constraint %I', r.conname);
    raise notice 'dropped old status check % (def: %)', r.conname, r.def;
  end loop;
  update store_products set status = 'live' where status is null;
  alter table store_products alter column status set default 'draft';
  if not exists (select 1 from pg_constraint con join pg_class c on c.oid = con.conrelid
                  where c.relname = 'store_products' and con.conname = 'store_products_status_check') then
    alter table store_products
      add constraint store_products_status_check check (status in ('live','hidden','draft'));
  end if;
end $$;

-- 5. variants table (migration-full.sql creates it; this is the safety net)
create table if not exists store_variants (
  id          uuid primary key default gen_random_uuid(),
  product_id  uuid not null references store_products(id) on delete cascade,
  size        text not null,
  variant_id  text not null default '',
  created_at  timestamptz not null default now(),
  unique (product_id, size)
);
create index if not exists store_variants_product_idx on store_variants (product_id);

-- 6. the anon read policy: without this the storefront sees zero rows
do $$ begin
  if exists (select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace
              where c.relname='store_products' and c.relrowsecurity) then
    if not exists (select 1 from pg_policies where tablename='store_products' and policyname='public read live products') then
      create policy "public read live products" on store_products
        for select to anon, authenticated using (status = 'live');
      raise notice 'RLS was on with no public policy — added "public read live products"';
    end if;
    if not exists (select 1 from pg_policies where tablename='store_products' and policyname='owner writes products') then
      create policy "owner writes products" on store_products
        for all to authenticated using (true) with check (true);
      raise notice 'added "owner writes products" for the authenticated (owner) role only';
    end if;
  else
    raise notice 'row-level security is off on store_products: anon can read everything, including draft rows. Fine while testing; turn RLS on before you take money.';
  end if;
end $$;

-- 7. report -------------------------------------------------------------
select column_name, data_type, is_generated
  from information_schema.columns
 where table_name = 'store_products'
 order by ordinal_position;

select status, count(*) from store_products group by status order by status;
