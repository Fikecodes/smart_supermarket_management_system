-- 02_auth_and_rls.sql : auto-profile on signup + security policies

-- ---------- 1. Helper: current user's role ----------
-- security definer: runs with the owner's rights, so policies can read
-- profiles without triggering RLS on profiles again (no infinite loop)
create or replace function public.current_user_role()
returns user_role
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles
  where id = auth.uid() and is_active = true
$$;

-- ---------- 2. Auto-create a profile when someone registers ----------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  insert into public.profiles (id, full_name, phone, role)
  values (
    new.id,
    coalesce(new.raw_user_meta_data->>'full_name', split_part(new.email, '@', 1)),
    new.raw_user_meta_data->>'phone',
    'customer'   -- always customer; never trust a role sent from the browser
  );
  return new;
end;
$$;

create trigger on_auth_user_created
after insert on auth.users
for each row execute function public.handle_new_user();

-- ---------- 3. Table privileges ----------
-- Start from zero, then grant only what is needed.
revoke all on profiles, categories, products, inventory from anon, authenticated;

grant select on categories, products to anon, authenticated;
grant select on inventory, profiles  to authenticated;

-- users may edit only their own name and phone, never their role
grant update (full_name, phone) on profiles to authenticated;

-- ---------- 4. Policies ----------
-- profiles
create policy profiles_select_own on profiles
  for select to authenticated
  using (id = auth.uid());

create policy profiles_select_staff on profiles
  for select to authenticated
  using (public.current_user_role() in ('manager', 'cashier'));

create policy profiles_update_own on profiles
  for update to authenticated
  using (id = auth.uid())
  with check (id = auth.uid());

-- categories: anyone reads active rows; the manager reads all
create policy categories_select on categories
  for select to anon, authenticated
  using (is_active or public.current_user_role() = 'manager');

-- products: same rule
create policy products_select on products
  for select to anon, authenticated
  using (is_active or public.current_user_role() = 'manager');

-- inventory: raw stock numbers are for staff only.
-- Customers will see "available" through the backend API.
-- There are no insert/update/delete policies, so only the backend
-- (service key) can change stock.
create policy inventory_select_staff on inventory
  for select to authenticated
  using (public.current_user_role() in ('manager', 'cashier'));