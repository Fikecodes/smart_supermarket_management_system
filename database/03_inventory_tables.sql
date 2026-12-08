-- 03_inventory_tables.sql : batches, stock movements, settings, receive_stock()

-- ---------- 1. Movement types ----------
create type stock_movement_type as enum ('receive', 'sale', 'adjustment', 'write_off');

-- ---------- 2. Inventory batches ----------
create table inventory_batches (
  id                  uuid primary key default gen_random_uuid(),
  product_id          uuid not null references products(id),
  quantity_received   integer not null check (quantity_received > 0),
  quantity_remaining  integer not null check (quantity_remaining >= 0),
  cost_price          numeric(12,2) not null default 0 check (cost_price >= 0),
  expiry_date         date,                       -- null = does not expire
  received_by         uuid references profiles(id),
  received_at         timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint remaining_not_above_received
    check (quantity_remaining <= quantity_received)
);

create index idx_batches_product on inventory_batches(product_id);
-- only batches that still have stock matter for expiry checks
create index idx_batches_expiry  on inventory_batches(expiry_date)
  where quantity_remaining > 0;

create trigger trg_batches_updated before update on inventory_batches
  for each row execute function set_updated_at();

-- ---------- 3. Stock movements (append-only history) ----------
create table stock_movements (
  id             uuid primary key default gen_random_uuid(),
  product_id     uuid not null references products(id),
  batch_id       uuid references inventory_batches(id),
  type           stock_movement_type not null,
  quantity       integer not null check (quantity <> 0),   -- + in, - out
  on_hand_after  integer not null check (on_hand_after >= 0),
  order_id       uuid,        -- the foreign key to orders is added in Step 7
  reason         text,
  created_by     uuid references profiles(id),
  created_at     timestamptz not null default now(),
  -- the sign must match the type
  constraint movement_sign_matches_type check (
    (type = 'receive' and quantity > 0)
    or (type in ('sale', 'write_off') and quantity < 0)
    or type = 'adjustment'
  )
);

create index idx_movements_product on stock_movements(product_id, created_at desc);

create or replace function prevent_stock_movement_change()
returns trigger as $$
begin
  raise exception 'stock_movements is append-only';
end;
$$ language plpgsql;

create trigger trg_stock_movements_immutable
before update or delete on stock_movements
for each row execute function prevent_stock_movement_change();

-- ---------- 4. Settings ----------
create table settings (
  key          text primary key,
  value        text not null,
  description  text,
  updated_at   timestamptz not null default now()
);

create trigger trg_settings_updated before update on settings
  for each row execute function set_updated_at();

insert into settings (key, value, description) values
  ('reservation_minutes',  '15', 'Minutes an unpaid order holds its stock'),
  ('delivery_rate_per_km', '10', 'Delivery price per kilometre'),
  ('delivery_min_fee',     '30', 'Minimum delivery fee'),
  ('delivery_max_km',      '20', 'Maximum delivery distance in kilometres'),
  ('expiry_alert_days',    '7',  'Alert when a batch expires within this many days');

-- ---------- 5. Inventory overview (a view: a saved query) ----------
-- Lets the API filter on "available" and "is_low", which a plain
-- table query cannot do (it cannot compare two columns).
create view inventory_overview
with (security_invoker = true) as
select
  p.id          as product_id,
  p.name,
  p.sku,
  p.category_id,
  c.name        as category,
  p.min_stock,
  p.is_active,
  i.on_hand,
  i.reserved,
  (i.on_hand - i.reserved)               as available,
  (i.on_hand - i.reserved) <= p.min_stock as is_low
from products p
join inventory i on i.product_id = p.id
left join categories c on c.id = p.category_id;

-- ---------- 6. receive_stock(): three changes, one transaction ----------
create or replace function public.receive_stock(
  p_product_id   uuid,
  p_quantity     integer,
  p_cost_price   numeric,
  p_expiry_date  date,
  p_user_id      uuid
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_batch_id  uuid;
  v_on_hand   integer;
  v_reserved  integer;
begin
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Quantity must be greater than zero' using errcode = '22023';
  end if;

  -- Lock this product's stock row. Anyone else changing it waits here.
  perform 1 from inventory where product_id = p_product_id for update;
  if not found then
    raise exception 'Product not found' using errcode = 'P0002';
  end if;

  insert into inventory_batches
    (product_id, quantity_received, quantity_remaining, cost_price, expiry_date, received_by)
  values
    (p_product_id, p_quantity, p_quantity, p_cost_price, p_expiry_date, p_user_id)
  returning id into v_batch_id;

  update inventory
     set on_hand = on_hand + p_quantity
   where product_id = p_product_id
  returning on_hand, reserved into v_on_hand, v_reserved;

  insert into stock_movements
    (product_id, batch_id, type, quantity, on_hand_after, reason, created_by)
  values
    (p_product_id, v_batch_id, 'receive', p_quantity, v_on_hand, 'Stock received', p_user_id);

  return jsonb_build_object(
    'batchId',  v_batch_id,
    'onHand',   v_on_hand,
    'reserved', v_reserved
  );
end;
$$;

-- Only the backend (service key) may call it. Browsers never can.
revoke all on function public.receive_stock(uuid, integer, numeric, date, uuid)
  from public, anon, authenticated;
grant execute on function public.receive_stock(uuid, integer, numeric, date, uuid)
  to service_role;

-- ---------- 7. Security ----------
alter table inventory_batches enable row level security;
alter table stock_movements   enable row level security;
alter table settings          enable row level security;

revoke all on inventory_batches, stock_movements, settings, inventory_overview
  from anon, authenticated;

grant select on inventory_batches, stock_movements, settings to authenticated;

-- No insert/update/delete policies anywhere: only the backend changes these.
create policy batches_select_manager on inventory_batches
  for select to authenticated
  using (public.current_user_role() = 'manager');

create policy movements_select_manager on stock_movements
  for select to authenticated
  using (public.current_user_role() = 'manager');

create policy settings_select_manager on settings
  for select to authenticated
  using (public.current_user_role() = 'manager');