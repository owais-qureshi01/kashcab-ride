-- KashCab Ride: starter Supabase/PostgreSQL schema. REVIEW BEFORE USE. Not production-ready.
create type user_role as enum ('passenger','driver','admin');
create type driver_status as enum ('pending','approved','rejected','suspended');
create type booking_status as enum ('requested','driver_assigned','arriving','in_trip','completed','cancelled');
create type payment_status as enum ('created','paid','failed','refunded');

create table profiles (
  id uuid primary key references auth.users on delete cascade,
  role user_role not null default 'passenger',
  full_name text, phone text, created_at timestamptz not null default now()
);
create table driver_profiles (
  id uuid primary key references profiles on delete cascade,
  status driver_status not null default 'pending', reviewed_by uuid references profiles, reviewed_at timestamptz
);
create table fare_rules (
  category text primary key, base_fare numeric not null check (base_fare >= 0), per_km numeric not null check (per_km >= 0),
  per_min numeric not null default 0 check (per_min >= 0), booking_fee numeric not null default 0 check (booking_fee >= 0),
  discount_pct numeric not null default 0 check (discount_pct between 0 and 50), active boolean not null default true
);
create table bookings (
  id uuid primary key default gen_random_uuid(),
  passenger_id uuid not null references profiles, driver_id uuid references profiles,
  category text not null references fare_rules, pickup_name text not null, dest_name text not null,
  distance_km numeric not null check (distance_km > 0 and distance_km <= 600),
  fare_estimate numeric not null check (fare_estimate >= 0),
  status booking_status not null default 'requested',
  created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index on bookings (passenger_id, status); create index on bookings (driver_id, status);
create table payments (
  id uuid primary key default gen_random_uuid(), booking_id uuid not null references bookings,
  razorpay_order_id text not null unique, razorpay_payment_id text unique,
  amount_paise bigint not null check (amount_paise > 0), status payment_status not null default 'created', verified_at timestamptz
);
create table admin_audit_logs (
  id bigserial primary key, admin_id uuid not null references profiles, action text not null, target text, at timestamptz not null default now()
);

-- helpers
create function is_admin() returns boolean language sql security definer set search_path = public stable as
$$ select exists (select 1 from profiles where id = auth.uid() and role = 'admin') $$;

-- nobody can promote themselves; only the service role may change roles
create function block_role_change() returns trigger language plpgsql as $$
begin
  if new.role <> old.role and coalesce(auth.role(),'') <> 'service_role' then raise exception 'role change not allowed'; end if;
  return new;
end $$;
create trigger profiles_no_role_change before update on profiles for each row execute function block_role_change();

-- only valid status moves are allowed
create function enforce_booking_transition() returns trigger language plpgsql as $$
begin
  if new.status = old.status then return new; end if;
  if (old.status::text, new.status::text) not in (
    ('requested','driver_assigned'),('requested','cancelled'),('driver_assigned','arriving'),('driver_assigned','cancelled'),
    ('arriving','in_trip'),('arriving','cancelled'),('in_trip','completed')
  ) then raise exception 'invalid booking transition % -> %', old.status, new.status; end if;
  new.updated_at = now(); return new;
end $$;
create trigger bookings_transition before update on bookings for each row execute function enforce_booking_transition();

-- fare is computed on the server from fare_rules; the client never sends a price.
-- NOTE: p_distance_km is client-supplied here. In production compute it server-side (maps API in an Edge Function).
create function create_booking(p_category text, p_pickup text, p_dest text, p_distance_km numeric, p_minutes numeric)
returns bookings language plpgsql security definer set search_path = public as $$
declare r fare_rules; b bookings; fare numeric;
begin
  if auth.uid() is null then raise exception 'not authenticated'; end if;
  if p_distance_km is null or p_distance_km <= 0 or p_distance_km > 600 then raise exception 'invalid distance'; end if;
  if coalesce(trim(p_pickup),'') = '' or coalesce(trim(p_dest),'') = '' or p_pickup = p_dest then raise exception 'invalid locations'; end if;
  select * into r from fare_rules where category = p_category and active;
  if not found then raise exception 'unknown category'; end if;
  if exists (select 1 from bookings where passenger_id = auth.uid() and status in ('requested','driver_assigned','arriving','in_trip'))
    then raise exception 'active booking exists'; end if;
  -- student/senior discounts must be added only after a verified record exists (not implemented here)
  fare := r.base_fare + r.per_km * p_distance_km + r.per_min * coalesce(p_minutes,0) + r.booking_fee;
  insert into bookings (passenger_id, category, pickup_name, dest_name, distance_km, fare_estimate)
  values (auth.uid(), p_category, p_pickup, p_dest, p_distance_km, round(fare,2)) returning * into b;
  return b;
end $$;

-- only approved drivers can accept; the update is atomic so two drivers cannot take one ride
create function accept_booking(p_booking uuid) returns bookings language plpgsql security definer set search_path = public as $$
declare b bookings;
begin
  if not exists (select 1 from driver_profiles where id = auth.uid() and status = 'approved') then raise exception 'driver not approved'; end if;
  update bookings set driver_id = auth.uid(), status = 'driver_assigned' where id = p_booking and status = 'requested' returning * into b;
  if not found then raise exception 'booking no longer available'; end if;
  return b;
end $$;

-- Row Level Security
alter table profiles enable row level security; alter table driver_profiles enable row level security;
alter table fare_rules enable row level security; alter table bookings enable row level security;
alter table payments enable row level security; alter table admin_audit_logs enable row level security;

create policy profiles_self on profiles for select using (id = auth.uid() or is_admin());
create policy profiles_update_self on profiles for update using (id = auth.uid()) with check (id = auth.uid());
create policy fare_read on fare_rules for select using (true);
create policy fare_admin_write on fare_rules for all using (is_admin()) with check (is_admin());
create policy driver_self on driver_profiles for select using (id = auth.uid() or is_admin());
create policy driver_admin_update on driver_profiles for update using (is_admin()) with check (is_admin());
create policy bookings_read on bookings for select using (passenger_id = auth.uid() or driver_id = auth.uid() or is_admin());
create policy bookings_update on bookings for update using (passenger_id = auth.uid() or driver_id = auth.uid() or is_admin());
-- no insert policy on bookings: creation goes through create_booking() only
create policy payments_read on payments for select using (exists (select 1 from bookings b where b.id = booking_id and b.passenger_id = auth.uid()) or is_admin());
-- no client write policies on payments: only the server (service role) records payments after verifying Razorpay
create policy audit_admin on admin_audit_logs for select using (is_admin());
