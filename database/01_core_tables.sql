-- 01_core_tables.sql : profiles, categories, products, inventory

-- ---------- 1. Roles ----------
create type user_role as enum ('customer', 'cashier', 'manager', 'delivery');

-- ---------- 2. Reusable trigger: keep updated_at fresh ----------
create or replace function set_updated_at()
returns trigger as $$
begin
  new.updated_at = now();
  return new;
end;
$$ language plpgsql;

-- ---------- 3. Tables ----------
create table profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  full_name   text not null,
  phone       text,
  role        user_role not null default 'customer',
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table categories (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,
  is_active   boolean not null default true,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

create table products (
  id             uuid primary key default gen_random_uuid(),
  category_id    uuid references categories(id),
  name           text not null,
  sku            text unique,
  selling_price  numeric(12,2) not null check (selling_price >= 0),
  cost_price     numeric(12,2) not null default 0 check (cost_price >= 0),
  min_stock      integer not null default 0 check (min_stock >= 0),
  image_url      text,
  is_active      boolean not null default true,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

create index idx_products_category on products(category_id);

create table inventory (
  product_id  uuid primary key references products(id) on delete cascade,
  on_hand     integer not null default 0 check (on_hand >= 0),
  reserved    integer not null default 0 check (reserved >= 0),
  updated_at  timestamptz not null default now(),
  constraint reserved_not_above_on_hand check (reserved <= on_hand)
);

-- ---------- 4. Every new product gets an inventory row automatically ----------
create or replace function create_inventory_for_product()
returns trigger as $$
begin
  insert into inventory (product_id) values (new.id);
  return new;
end;
$$ language plpgsql;

create trigger trg_product_inventory
after insert on products
for each row execute function create_inventory_for_product();

-- ---------- 5. Attach updated_at trigger to each table ----------
create trigger trg_profiles_updated   before update on profiles
  for each row execute function set_updated_at();
create trigger trg_categories_updated before update on categories
  for each row execute function set_updated_at();
create trigger trg_products_updated   before update on products
  for each row execute function set_updated_at();
create trigger trg_inventory_updated  before update on inventory
  for each row execute function set_updated_at();

-- ---------- 6. Turn on Row Level Security (policies come in file 02) ----------
alter table profiles   enable row level security;
alter table categories enable row level security;
alter table products   enable row level security;
alter table inventory  enable row level security;