begin;

create schema inventory_private;
revoke all on schema inventory_private from public, anon, authenticated;
create role inventory_rpc_writer nologin noinherit nobypassrls;
grant inventory_rpc_writer to postgres;
grant usage, create on schema inventory_private to inventory_rpc_writer;
grant usage on schema public to inventory_rpc_writer;

-- The Supabase project owner can call auth.uid() but cannot grant access to the managed auth schema.
create function inventory_private.actor_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select auth.uid()
$$;

alter table public.inventory add column write_version uuid, add column basis_version uuid;
alter table public.settlements_v2
  add column inventory_tracking boolean,
  add column inventory_application_id uuid;

create table public.inventory_operations (
  user_id uuid not null references auth.users(id) on delete cascade,
  request_id uuid not null,
  operation_id uuid not null default gen_random_uuid() unique,
  kind text not null,
  fingerprint bytea not null,
  result jsonb,
  created_at timestamptz not null default now(),
  primary key (user_id, request_id)
);

create table public.inventory_movements (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  stock_location text not null default 'store',
  store_id text,
  product_id text not null,
  store_name text,
  product_name text not null,
  movement_type text not null check (movement_type in
    ('manual', 'incoming', 'overwrite', 'sale', 'restore', 'settlement_edit', 'initial', 'other')),
  previous_qty integer not null,
  resulting_qty integer not null,
  quantity_delta bigint generated always as (resulting_qty::bigint - previous_qty::bigint) stored,
  created_at timestamptz not null default clock_timestamp(),
  operation_id uuid,
  settlement_id uuid,
  period_month text,
  sold_qty integer check (sold_qty > 0),
  application_id uuid,
  basis_version uuid,
  restores_movement_id bigint unique references public.inventory_movements(id),
  check (
    (stock_location = 'store' and store_id is not null and store_name is not null)
    or (stock_location = 'headquarters' and store_id is null and store_name is null
      and movement_type in ('initial', 'manual') and operation_id is null and settlement_id is null
      and period_month is null and sold_qty is null and basis_version is null)
  ),
  check (previous_qty <> resulting_qty
    or (movement_type = 'sale' and sold_qty is not null and resulting_qty = 0)
    or (stock_location = 'headquarters' and movement_type = 'initial' and previous_qty = 0 and resulting_qty = 0)),
  check ((movement_type = 'restore') = (restores_movement_id is not null)),
  check ((movement_type in ('sale', 'restore')) = (application_id is not null))
);

create index inventory_movements_recent on public.inventory_movements (user_id, created_at desc, id desc);
create index inventory_movements_store_recent on public.inventory_movements (user_id, store_id, created_at desc, id desc);
create index inventory_movements_headquarters_recent on public.inventory_movements (user_id, created_at desc, id desc)
  where stock_location = 'headquarters';
create unique index inventory_movements_sale_once on public.inventory_movements (user_id, application_id, product_id)
  where movement_type = 'sale';

alter table public.inventory_movements enable row level security;
alter table public.inventory_operations enable row level security;
revoke all on public.inventory_movements, public.inventory_operations from public, anon, authenticated;
revoke all on sequence public.inventory_movements_id_seq from public, anon, authenticated;
grant select on public.inventory_movements to authenticated, inventory_rpc_writer;
grant select, insert, update on public.inventory_operations to inventory_rpc_writer;
create policy inventory_movements_read_own on public.inventory_movements for select
  to authenticated using (user_id = (select auth.uid()));
create policy inventory_movements_rpc_read_own on public.inventory_movements for select
  to inventory_rpc_writer using (user_id = (select inventory_private.actor_id()));
create policy inventory_operations_rpc_own on public.inventory_operations for all
  to inventory_rpc_writer using (user_id = (select inventory_private.actor_id()))
  with check (user_id = (select inventory_private.actor_id()));

create table inventory_private.cutover (
  enabled boolean not null,
  prepared_at timestamptz not null default clock_timestamp()
);
insert into inventory_private.cutover (enabled) values (false);
grant select on inventory_private.cutover to inventory_rpc_writer;

-- A trusted writer stages exactly one row mutation. The trigger consumes it in the same transaction.
create table inventory_private.movement_context (
  transaction_id bigint not null,
  user_id uuid not null,
  store_id text not null,
  product_id text not null,
  kind text not null,
  operation_id uuid not null,
  settlement_id uuid,
  period_month text,
  sold_qty integer,
  application_id uuid,
  restores_movement_id bigint,
  primary key (transaction_id, user_id, store_id, product_id)
);
grant insert on inventory_private.movement_context to inventory_rpc_writer;

-- Existing browser policies/grants remain in effect until cutover. The RPC role is never a browser role.
grant select on public.stores, public.products, public.marketplace_settings to inventory_rpc_writer;
grant select, insert, update on public.inventory to inventory_rpc_writer;
grant select, insert, update, delete on public.settlements_v2, public.settlement_lines_v2,
  public.settlement_product_stats to inventory_rpc_writer;
create policy inventory_rpc_stores on public.stores for select to inventory_rpc_writer using (user_id = (select inventory_private.actor_id()));
create policy inventory_rpc_products on public.products for select to inventory_rpc_writer using (user_id = (select inventory_private.actor_id()));
create policy inventory_rpc_marketplace on public.marketplace_settings for select to inventory_rpc_writer using (user_id = (select inventory_private.actor_id()));
create policy inventory_rpc_stock on public.inventory for all to inventory_rpc_writer
  using (user_id = (select inventory_private.actor_id())) with check (user_id = (select inventory_private.actor_id()));
create policy inventory_rpc_headers on public.settlements_v2 for all to inventory_rpc_writer
  using (user_id = (select inventory_private.actor_id())) with check (user_id = (select inventory_private.actor_id()));
create policy inventory_rpc_lines on public.settlement_lines_v2 for all to inventory_rpc_writer
  using (user_id = (select inventory_private.actor_id())) with check (user_id = (select inventory_private.actor_id()));
create policy inventory_rpc_stats on public.settlement_product_stats for all to inventory_rpc_writer
  using (user_id = (select inventory_private.actor_id())) with check (user_id = (select inventory_private.actor_id()));

revoke truncate on public.inventory, public.stores, public.products, public.settlements_v2,
  public.settlement_lines_v2, public.settlement_product_stats from public, anon, authenticated;
revoke execute on function public.create_manual_settlement_with_inventory(text,text,numeric,jsonb),
  public.apply_manual_settlement_inventory(text), public.delete_manual_settlement(uuid) from public, anon;

create function inventory_private.prepare_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare ctx_kind text;
begin
  if tg_op = 'UPDATE' and (new.user_id, new.store_id, new.product_id) is distinct from
      (old.user_id, old.store_id, old.product_id) then
    raise exception 'INVENTORY_KEY_IMMUTABLE' using errcode = '23514';
  end if;
  perform 1 from public.stores s where s.id = new.store_id and s.user_id = new.user_id for share;
  if not found then raise exception 'INVENTORY_OWNERSHIP' using errcode = '42501'; end if;
  perform 1 from public.products p where p.id = new.product_id and p.user_id = new.user_id for share;
  if not found then raise exception 'INVENTORY_OWNERSHIP' using errcode = '42501'; end if;
  if new.on_hand_qty is null or new.on_hand_qty < 0 then
    raise exception 'INVALID_INVENTORY_QUANTITY' using errcode = '22023';
  end if;

  select c.kind into ctx_kind from inventory_private.movement_context c
    where (c.transaction_id, c.user_id, c.store_id, c.product_id) =
      (pg_catalog.txid_current(), new.user_id, new.store_id, new.product_id);
  if tg_op = 'INSERT' then
    new.write_version := pg_catalog.gen_random_uuid();
    new.basis_version := pg_catalog.gen_random_uuid();
  elsif old.on_hand_qty = new.on_hand_qty and ctx_kind is distinct from 'overwrite' then
    new.write_version := old.write_version;
    new.basis_version := old.basis_version;
    if ctx_kind = 'sale' and new.basis_version is null then
      new.basis_version := pg_catalog.gen_random_uuid();
    end if;
  else
    new.write_version := pg_catalog.gen_random_uuid();
    if ctx_kind in ('incoming', 'sale', 'restore') then
      new.basis_version := coalesce(old.basis_version, pg_catalog.gen_random_uuid());
    else
      new.basis_version := pg_catalog.gen_random_uuid();
    end if;
  end if;
  return new;
end $$;

create function inventory_private.record_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  row_data public.inventory;
  ctx inventory_private.movement_context;
  before_qty integer;
  after_qty integer;
  store_label text;
  product_label text;
begin
  if tg_op = 'DELETE' then
    row_data := old;
    before_qty := old.on_hand_qty;
    after_qty := 0;
  else
    row_data := new;
    before_qty := case when tg_op = 'UPDATE' then old.on_hand_qty else 0 end;
    after_qty := new.on_hand_qty;
    delete from inventory_private.movement_context c
      where (c.transaction_id, c.user_id, c.store_id, c.product_id) =
        (pg_catalog.txid_current(), new.user_id, new.store_id, new.product_id)
      returning c.* into ctx;
  end if;
  if before_qty = after_qty and not coalesce(ctx.kind = 'sale' and ctx.sold_qty > 0 and after_qty = 0, false) then
    return null;
  end if;
  -- During an account cascade the owner is already gone. Parent cascades are captured before deletion.
  if not exists (select 1 from auth.users u where u.id = row_data.user_id) then return null; end if;
  select s.name into store_label from public.stores s where s.id = row_data.store_id and s.user_id = row_data.user_id;
  select p.name into product_label from public.products p where p.id = row_data.product_id and p.user_id = row_data.user_id;
  if tg_op = 'DELETE' and (store_label is null or product_label is null) then return null; end if;
  insert into public.inventory_movements (
    user_id, store_id, product_id, store_name, product_name, movement_type, previous_qty, resulting_qty,
    operation_id, settlement_id, period_month, sold_qty, application_id, basis_version, restores_movement_id
  ) values (
    row_data.user_id, row_data.store_id, row_data.product_id, store_label, product_label,
    case when tg_op = 'INSERT' and ctx.kind = 'manual' then 'initial' else coalesce(ctx.kind, 'other') end,
    before_qty, after_qty, ctx.operation_id, ctx.settlement_id, ctx.period_month, ctx.sold_qty,
    ctx.application_id, row_data.basis_version, ctx.restores_movement_id
  );
  return null;
end $$;

create function inventory_private.capture_parent_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from auth.users u where u.id = old.user_id) then return old; end if;
  insert into public.inventory_movements (
    user_id, store_id, product_id, store_name, product_name, movement_type, previous_qty, resulting_qty, basis_version
  )
  select i.user_id, i.store_id, i.product_id, s.name, p.name, 'other', i.on_hand_qty, 0, i.basis_version
    from public.inventory i
    join public.stores s on s.id = i.store_id and s.user_id = i.user_id
    join public.products p on p.id = i.product_id and p.user_id = i.user_id
    where i.user_id = old.user_id and i.on_hand_qty <> 0
      and case when tg_table_name = 'stores' then i.store_id = old.id else i.product_id = old.id end
    for update of i;
  return old;
end $$;

-- The source write is authorized by the existing products RLS. No caller supplies ledger metadata.
create function inventory_private.record_headquarters_stock() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.inventory_movements (
    user_id, product_id, product_name, stock_location, movement_type, previous_qty, resulting_qty
  ) values (
    new.user_id, new.id, new.name, 'headquarters',
    case when tg_op = 'INSERT' then 'initial' else 'manual' end,
    case when tg_op = 'INSERT' then 0 else old.headquarters_stock_qty end,
    new.headquarters_stock_qty
  );
  return null;
end $$;

create trigger inventory_history_prepare before insert or update on public.inventory
  for each row execute function inventory_private.prepare_stock();
create trigger inventory_history_record after insert or update or delete on public.inventory
  for each row execute function inventory_private.record_stock();
create trigger inventory_history_store_delete before delete on public.stores
  for each row execute function inventory_private.capture_parent_delete();
create trigger inventory_history_product_delete before delete on public.products
  for each row execute function inventory_private.capture_parent_delete();
create trigger inventory_history_headquarters_insert after insert on public.products
  for each row execute function inventory_private.record_headquarters_stock();
create trigger inventory_history_headquarters_update after update on public.products
  for each row when (old.headquarters_stock_qty is distinct from new.headquarters_stock_qty)
  execute function inventory_private.record_headquarters_stock();

create function inventory_private.check_settlement_tracking() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if current_user <> 'inventory_rpc_writer' and (
    (tg_op = 'INSERT' and (new.inventory_tracking is not null or new.inventory_application_id is not null))
    or (tg_op = 'UPDATE' and (new.inventory_tracking, new.inventory_application_id) is distinct from
      (old.inventory_tracking, old.inventory_application_id))
  ) then raise exception 'INVENTORY_TRACKING_READ_ONLY' using errcode = '42501'; end if;
  return new;
end $$;
create trigger inventory_history_settlement_tracking before insert or update on public.settlements_v2
  for each row execute function inventory_private.check_settlement_tracking();

create policy inventory_history_owned_marketplace_insert on public.settlements_v2
  as restrictive for insert to authenticated with check (
    exists (select 1 from public.stores s where s.id = marketplace_id and s.user_id = settlements_v2.user_id)
  );
create policy inventory_history_owned_marketplace_update on public.settlements_v2
  as restrictive for update to authenticated using (true) with check (
    exists (select 1 from public.stores s where s.id = marketplace_id and s.user_id = settlements_v2.user_id)
  );
create policy inventory_history_owned_line_insert on public.settlement_lines_v2
  as restrictive for insert to authenticated with check (
    exists (select 1 from public.settlements_v2 s where s.id = settlement_id
      and s.marketplace_id = settlement_lines_v2.marketplace_id and s.user_id = settlement_lines_v2.user_id)
    and (product_id is null or exists (
      select 1 from public.products p where p.id = product_id and p.user_id = settlement_lines_v2.user_id))
  );
create policy inventory_history_owned_line_update on public.settlement_lines_v2
  as restrictive for update to authenticated using (true) with check (
    exists (select 1 from public.settlements_v2 s where s.id = settlement_id
      and s.marketplace_id = settlement_lines_v2.marketplace_id and s.user_id = settlement_lines_v2.user_id)
    and (product_id is null or exists (
      select 1 from public.products p where p.id = product_id and p.user_id = settlement_lines_v2.user_id))
  );

revoke all on all functions in schema inventory_private from public, anon, authenticated;

create function inventory_private.quantity(p_value jsonb, p_min integer) returns integer
language plpgsql immutable set search_path = '' as $$
declare n numeric;
begin
  if jsonb_typeof(p_value) is distinct from 'number' then
    raise exception 'INVALID_INVENTORY_QUANTITY' using errcode = '22023';
  end if;
  n := p_value::numeric;
  if n <> trunc(n) or n not between p_min and 2147483647 then
    raise exception 'INVALID_INVENTORY_QUANTITY' using errcode = '22023';
  end if;
  return n::integer;
end $$;

create function inventory_private.change_stock(
  p_uid uuid, p_store text, p_product text, p_qty integer, p_kind text, p_operation uuid,
  p_expected_exists boolean default null, p_expected_version uuid default null,
  p_settlement uuid default null, p_month text default null, p_application uuid default null,
  p_original bigint default null, p_basis uuid default null
) returns jsonb language plpgsql set search_path = '' as $$
declare
  stock public.inventory;
  row_exists boolean;
  next_qty bigint;
  new_version uuid;
begin
  select * into stock from public.inventory i
    where (i.user_id, i.store_id, i.product_id) = (p_uid, p_store, p_product) for update;
  row_exists := found;
  if p_kind in ('manual', 'overwrite') and
      (p_expected_exists is distinct from row_exists or p_expected_version is distinct from stock.write_version) then
    raise exception 'INVENTORY_VERSION_CONFLICT' using errcode = '40001';
  end if;
  if p_kind = 'restore' and (not row_exists or p_basis is null or stock.basis_version is distinct from p_basis) then
    raise exception 'INVENTORY_RESTORE_BASIS_CHANGED' using errcode = 'P0001';
  end if;
  next_qty := case
    when p_kind in ('incoming', 'restore') then coalesce(stock.on_hand_qty, 0)::bigint + p_qty
    when p_kind = 'sale' then greatest(0, coalesce(stock.on_hand_qty, 0)::bigint - p_qty)
    else p_qty end;
  if next_qty not between 0 and 2147483647 then
    raise exception 'INVALID_INVENTORY_QUANTITY' using errcode = '22023';
  end if;

  insert into inventory_private.movement_context (
    transaction_id, user_id, store_id, product_id, kind, operation_id, settlement_id, period_month,
    sold_qty, application_id, restores_movement_id
  ) values (
    pg_catalog.txid_current(), p_uid, p_store, p_product, p_kind, p_operation, p_settlement, p_month,
    case when p_kind = 'sale' then p_qty end, p_application, p_original
  );
  if row_exists then
    update public.inventory i set on_hand_qty = next_qty, updated_at = clock_timestamp()
      where (i.user_id, i.store_id, i.product_id) = (p_uid, p_store, p_product)
      returning i.write_version into strict new_version;
  else
    insert into public.inventory (user_id, store_id, product_id, on_hand_qty, updated_at)
      values (p_uid, p_store, p_product, next_qty, clock_timestamp())
      returning write_version into strict new_version;
  end if;
  return jsonb_build_object(
    'storeId', p_store, 'productId', p_product, 'quantity', next_qty, 'writeVersion', new_version,
    'shortage', case when p_kind = 'sale' then greatest(0, p_qty::bigint - coalesce(stock.on_hand_qty, 0)) end
  );
end $$;

create function inventory_private.refresh_stats(p_uid uuid, p_store text, p_month text) returns void
language sql set search_path = '' as $$
  delete from public.settlement_product_stats
    where (user_id, marketplace_id, period_month) = (p_uid, p_store, p_month);
  insert into public.settlement_product_stats (
    user_id, marketplace_id, period_month, product_id, product_name, qty_sold_sum, gross_amount_sum, updated_at
  )
  select p_uid, p_store, p_month, l.product_id,
    coalesce(nullif(concat_ws(' / ', nullif(btrim(p.category), ''), nullif(btrim(p.name), '')), ''),
      min(coalesce(nullif(btrim(coalesce(l.product_name_matched, l.product_name_raw)), ''), '상품'))),
    sum(l.qty_sold), sum(l.gross_amount), clock_timestamp()
  from public.settlements_v2 s
  join public.settlement_lines_v2 l on l.settlement_id = s.id and l.user_id = s.user_id
    and l.marketplace_id = s.marketplace_id
  left join public.products p on p.id = l.product_id and p.user_id = s.user_id
  where s.user_id = p_uid and s.marketplace_id = p_store and s.period_month = p_month and s.settlement_type = 'detailed'
  group by l.product_id, p.category, p.name,
    case when l.product_id is null then coalesce(nullif(btrim(coalesce(l.product_name_matched, l.product_name_raw)), ''), '상품') end
$$;

create function inventory_private.apply_sales(p_uid uuid, s public.settlements_v2, p_operation uuid)
returns jsonb language plpgsql set search_path = '' as $$
declare
  line record;
  change jsonb;
  shortages jsonb := '[]'::jsonb;
  application uuid := pg_catalog.gen_random_uuid();
begin
  if s.inventory_application_id is not null or s.inventory_applied_at is not null
      or (s.inventory_tracking is distinct from true and s.apply_to_inventory) then
    raise exception 'INVENTORY_ALREADY_APPLIED' using errcode = 'P0001';
  end if;
  if s.settlement_type <> 'detailed' or not exists (
      select 1 from public.settlement_lines_v2 l where l.settlement_id = s.id and l.user_id = p_uid
  ) or exists (
      select 1 from public.settlement_lines_v2 l where l.settlement_id = s.id and l.user_id = p_uid
        and (l.marketplace_id <> s.marketplace_id or l.product_id is null or l.qty_sold <= 0)
  ) then
    raise exception 'INVALID_SETTLEMENT_LINES' using errcode = '22023';
  end if;
  for line in select l.product_id, sum(l.qty_sold)::integer as qty
    from public.settlement_lines_v2 l where l.settlement_id = s.id and l.user_id = p_uid
    group by l.product_id order by l.product_id
  loop
    change := inventory_private.change_stock(p_uid, s.marketplace_id, line.product_id, line.qty, 'sale',
      p_operation, p_settlement => s.id, p_month => s.period_month, p_application => application);
    if (change->>'shortage')::integer > 0 then
      shortages := shortages || jsonb_build_array(jsonb_build_object(
        'product_id', line.product_id, 'sold_qty', line.qty,
        'before_qty', line.qty - (change->>'shortage')::integer, 'shortage_qty', (change->>'shortage')::integer
      ));
    end if;
  end loop;
  update public.settlements_v2 set inventory_tracking = true, inventory_application_id = application,
    inventory_applied_at = clock_timestamp(), apply_to_inventory = true where id = s.id and user_id = p_uid;
  return shortages;
end $$;

create function inventory_private.create_settlement_group(
  p_uid uuid, p_group jsonb, p_operation uuid, p_manual boolean
) returns jsonb language plpgsql set search_path = '' as $$
declare
  store_key text := p_group->>'marketplaceId';
  month_key text := p_group->>'periodMonth';
  summary boolean := coalesce(p_group->>'settlementType' = 'summary', false);
  lines jsonb := p_group->'lines';
  chosen_rate numeric;
  gross numeric := 0;
  fee numeric;
  item jsonb;
  qty integer;
  price numeric;
  header public.settlements_v2;
  shortages jsonb := '[]'::jsonb;
  requested_apply boolean := p_manual or coalesce(p_group->'applyToInventory' = 'true'::jsonb, false);
begin
  if store_key is null or month_key is null or month_key !~ '^\d{4}-(0[1-9]|1[0-2])$' then
    raise exception 'INVALID_SETTLEMENT_SCOPE' using errcode = '22023';
  end if;
  select case when m.commission_rate > 0 then m.commission_rate else coalesce(s.commission_rate / 100, 0) end
    into chosen_rate
    from public.stores s left join public.marketplace_settings m on (m.user_id, m.marketplace_id) = (s.user_id, s.id)
    where s.id = store_key and s.user_id = p_uid;
  if not found then raise exception 'INVENTORY_OWNERSHIP' using errcode = '42501'; end if;
  if not p_manual then
    if jsonb_typeof(p_group->'commissionRate') is distinct from 'number' then
      raise exception 'INVALID_SETTLEMENT_AMOUNT' using errcode = '22023';
    end if;
    chosen_rate := (p_group->'commissionRate')::numeric;
  end if;
  if chosen_rate not between 0 and 1 then raise exception 'INVALID_SETTLEMENT_AMOUNT' using errcode = '22023'; end if;

  if summary then
    if p_manual or requested_apply or jsonb_typeof(p_group->'grossAmount') is distinct from 'number' then
      raise exception 'INVALID_SETTLEMENT_AMOUNT' using errcode = '22023';
    end if;
    gross := (p_group->'grossAmount')::numeric;
    if gross <= 0 or gross > 1000000000000 then raise exception 'INVALID_SETTLEMENT_AMOUNT' using errcode = '22023'; end if;
  else
    if jsonb_typeof(lines) is distinct from 'array' or jsonb_array_length(lines) = 0 or jsonb_array_length(lines) > 10000 then
      raise exception 'INVALID_SETTLEMENT_LINES' using errcode = '22023';
    end if;
    if exists (select 1 from jsonb_array_elements(lines) x group by x->>'productId' having count(*) > 1) then
      raise exception 'DUPLICATE_PRODUCT' using errcode = '22023';
    end if;
    for item in select value from jsonb_array_elements(lines) loop
      if not exists (select 1 from public.products p where p.id = item->>'productId' and p.user_id = p_uid) then
        raise exception 'INVENTORY_OWNERSHIP' using errcode = '42501';
      end if;
      qty := inventory_private.quantity(item->'quantity', 1);
      if jsonb_typeof(item->'unitPrice') is distinct from 'number' then
        raise exception 'INVALID_SETTLEMENT_AMOUNT' using errcode = '22023';
      end if;
      price := (item->'unitPrice')::numeric;
      if price < 0 or (p_manual and (price > 2147483647 or price <> trunc(price))) then
        raise exception 'INVALID_SETTLEMENT_AMOUNT' using errcode = '22023';
      end if;
      gross := gross + qty * price;
    end loop;
    if p_manual and gross > 1000000000000 then
      raise exception 'MANUAL_SETTLEMENT_GROSS_LIMIT' using errcode = '22023';
    end if;
  end if;

  if exists (select 1 from public.settlements_v2 s where
      (s.user_id, s.marketplace_id, s.period_month, s.settlement_type) =
      (p_uid, store_key, month_key, case when summary then 'summary' else 'detailed' end)) then
    raise exception '%', case when summary then 'DUPLICATE_SUMMARY_SETTLEMENT' else 'DUPLICATE_SETTLEMENT' end
      using errcode = '23505';
  end if;
  -- The uploaded detailed flow previously skipped inventory when any settlement for the month existed.
  if not p_manual and requested_apply and exists (
      select 1 from public.settlements_v2 s where
        (s.user_id, s.marketplace_id, s.period_month) = (p_uid, store_key, month_key)
  ) then requested_apply := false; end if;

  fee := round(gross * chosen_rate);
  insert into public.settlements_v2 (
    user_id, marketplace_id, period_month, currency, gross_amount, commission_rate, commission_amount, net_amount,
    rows_count, status, apply_to_inventory, source_filename, settlement_type, inventory_tracking
  ) values (
    p_uid, store_key, month_key, 'KRW', gross, chosen_rate, fee, gross-fee,
    case when summary then 0 else jsonb_array_length(lines) end, 'confirmed', false,
    case when summary or p_manual then null else nullif(p_group->>'sourceFilename', '') end,
    case when summary then 'summary' else 'detailed' end, true
  ) returning * into header;
  if not summary then
    insert into public.settlement_lines_v2 (
      user_id, settlement_id, marketplace_id, product_id, product_name_raw, product_name_matched, sku_raw,
      qty_sold, unit_price, gross_amount, match_status
    )
    select p_uid, header.id, store_key, p.id, p.name, p.name, case when p_manual then p.sku end,
      (x->>'quantity')::integer, (x->>'unitPrice')::numeric,
      (x->>'quantity')::integer * (x->>'unitPrice')::numeric, 'matched'
    from jsonb_array_elements(lines) x join public.products p on p.id = x->>'productId' and p.user_id = p_uid;
    if requested_apply then shortages := inventory_private.apply_sales(p_uid, header, p_operation); end if;
    perform inventory_private.refresh_stats(p_uid, store_key, month_key);
  end if;
  return jsonb_build_object('settlement_id', header.id, 'shortages', shortages);
end $$;

create function inventory_private.perform_operation(p_kind text, p_request_id uuid, p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  uid uuid := inventory_private.actor_id();
  receipt public.inventory_operations;
  fingerprint bytea;
  operation uuid;
  response jsonb := '[]'::jsonb;
  item jsonb;
  s public.settlements_v2;
  movement public.inventory_movements;
  restored boolean := false;
begin
  if uid is null then raise exception 'AUTHENTICATION_REQUIRED' using errcode = '42501'; end if;
  if (select enabled from inventory_private.cutover) is distinct from true then
    raise exception 'INVENTORY_UPGRADE_REQUIRED' using errcode = 'P0001';
  end if;
  if p_request_id is null or p_kind is null or p_payload is null then
    raise exception 'INVALID_INVENTORY_REQUEST' using errcode = '22023';
  end if;

  -- All inventory and settlement commands for an account serialize, including absent keys.
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text, 726193));
  fingerprint := pg_catalog.sha256(pg_catalog.convert_to(p_payload::text, 'UTF8'));
  select * into receipt from public.inventory_operations o where o.user_id = uid and o.request_id = p_request_id;
  if found then
    if receipt.kind <> p_kind or receipt.fingerprint <> fingerprint then
      raise exception 'INVENTORY_REQUEST_REUSED' using errcode = '22023';
    end if;
    return receipt.result;
  end if;
  insert into public.inventory_operations(user_id, request_id, kind, fingerprint)
    values (uid, p_request_id, p_kind, fingerprint) returning operation_id into operation;

  if p_kind in ('manual', 'incoming', 'overwrite') then
    if jsonb_typeof(p_payload) is distinct from 'array' or jsonb_array_length(p_payload) not between 1 and 10000
        or (p_kind = 'manual' and jsonb_array_length(p_payload) <> 1) then
      raise exception 'INVALID_INVENTORY_REQUEST' using errcode = '22023';
    end if;
    if exists (select 1 from jsonb_array_elements(p_payload) x
        group by x->>'storeId', x->>'productId' having count(*) > 1) then
      raise exception 'DUPLICATE_PRODUCT' using errcode = '22023';
    end if;
    for item in select value from jsonb_array_elements(p_payload) order by value->>'storeId', value->>'productId' loop
      response := response || jsonb_build_array(inventory_private.change_stock(
        uid, item->>'storeId', item->>'productId', inventory_private.quantity(item->'quantity', 0),
        p_kind, operation, (item->>'expectedExists')::boolean, (item->>'expectedVersion')::uuid
      ));
    end loop;
  elsif p_kind = 'manual_settlement' then
    response := inventory_private.create_settlement_group(uid, p_payload, operation, true);
  elsif p_kind = 'settlement_upload' then
    if jsonb_typeof(p_payload) is distinct from 'array' or jsonb_array_length(p_payload) not between 1 and 1000 then
      raise exception 'INVALID_SETTLEMENT_REQUEST' using errcode = '22023';
    end if;
    for item in select value from jsonb_array_elements(p_payload) order by value->>'marketplaceId', value->>'periodMonth' loop
      response := response || jsonb_build_array(inventory_private.create_settlement_group(uid, item, operation, false));
    end loop;
  elsif p_kind in ('apply_settlement', 'delete_settlement') then
    select * into s from public.settlements_v2 where id = (p_payload->>'settlementId')::uuid and user_id = uid for update;
    if not found then raise exception 'SETTLEMENT_NOT_FOUND' using errcode = 'P0001'; end if;
    if p_kind = 'apply_settlement' then
      if s.source_filename is not null then raise exception 'INVALID_SETTLEMENT_REQUEST' using errcode = '22023'; end if;
      if s.inventory_application_id is not null or s.inventory_applied_at is not null or s.apply_to_inventory then
        response := jsonb_build_object('already_applied', true, 'shortages', '[]'::jsonb);
      else
        response := jsonb_build_object('already_applied', false, 'shortages', inventory_private.apply_sales(uid, s, operation));
      end if;
    else
      if jsonb_typeof(p_payload->'restore') is distinct from 'boolean' then
        raise exception 'INVALID_SETTLEMENT_REQUEST' using errcode = '22023';
      end if;
      if p_payload->'restore' = 'true'::jsonb then
        if s.inventory_application_id is null or not exists (
            select 1 from public.inventory_movements m where m.user_id = uid and m.settlement_id = s.id
              and m.application_id = s.inventory_application_id and m.movement_type = 'sale'
        ) then raise exception 'INVENTORY_RESTORE_UNVERIFIED' using errcode = 'P0001'; end if;
        for movement in select * from public.inventory_movements m
          where m.user_id = uid and m.settlement_id = s.id and m.store_id = s.marketplace_id
            and m.application_id = s.inventory_application_id and m.movement_type = 'sale' and m.quantity_delta < 0
          order by m.product_id
        loop
          perform inventory_private.change_stock(uid, movement.store_id, movement.product_id, (-movement.quantity_delta)::integer,
            'restore', operation, p_settlement => s.id, p_month => s.period_month,
            p_application => s.inventory_application_id, p_original => movement.id, p_basis => movement.basis_version);
          restored := true;
        end loop;
      end if;
      delete from public.settlements_v2 where id = s.id and user_id = uid;
      if s.settlement_type = 'detailed' then perform inventory_private.refresh_stats(uid, s.marketplace_id, s.period_month); end if;
      response := jsonb_build_object('inventory_restored', restored);
    end if;
  else
    raise exception 'INVALID_INVENTORY_REQUEST' using errcode = '22023';
  end if;
  update public.inventory_operations o set result = response
    where o.user_id = uid and o.request_id = p_request_id;
  return response;
end $$;

alter function inventory_private.perform_operation(text,uuid,jsonb) owner to inventory_rpc_writer;
revoke create on schema inventory_private from inventory_rpc_writer;
revoke all on all functions in schema inventory_private from public, anon, authenticated;
grant execute on function inventory_private.actor_id(), inventory_private.quantity(jsonb,integer),
  inventory_private.change_stock(uuid,text,text,integer,text,uuid,boolean,uuid,uuid,text,uuid,bigint,uuid),
  inventory_private.refresh_stats(uuid,text,text), inventory_private.apply_sales(uuid,public.settlements_v2,uuid),
  inventory_private.create_settlement_group(uuid,jsonb,uuid,boolean) to inventory_rpc_writer;
grant usage on schema inventory_private to authenticated;
grant execute on function inventory_private.perform_operation(text,uuid,jsonb) to authenticated;

create function public.inventory_operation(p_kind text, p_request_id uuid, p_payload jsonb)
returns jsonb language sql security invoker set search_path = '' as $$
  select inventory_private.perform_operation(p_kind, p_request_id, p_payload)
$$;
revoke all on function public.inventory_operation(text,uuid,jsonb) from public, anon, authenticated;
grant execute on function public.inventory_operation(text,uuid,jsonb) to authenticated;

create function public.inventory_history_page(
  p_from timestamptz, p_until timestamptz, p_store text default null, p_product text default null,
  p_kind text default null, p_before_at timestamptz default null, p_before_id bigint default null,
  p_location text default null
) returns table (
  id bigint, created_at timestamptz, stock_location text, store_name text, product_name text, movement_type text,
  previous_qty integer, quantity_delta bigint, resulting_qty integer, period_month text, sold_qty integer
) language sql stable security invoker set search_path = '' as $$
  select m.id, m.created_at, m.stock_location, m.store_name, m.product_name, m.movement_type, m.previous_qty,
    m.quantity_delta, m.resulting_qty, m.period_month, m.sold_qty
  from public.inventory_movements m
  where m.user_id = (select auth.uid()) and m.created_at >= p_from and m.created_at < p_until
    and (p_location is null or m.stock_location = p_location)
    and (p_store is null or m.store_id = p_store)
    and (p_product is null or strpos(lower(m.product_name), lower(p_product)) > 0)
    and (p_kind is null or m.movement_type = p_kind)
    and (p_before_at is null or (m.created_at, m.id) < (p_before_at, p_before_id))
  order by m.created_at desc, m.id desc
  limit 31
$$;

create function public.inventory_history_stores()
returns table (store_id text, store_name text)
language sql stable security invoker set search_path = '' as $$
  select distinct on (m.store_id) m.store_id, m.store_name
  from public.inventory_movements m where m.user_id = (select auth.uid()) and m.stock_location = 'store'
  order by m.store_id, m.created_at desc, m.id desc
$$;

create function public.inventory_restore_status(p_settlement_id uuid) returns text
language sql stable security invoker set search_path = '' as $$
  select case
    when s.inventory_application_id is null then
      case when s.apply_to_inventory or s.inventory_applied_at is not null
        or (s.inventory_tracking is distinct from true and s.settlement_type = 'detailed')
        then 'unverified' else 'not_applied' end
    when not exists (select 1 from public.inventory_movements m where m.user_id = s.user_id
      and m.settlement_id = s.id and m.application_id = s.inventory_application_id and m.movement_type = 'sale') then 'unverified'
    when exists (
      select 1 from public.inventory_movements m
      left join public.inventory i on (i.user_id, i.store_id, i.product_id) = (m.user_id, m.store_id, m.product_id)
      where m.user_id = s.user_id and m.settlement_id = s.id and m.application_id = s.inventory_application_id
        and m.movement_type = 'sale' and m.quantity_delta < 0
        and (m.basis_version is null or i.basis_version is distinct from m.basis_version)
    ) then 'basis_changed'
    else 'eligible'
  end from public.settlements_v2 s where s.id = p_settlement_id and s.user_id = (select auth.uid())
$$;

revoke all on function public.inventory_history_page(timestamptz,timestamptz,text,text,text,timestamptz,bigint,text),
  public.inventory_history_stores(), public.inventory_restore_status(uuid) from public, anon, authenticated;
grant execute on function public.inventory_history_page(timestamptz,timestamptz,text,text,text,timestamptz,bigint,text),
  public.inventory_history_stores(), public.inventory_restore_status(uuid) to authenticated;

commit;
