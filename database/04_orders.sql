-- 04_orders.sql : orders, items, history, reservations, place_order, release_order

-- ---------- 1. Types ----------
create type order_status as enum (
  'pending_payment', 'approved', 'preparing', 'ready_for_pickup',
  'out_for_delivery', 'delivered', 'completed',
  'rejected', 'cancelled', 'expired'
);
create type payment_status   as enum ('pending', 'approved', 'rejected', 'expired', 'cancelled');
create type fulfilment_type  as enum ('pickup', 'delivery');
create type payment_method   as enum ('cash', 'bank_transfer', 'mobile_money');
create type reservation_status as enum ('active', 'released', 'converted');

create sequence order_number_seq start 1;

-- ---------- 2. Orders ----------
create table orders (
  id               uuid primary key default gen_random_uuid(),
  order_number     text not null unique,
  customer_id      uuid not null references profiles(id),
  order_status     order_status not null default 'pending_payment',
  payment_status   payment_status not null default 'pending',
  fulfilment_type  fulfilment_type not null,
  payment_method   payment_method not null,
  subtotal         numeric(12,2) not null check (subtotal >= 0),
  discount         numeric(12,2) not null default 0 check (discount >= 0),
  grand_total      numeric(12,2) not null check (grand_total >= 0),
  notes            text,
  idempotency_key  text not null,
  expires_at       timestamptz not null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint discount_within_subtotal check (discount <= subtotal),
  constraint total_adds_up check (grand_total = subtotal - discount),
  constraint one_key_per_customer unique (customer_id, idempotency_key)
);

create index idx_orders_customer on orders(customer_id, created_at desc);
create index idx_orders_status   on orders(order_status, created_at desc);

create trigger trg_orders_updated before update on orders
  for each row execute function set_updated_at();

-- ---------- 3. Order items (name and price are copied at purchase time) ----------
create table order_items (
  id            uuid primary key default gen_random_uuid(),
  order_id      uuid not null references orders(id) on delete cascade,
  product_id    uuid not null references products(id),
  product_name  text not null,
  unit_price    numeric(12,2) not null check (unit_price >= 0),
  quantity      integer not null check (quantity > 0),
  line_total    numeric(12,2) not null check (line_total >= 0),
  constraint line_total_matches check (line_total = unit_price * quantity),
  constraint one_line_per_product unique (order_id, product_id)
);

create index idx_order_items_order on order_items(order_id);

-- ---------- 4. Status history ----------
create table order_status_history (
  id          uuid primary key default gen_random_uuid(),
  order_id    uuid not null references orders(id) on delete cascade,
  from_status order_status,
  to_status   order_status not null,
  changed_by  uuid references profiles(id),
  note        text,
  created_at  timestamptz not null default now()
);

create index idx_status_history_order on order_status_history(order_id, created_at);

-- ---------- 5. Stock reservations ----------
create table stock_reservations (
  id           uuid primary key default gen_random_uuid(),
  order_id     uuid not null references orders(id) on delete cascade,
  product_id   uuid not null references products(id),
  quantity     integer not null check (quantity > 0),
  status       reservation_status not null default 'active',
  expires_at   timestamptz not null,
  created_at   timestamptz not null default now(),
  released_at  timestamptz,
  constraint one_reservation_per_product unique (order_id, product_id)
);

-- the expiry job (Step 8) scans only active reservations
create index idx_reservations_active_expiry on stock_reservations(expires_at)
  where status = 'active';

-- now that orders exist, link the stock history to it (column created in Step 6)
alter table stock_movements
  add constraint stock_movements_order_fk foreign key (order_id) references orders(id);

-- ---------- 6. place_order() ----------
create or replace function public.place_order(
  p_customer_id     uuid,
  p_items           jsonb,
  p_fulfilment      fulfilment_type,
  p_payment_method  payment_method,
  p_idempotency_key text,
  p_notes           text
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_existing   orders%rowtype;
  v_ids        uuid[];
  v_qtys       integer[];
  v_shortages  jsonb;
  v_subtotal   numeric(12,2);
  v_minutes    integer;
  v_expires    timestamptz;
  v_order_id   uuid;
  v_number     text;
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Order needs at least one item' using errcode = '22023';
  end if;

  -- 1. Already placed with this key? Return that order (safe retry).
  select * into v_existing from orders
   where customer_id = p_customer_id and idempotency_key = p_idempotency_key;
  if found then
    return jsonb_build_object('ok', true, 'duplicate', true,
      'orderId', v_existing.id, 'orderNumber', v_existing.order_number);
  end if;

  -- 2. Merge repeated products into one line each, sorted by product id
  select array_agg(product_id order by product_id), array_agg(qty order by product_id)
    into v_ids, v_qtys
    from (
      select (x->>'productId')::uuid as product_id, sum((x->>'quantity')::integer) as qty
        from jsonb_array_elements(p_items) x
       group by 1
    ) t;

  -- 3. Lock the stock rows. Always in the same order, so two orders cannot deadlock.
  perform 1 from inventory where product_id = any(v_ids) order by product_id for update;

  -- 4. Collect every problem (unknown, inactive, or not enough stock)
  select coalesce(jsonb_agg(jsonb_build_object(
           'productId', l.product_id,
           'name',      p.name,
           'requested', l.qty,
           'available', greatest(coalesce(i.on_hand - i.reserved, 0), 0),
           'reason',    case when p.id is null or not p.is_active
                             then 'UNAVAILABLE' else 'INSUFFICIENT_STOCK' end
         )), '[]'::jsonb)
    into v_shortages
    from unnest(v_ids, v_qtys) as l(product_id, qty)
    left join products  p on p.id = l.product_id
    left join inventory i on i.product_id = l.product_id
   where p.id is null or not p.is_active or (i.on_hand - i.reserved) < l.qty;

  if jsonb_array_length(v_shortages) > 0 then
    return jsonb_build_object('ok', false, 'code', 'INSUFFICIENT_STOCK', 'shortages', v_shortages);
  end if;

  -- 5. Prices come from the database, never from the request
  select sum(p.selling_price * l.qty) into v_subtotal
    from unnest(v_ids, v_qtys) as l(product_id, qty)
    join products p on p.id = l.product_id;

  select coalesce((select value::integer from settings where key = 'reservation_minutes'), 15)
    into v_minutes;
  v_expires := now() + make_interval(mins => v_minutes);
  v_number  := 'ORD-' || lpad(nextval('order_number_seq')::text, 6, '0');

  insert into orders
    (order_number, customer_id, fulfilment_type, payment_method,
     subtotal, discount, grand_total, notes, idempotency_key, expires_at)
  values
    (v_number, p_customer_id, p_fulfilment, p_payment_method,
     v_subtotal, 0, v_subtotal, p_notes, p_idempotency_key, v_expires)
  on conflict (customer_id, idempotency_key) do nothing
  returning id into v_order_id;

  -- Two identical requests at the same instant: the loser lands here
  if v_order_id is null then
    select * into v_existing from orders
     where customer_id = p_customer_id and idempotency_key = p_idempotency_key;
    return jsonb_build_object('ok', true, 'duplicate', true,
      'orderId', v_existing.id, 'orderNumber', v_existing.order_number);
  end if;

  -- 6. Items, history, reservations, and the reserved counter
  insert into order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
  select v_order_id, p.id, p.name, p.selling_price, l.qty, p.selling_price * l.qty
    from unnest(v_ids, v_qtys) as l(product_id, qty)
    join products p on p.id = l.product_id;

  insert into order_status_history (order_id, from_status, to_status, changed_by, note)
  values (v_order_id, null, 'pending_payment', p_customer_id, 'Order placed');

  insert into stock_reservations (order_id, product_id, quantity, expires_at)
  select v_order_id, l.product_id, l.qty, v_expires
    from unnest(v_ids, v_qtys) as l(product_id, qty);

  update inventory i
     set reserved = i.reserved + l.qty
    from unnest(v_ids, v_qtys) as l(product_id, qty)
   where i.product_id = l.product_id;

  return jsonb_build_object('ok', true, 'duplicate', false,
    'orderId', v_order_id, 'orderNumber', v_number);
end;
$$;

-- ---------- 7. release_order(): cancel / reject / expire all use this ----------
create or replace function public.release_order(
  p_order_id       uuid,
  p_to_status      order_status,
  p_to_payment     payment_status,
  p_user_id        uuid,
  p_note           text,
  p_only_customer  uuid default null   -- set when a customer cancels: must be their own order
)
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_order orders%rowtype;
begin
  if p_to_status not in ('cancelled', 'rejected', 'expired') then
    raise exception 'Invalid target status' using errcode = '22023';
  end if;

  -- Lock the order first, so two releases (or a release and an approval) cannot overlap
  select * into v_order from orders where id = p_order_id for update;
  if not found or (p_only_customer is not null and v_order.customer_id <> p_only_customer) then
    return jsonb_build_object('ok', false, 'code', 'NOT_FOUND');
  end if;

  if v_order.order_status <> 'pending_payment' or v_order.payment_status <> 'pending' then
    return jsonb_build_object('ok', false, 'code', 'NOT_PENDING', 'status', v_order.order_status);
  end if;

  perform 1 from inventory
   where product_id in (select product_id from stock_reservations
                         where order_id = p_order_id and status = 'active')
   order by product_id for update;

  update inventory i
     set reserved = i.reserved - r.quantity
    from stock_reservations r
   where r.order_id = p_order_id and r.status = 'active' and i.product_id = r.product_id;

  update stock_reservations
     set status = 'released', released_at = now()
   where order_id = p_order_id and status = 'active';

  update orders
     set order_status = p_to_status, payment_status = p_to_payment
   where id = p_order_id;

  insert into order_status_history (order_id, from_status, to_status, changed_by, note)
  values (p_order_id, 'pending_payment', p_to_status, p_user_id, p_note);

  return jsonb_build_object('ok', true, 'orderId', p_order_id, 'status', p_to_status);
end;
$$;

-- Only the backend may call these
revoke all on function public.place_order(uuid, jsonb, fulfilment_type, payment_method, text, text)
  from public, anon, authenticated;
grant execute on function public.place_order(uuid, jsonb, fulfilment_type, payment_method, text, text)
  to service_role;

revoke all on function public.release_order(uuid, order_status, payment_status, uuid, text, uuid)
  from public, anon, authenticated;
grant execute on function public.release_order(uuid, order_status, payment_status, uuid, text, uuid)
  to service_role;

-- ---------- 8. Security ----------
alter table orders               enable row level security;
alter table order_items          enable row level security;
alter table order_status_history enable row level security;
alter table stock_reservations   enable row level security;

revoke all on orders, order_items, order_status_history, stock_reservations
  from anon, authenticated;
grant select on orders, order_items, order_status_history, stock_reservations to authenticated;

-- customers read their own; cashier and manager read all. Nobody writes except the backend.
create policy orders_select_own on orders
  for select to authenticated using (customer_id = auth.uid());
create policy orders_select_staff on orders
  for select to authenticated using (public.current_user_role() in ('manager', 'cashier'));

create policy items_select on order_items
  for select to authenticated
  using (exists (select 1 from orders o where o.id = order_id
                 and (o.customer_id = auth.uid()
                      or public.current_user_role() in ('manager', 'cashier'))));

create policy history_select on order_status_history
  for select to authenticated
  using (exists (select 1 from orders o where o.id = order_id
                 and (o.customer_id = auth.uid()
                      or public.current_user_role() in ('manager', 'cashier'))));

create policy reservations_select_staff on stock_reservations
  for select to authenticated
  using (public.current_user_role() in ('manager', 'cashier'));