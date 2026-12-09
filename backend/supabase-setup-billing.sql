-- ============================================================================
--  Setup de planes, créditos y cobro para Event Render AI / PHORMARENDER
--  Ejecuta este script en Supabase: Dashboard > SQL Editor > New query > Run
--  (Requiere haber corrido antes supabase-setup.sql, supabase-setup-video.sql
--   y supabase-setup-video-upscale.sql)
--
--  MODELO DE COBRO: créditos.
--    · El saldo vive en public.profiles y SOLO se mueve con las funciones de
--      este script (security definer). El usuario puede LEER su saldo, nunca
--      escribirlo: sin esto, cualquiera con su propio access_token podría
--      regalarse créditos desde el navegador.
--    · El precio en créditos de cada acción vive en public.credit_prices, no
--      en el código: cambiar cuánto cuesta un video es un UPDATE, no un deploy.
--    · Cada movimiento queda en public.credit_ledger (append-only). Nunca se
--      decrementa un contador "a ciegas": sin bitácora no hay forma de
--      resolver una aclaración, reembolsar un fallo ni medir el costo real.
--    · Un "job" (public.render_jobs) agrupa el primer render y sus retries.
--      Los retries incluidos NO cuestan créditos extra: el precio del render
--      ya los contempla (es como el usuario percibe "un render": el resultado
--      que acepta, no cada intento del modelo).
-- ============================================================================


-- ============================================================================
--  1) Catálogo de precios en créditos
-- ============================================================================
-- Unidad: 1 render 2K = 10 créditos. La escala x10 permite cobrar fracciones
-- (un retry extra, un upscale) sin decimales y subir/bajar precios sin tocar
-- los montos de los planes.
create table if not exists public.credit_prices (
  action               text primary key,          -- clave que manda el backend
  label                text not null,
  credits              integer not null check (credits >= 0),
  included_attempts    integer not null default 1 check (included_attempts >= 1),
                       -- generaciones que ya paga el precio (1 = sin retries)
  extra_attempt_credits integer not null default 0 check (extra_attempt_credits >= 0),
                       -- costo de cada generación por encima de las incluidas
  retry_window_hours   integer not null default 24 check (retry_window_hours > 0),
                       -- después de esta ventana, un retry abre un job nuevo
  active               boolean not null default true,
  updated_at           timestamptz not null default now()
);

-- Semilla. Costos de referencia (MXN, nov 2026): generación 2K ≈ $2.20,
-- 4K ≈ $4.40. included_attempts = 4 ⇒ techo de costo por render 2K ≈ $8.80,
-- que es justo el rango real ($7-9) medido con 3 retries.
insert into public.credit_prices
  (action, label, credits, included_attempts, extra_attempt_credits, retry_window_hours)
values
  ('image_standard_2k', 'Render 2K',                    10,  4,  3, 24),
  ('image_standard_4k', 'Render 4K',                    20,  4,  6, 24),
  ('image_pro_2k',      'Render 2K (Pro)',              30,  4,  8, 24),
  ('image_pro_4k',      'Render 4K (Pro)',              60,  4, 15, 24),
  -- Video: sin retries incluidos. Un retry de video regenera los 8s completos;
  -- si falla por nuestro lado se reembolsa solo (no cuenta como retry).
  ('video_1080p',       'Video de transición 1080p',   100,  1, 60, 24),
  ('video_upscale_4k',  'Upscale de video a 4K',         40,  1, 40, 24)
on conflict (action) do update set
  label                 = excluded.label,
  credits               = excluded.credits,
  included_attempts     = excluded.included_attempts,
  extra_attempt_credits = excluded.extra_attempt_credits,
  retry_window_hours    = excluded.retry_window_hours,
  updated_at            = now();


-- ============================================================================
--  2) Catálogo de planes / paquetes
-- ============================================================================
-- kind distingue los dos cobros posibles sobre el mismo saldo:
--   'subscription' -> créditos que se reponen cada ciclo y EXPIRAN al cerrarlo
--   'pack'         -> compra suelta; los créditos NO expiran (bolsa topup)
--   'trial'        -> cortesía de alta, no se renueva
create table if not exists public.plans (
  id                    text primary key,
  name                  text not null,
  summary               text,
  kind                  text not null default 'subscription'
                          check (kind in ('trial', 'subscription', 'pack')),
  credits               integer not null check (credits >= 0),
  period_days           integer not null default 30 check (period_days > 0),
  price_mxn_cents       integer not null default 0,
  price_usd_cents       integer not null default 0,
  annual_mxn_cents      integer,                  -- null = no se vende anual
  max_seats             integer not null default 1,
  featured              boolean not null default false,
  sort_order            integer not null default 0,
  active                boolean not null default true,
  -- Ids del procesador de pago (Stripe / Mercado Pago). Permiten cobrar sin
  -- hardcodear precios en el front.
  stripe_price_id       text,
  stripe_annual_price_id text,
  features              jsonb not null default '[]'::jsonb,
  created_at            timestamptz not null default now()
);

insert into public.plans
  (id, name, summary, kind, credits, period_days, price_mxn_cents, price_usd_cents, max_seats, featured, sort_order, features)
values
  ('free', 'Prueba', 'Créditos de cortesía al crear la cuenta.', 'trial',
   30, 30, 0, 0, 1, false, 0,
   '["3 renders en 2K de prueba", "Vigencia de 30 días"]'::jsonb),

  ('paquete_1', 'Paquete 1', 'Para probar la plataforma en un proyecto real.', 'subscription',
   150, 30, 30000, 1500, 1, false, 1,
   '["15 renders en 2K o 7 en 4K", "3 retries incluidos por render", "1 usuario"]'::jsonb),

  ('paquete_2', 'Paquete 2', 'El plan de la mayoría: renders y video en el mismo saldo.', 'subscription',
   500, 30, 80000, 4000, 1, true, 2,
   '["50 renders en 2K o 5 videos (o mezcla)", "3 retries incluidos por render", "Upscale de video a 4K"]'::jsonb),

  ('paquete_3', 'Paquete 3', 'Para equipos que producen todo el mes.', 'subscription',
   1500, 30, 200000, 10000, 1, false, 3,
   '["150 renders en 2K o 15 videos (o mezcla)", "3 retries incluidos por render", "Soporte prioritario"]'::jsonb)
on conflict (id) do update set
  name            = excluded.name,
  summary         = excluded.summary,
  kind            = excluded.kind,
  credits         = excluded.credits,
  period_days     = excluded.period_days,
  price_mxn_cents = excluded.price_mxn_cents,
  price_usd_cents = excluded.price_usd_cents,
  max_seats       = excluded.max_seats,
  featured        = excluded.featured,
  sort_order      = excluded.sort_order,
  features        = excluded.features;


-- ============================================================================
--  3) Perfil del usuario: plan, saldo y datos de cuenta
-- ============================================================================
-- Dos bolsas de crédito a propósito:
--   cycle_credits_remaining -> los del ciclo; se reponen y expiran
--   topup_credits           -> comprados aparte o de cortesía; no expiran
-- Separarlas permite cambiar la política de expiración (o dar rollover) sin
-- otra migración, y es la única forma de que un reembolso devuelva el crédito
-- a la bolsa correcta.
create table if not exists public.profiles (
  id                      uuid primary key references auth.users (id) on delete cascade,
  email                   text,
  full_name               text,
  company                 text,
  phone                   text,
  avatar_url              text,     -- foto de Google, si entró con OAuth
  role                    text not null default 'user'
                            check (role in ('user', 'admin', 'support')),

  -- Plan y estado de cobro ---------------------------------------------------
  plan_id                 text not null default 'free' references public.plans (id),
  plan_status             text not null default 'trialing'
                            check (plan_status in ('trialing', 'active', 'past_due', 'canceled', 'paused')),
  auto_renew              boolean not null default true,
  cycle_credits_total     integer not null default 0 check (cycle_credits_total >= 0),
  cycle_credits_remaining integer not null default 0 check (cycle_credits_remaining >= 0),
  cycle_started_at        timestamptz,
  cycle_ends_at           timestamptz,
  topup_credits           integer not null default 0 check (topup_credits >= 0),
  -- Saldo utilizable. Columna generada: imposible que se desincronice.
  credits_available       integer generated always as (cycle_credits_remaining + topup_credits) stored,
  lifetime_credits_spent  integer not null default 0,

  -- Procesador de pago -------------------------------------------------------
  payment_provider        text check (payment_provider in ('stripe', 'mercadopago', 'manual')),
  stripe_customer_id      text unique,
  stripe_subscription_id  text unique,

  -- Cuenta / control de abuso (plataforma abierta a usuarios externos) ------
  accepted_terms_at       timestamptz,
  onboarding_completed_at timestamptz,
  suspended_at            timestamptz,
  suspension_reason       text,
  admin_notes             text,

  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now()
);

create index if not exists profiles_plan_idx on public.profiles (plan_id, plan_status);
create index if not exists profiles_cycle_ends_idx on public.profiles (cycle_ends_at)
  where plan_status in ('active', 'trialing');

create or replace function public.touch_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

drop trigger if exists profiles_touch_updated_at on public.profiles;
create trigger profiles_touch_updated_at before update on public.profiles
  for each row execute function public.touch_updated_at();


-- ============================================================================
--  4) Jobs: un render y sus retries
-- ============================================================================
create table if not exists public.render_jobs (
  id                   uuid primary key default gen_random_uuid(),
  user_id              uuid not null references auth.users (id) on delete cascade,
  kind                 text not null check (kind in ('image', 'video', 'upscale')),
  action               text not null references public.credit_prices (action),
  status               text not null default 'running'
                         check (status in ('running', 'succeeded', 'failed', 'refunded')),
  credits_charged      integer not null default 0,   -- cobro inicial
  extra_credits_charged integer not null default 0,  -- retries por encima del cupo
  attempts_used        integer not null default 0,   -- generaciones disparadas
  successful_attempts  integer not null default 0,
  attempts_included    integer not null default 1,   -- copia del precio al cobrar
  params               jsonb not null default '{}'::jsonb,
  -- Costo real medido (centavos MXN). Llenarlo es lo que permite saber si el
  -- precio en créditos sigue dando margen, en vez de suponerlo.
  provider_cost_cents  integer,
  error                text,
  created_at           timestamptz not null default now(),
  finished_at          timestamptz
);

create index if not exists render_jobs_user_created_idx
  on public.render_jobs (user_id, created_at desc);

-- Enlaza los resultados ya existentes con su job y guarda la variante cobrada.
-- renders no guardaba resolución ni modelo: sin eso no se puede auditar un
-- cobro ni medir cuánto se usa el 4K.
alter table public.renders
  add column if not exists job_id         uuid references public.render_jobs (id) on delete set null,
  add column if not exists render_size    text,     -- '2K' | '4K'
  add column if not exists render_model   text,     -- 'standard' | 'pro'
  add column if not exists attempt_number integer;  -- 1 = primer intento del job

create index if not exists renders_job_idx on public.renders (job_id);

alter table public.video_renders
  add column if not exists job_id         uuid references public.render_jobs (id) on delete set null,
  add column if not exists upscale_job_id uuid references public.render_jobs (id) on delete set null;

create index if not exists video_renders_job_idx on public.video_renders (job_id);


-- ============================================================================
--  5) Bitácora de créditos (append-only)
-- ============================================================================
create table if not exists public.credit_ledger (
  id              bigserial primary key,
  user_id         uuid not null references auth.users (id) on delete cascade,
  delta           integer not null,            -- negativo = cargo, positivo = abono
  balance_after   integer not null,            -- saldo total tras el movimiento
  bucket          text not null default 'cycle'
                    check (bucket in ('cycle', 'topup', 'mixed')),
  reason          text not null
                    check (reason in ('signup_bonus', 'plan_renewal', 'plan_purchase',
                                      'topup_purchase', 'render', 'video', 'upscale',
                                      'extra_attempt', 'refund', 'admin_adjust',
                                      'cycle_expiration')),
  action          text,                        -- clave de credit_prices, si aplica
  job_id          uuid references public.render_jobs (id) on delete set null,
  -- Clave de idempotencia: el front repite POSTs (doble clic, reintento de red,
  -- polling de video). Sin este unique se cobra dos veces el mismo render.
  idempotency_key text unique,
  metadata        jsonb not null default '{}'::jsonb,
  created_at      timestamptz not null default now()
);

create index if not exists credit_ledger_user_created_idx
  on public.credit_ledger (user_id, created_at desc);


-- ============================================================================
--  6) Pagos
-- ============================================================================
create table if not exists public.payments (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  provider            text not null check (provider in ('stripe', 'mercadopago', 'manual')),
  provider_payment_id text,
  plan_id             text references public.plans (id),
  credits_granted     integer not null default 0,
  amount_cents        integer not null default 0,
  currency            text not null default 'MXN',
  status              text not null default 'pending'
                        check (status in ('pending', 'paid', 'failed', 'refunded')),
  invoice_url         text,
  raw                 jsonb not null default '{}'::jsonb,
  paid_at             timestamptz,
  created_at          timestamptz not null default now(),
  unique (provider, provider_payment_id)
);

create index if not exists payments_user_created_idx
  on public.payments (user_id, created_at desc);


-- ============================================================================
--  7) RLS: el usuario LEE lo suyo y no escribe nada de cobro
-- ============================================================================
alter table public.credit_prices enable row level security;
alter table public.plans         enable row level security;
alter table public.profiles      enable row level security;
alter table public.render_jobs   enable row level security;
alter table public.credit_ledger enable row level security;
alter table public.payments      enable row level security;

-- Catálogos: públicos (la landing muestra precios sin sesión).
-- Además de los planes a la venta, cada usuario puede leer EL SUYO aunque ya
-- no se venda: sin esta segunda condición, a quien quedó en un plan retirado
-- (o en uno interno) la app le mostraría "Plan —", porque el embed de
-- profiles -> plans no devolvería nada.
drop policy if exists "plans_public_read" on public.plans;
create policy "plans_public_read" on public.plans
  for select using (
    active
    or id = (select plan_id from public.profiles where id = auth.uid())
  );

drop policy if exists "credit_prices_public_read" on public.credit_prices;
create policy "credit_prices_public_read" on public.credit_prices
  for select using (active);

-- Perfil: lee el propio.
drop policy if exists "profiles_select_own" on public.profiles;
create policy "profiles_select_own" on public.profiles
  for select using (auth.uid() = id);

-- Perfil: puede editar SOLO sus datos de contacto. RLS no filtra por columna,
-- así que el límite real lo pone el GRANT de abajo: sin él, este policy de
-- update le dejaría cambiarse el plan y el saldo.
drop policy if exists "profiles_update_own" on public.profiles;
create policy "profiles_update_own" on public.profiles
  for update using (auth.uid() = id) with check (auth.uid() = id);

revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
grant update (full_name, company, phone, accepted_terms_at, onboarding_completed_at)
  on table public.profiles to authenticated;

-- Jobs, bitácora y pagos: solo lectura de lo propio (para el historial y el
-- desglose de consumo en la UI). Los escribe el servidor vía funciones.
drop policy if exists "render_jobs_select_own" on public.render_jobs;
create policy "render_jobs_select_own" on public.render_jobs
  for select using (auth.uid() = user_id);

drop policy if exists "credit_ledger_select_own" on public.credit_ledger;
create policy "credit_ledger_select_own" on public.credit_ledger
  for select using (auth.uid() = user_id);

drop policy if exists "payments_select_own" on public.payments;
create policy "payments_select_own" on public.payments
  for select using (auth.uid() = user_id);

revoke all on table public.render_jobs, public.credit_ledger, public.payments
  from anon, authenticated;
grant select on table public.render_jobs, public.credit_ledger, public.payments
  to authenticated;
revoke all on table public.plans, public.credit_prices from anon, authenticated;
grant select on table public.plans, public.credit_prices to anon, authenticated;


-- ============================================================================
--  8) Alta de usuario: perfil + créditos de cortesía
-- ============================================================================
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_plan public.plans;
begin
  select * into v_plan from public.plans where id = 'free';

  -- Google manda nombre y foto en raw_user_meta_data; el alta con correo y
  -- contraseña manda lo que se le pase en options.data. Así el perfil nace
  -- completo con cualquiera de los dos caminos.
  insert into public.profiles (
    id, email, full_name, avatar_url, plan_id, plan_status,
    cycle_credits_total, cycle_credits_remaining, cycle_started_at, cycle_ends_at
  ) values (
    new.id,
    new.email,
    nullif(trim(coalesce(
      new.raw_user_meta_data ->> 'full_name',
      new.raw_user_meta_data ->> 'name',
      ''
    )), ''),
    new.raw_user_meta_data ->> 'avatar_url',
    'free', 'trialing',
    coalesce(v_plan.credits, 0), coalesce(v_plan.credits, 0),
    now(), now() + make_interval(days => coalesce(v_plan.period_days, 30))
  )
  on conflict (id) do nothing;

  -- Queda registrado cuándo aceptó los términos. La pantalla de alta se lo
  -- informa antes de crear la cuenta, con correo o con Google.
  update public.profiles set accepted_terms_at = now()
  where id = new.id and accepted_terms_at is null;

  if coalesce(v_plan.credits, 0) > 0 then
    insert into public.credit_ledger (user_id, delta, balance_after, bucket, reason, idempotency_key)
    values (new.id, v_plan.credits, v_plan.credits, 'cycle', 'signup_bonus', 'signup:' || new.id)
    on conflict (idempotency_key) do nothing;
  end if;

  return new;
end $$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Red de seguridad. El trigger de arriba cubre el alta normal, pero si alguna
-- vez no corre (se creó el usuario antes de esta migración, o Supabase rechazó
-- el trigger por permisos), el usuario quedaría sin plan y la app le
-- respondería 409 para siempre. Esta función crea el perfil que falta con el
-- plan de cortesía y la llama el backend al leer la cuenta.
-- Solo puede crear el perfil de quien la llama, y nunca toca uno existente.
create or replace function public.ensure_profile()
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_user    auth.users;
  v_plan    public.plans;
begin
  if v_user_id is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if exists (select 1 from public.profiles where id = v_user_id) then
    return;
  end if;

  select * into v_user from auth.users where id = v_user_id;
  select * into v_plan from public.plans where id = 'free';

  insert into public.profiles (
    id, email, full_name, avatar_url, plan_id, plan_status,
    cycle_credits_total, cycle_credits_remaining, cycle_started_at, cycle_ends_at
  ) values (
    v_user_id,
    v_user.email,
    nullif(trim(coalesce(
      v_user.raw_user_meta_data ->> 'full_name',
      v_user.raw_user_meta_data ->> 'name',
      ''
    )), ''),
    v_user.raw_user_meta_data ->> 'avatar_url',
    'free', 'trialing',
    coalesce(v_plan.credits, 0), coalesce(v_plan.credits, 0),
    now(), now() + make_interval(days => coalesce(v_plan.period_days, 30))
  )
  on conflict (id) do nothing;

  update public.profiles set accepted_terms_at = now()
  where id = v_user_id and accepted_terms_at is null;

  -- Los créditos de cortesía se asientan una sola vez por usuario: la clave de
  -- idempotencia es la misma que usa el trigger, así que si el trigger sí corrió
  -- esto no los duplica.
  if coalesce(v_plan.credits, 0) > 0 then
    insert into public.credit_ledger (user_id, delta, balance_after, bucket, reason, idempotency_key)
    values (v_user_id, v_plan.credits, v_plan.credits, 'cycle', 'signup_bonus', 'signup:' || v_user_id)
    on conflict (idempotency_key) do nothing;
  end if;
end $$;

-- Backfill: los usuarios que ya existen también necesitan perfil.
insert into public.profiles (
  id, email, plan_id, plan_status,
  cycle_credits_total, cycle_credits_remaining, cycle_started_at, cycle_ends_at
)
select u.id, u.email, 'free', 'trialing',
       p.credits, p.credits, now(), now() + make_interval(days => p.period_days)
from auth.users u
cross join public.plans p
where p.id = 'free'
on conflict (id) do nothing;


-- ============================================================================
--  9) Motor de créditos
-- ============================================================================
-- Todo pasa por aquí. Reglas que estas funciones garantizan y que el backend
-- NO puede garantizar por su cuenta:
--   · El saldo se lee y se escribe bajo un lock de la fila (select for update):
--     dos renders en paralelo no pueden dejar el saldo en negativo.
--   · El cargo se cobra de la bolsa del ciclo primero (es la que expira).
--   · Cada movimiento deja asiento en la bitácora, con el saldo resultante.

-- Renueva el ciclo si ya venció. Renovación "perezosa": ocurre en el primer
-- uso después del corte, así que no depende de que un cron haya corrido.
create or replace function public.credits_renew_if_due(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_profile public.profiles;
  v_plan    public.plans;
  v_expired integer;
begin
  select * into v_profile from public.profiles where id = p_user_id for update;
  if v_profile is null or v_profile.cycle_ends_at is null or v_profile.cycle_ends_at > now() then
    return;
  end if;

  select * into v_plan from public.plans where id = v_profile.plan_id;

  -- Lo que no se usó en el ciclo se pierde: queda asentado para poder
  -- explicárselo al usuario (y para medir cuánto saldo se desperdicia).
  v_expired := v_profile.cycle_credits_remaining;
  if v_expired > 0 then
    insert into public.credit_ledger (user_id, delta, balance_after, bucket, reason, metadata)
    values (p_user_id, -v_expired, v_profile.topup_credits, 'cycle', 'cycle_expiration',
            jsonb_build_object('cycle_ended_at', v_profile.cycle_ends_at));
  end if;

  if v_plan.kind = 'subscription' and v_profile.plan_status = 'active' and v_profile.auto_renew then
    update public.profiles set
      cycle_credits_total     = v_plan.credits,
      cycle_credits_remaining = v_plan.credits,
      cycle_started_at        = now(),
      cycle_ends_at           = now() + make_interval(days => v_plan.period_days)
    where id = p_user_id;

    insert into public.credit_ledger (user_id, delta, balance_after, bucket, reason, metadata)
    values (p_user_id, v_plan.credits, v_plan.credits + v_profile.topup_credits, 'cycle',
            'plan_renewal', jsonb_build_object('plan', v_plan.id));
  else
    -- Trial vencido o suscripción cancelada/pausada: se queda sin créditos de
    -- ciclo, pero conserva los comprados aparte.
    update public.profiles set
      cycle_credits_remaining = 0,
      plan_status = case when v_profile.plan_status = 'active' then 'past_due' else v_profile.plan_status end
    where id = p_user_id;
  end if;
end $$;

-- Cargo interno. Devuelve el saldo resultante.
create or replace function public.credits_debit(
  p_user_id         uuid,
  p_credits         integer,
  p_reason          text,
  p_action          text default null,
  p_job_id          uuid default null,
  p_idempotency_key text default null,
  p_metadata        jsonb default '{}'::jsonb
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_profile    public.profiles;
  v_from_cycle integer;
  v_from_topup integer;
  v_balance    integer;
  v_bucket     text;
begin
  select * into v_profile from public.profiles where id = p_user_id for update;
  if v_profile is null then
    raise exception 'PROFILE_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_profile.suspended_at is not null then
    raise exception 'ACCOUNT_SUSPENDED' using errcode = 'P0001';
  end if;
  if v_profile.credits_available < p_credits then
    raise exception 'INSUFFICIENT_CREDITS: saldo %, requerido %',
      v_profile.credits_available, p_credits using errcode = 'P0001';
  end if;

  v_from_cycle := least(v_profile.cycle_credits_remaining, p_credits);
  v_from_topup := p_credits - v_from_cycle;
  v_bucket := case
    when v_from_topup = 0 then 'cycle'
    when v_from_cycle = 0 then 'topup'
    else 'mixed'
  end;

  update public.profiles set
    cycle_credits_remaining = cycle_credits_remaining - v_from_cycle,
    topup_credits           = topup_credits - v_from_topup,
    lifetime_credits_spent  = lifetime_credits_spent + p_credits
  where id = p_user_id
  returning credits_available into v_balance;

  insert into public.credit_ledger
    (user_id, delta, balance_after, bucket, reason, action, job_id, idempotency_key, metadata)
  values
    (p_user_id, -p_credits, v_balance, v_bucket, p_reason, p_action, p_job_id, p_idempotency_key, p_metadata);

  return v_balance;
end $$;

-- A qué bolsa devolver un reembolso: a la del ciclo si el ciclo sigue abierto,
-- y a la que no expira si ya cerró, para que nadie pierda un reembolso por el
-- corte del mes.
create or replace function public.credits_refund_bucket(p_user_id uuid)
returns text
language sql
security definer
set search_path = public, pg_temp
as $$
  select case
    when cycle_ends_at is null or cycle_ends_at > now() then 'cycle'
    else 'topup'
  end
  from public.profiles where id = p_user_id;
$$;

-- Abono interno (reembolsos, compras, cortesías).
create or replace function public.credits_grant(
  p_user_id         uuid,
  p_credits         integer,
  p_reason          text,
  p_bucket          text default 'topup',
  p_job_id          uuid default null,
  p_idempotency_key text default null,
  p_metadata        jsonb default '{}'::jsonb
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_balance integer;
begin
  if p_bucket = 'cycle' then
    update public.profiles set cycle_credits_remaining = cycle_credits_remaining + p_credits
    where id = p_user_id returning credits_available into v_balance;
  else
    update public.profiles set topup_credits = topup_credits + p_credits
    where id = p_user_id returning credits_available into v_balance;
  end if;

  if v_balance is null then
    raise exception 'PROFILE_NOT_FOUND' using errcode = 'P0002';
  end if;

  -- Un reembolso no debe quedar contado como consumo histórico.
  if p_reason = 'refund' then
    update public.profiles
      set lifetime_credits_spent = greatest(lifetime_credits_spent - p_credits, 0)
    where id = p_user_id;
  end if;

  insert into public.credit_ledger
    (user_id, delta, balance_after, bucket, reason, job_id, idempotency_key, metadata)
  values
    (p_user_id, p_credits, v_balance, p_bucket, p_reason, p_job_id, p_idempotency_key, p_metadata);

  return v_balance;
end $$;


-- ── API que llama el backend ────────────────────────────────────────────────

-- Abre un job y cobra. Idempotente por p_idempotency_key: si el mismo POST
-- llega dos veces (doble clic, reintento de red), devuelve el job ya creado
-- en vez de cobrar otra vez.
create or replace function public.start_render_job(
  p_action          text,
  p_params          jsonb default '{}'::jsonb,
  p_idempotency_key text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_price   public.credit_prices;
  v_job_id  uuid;
  v_balance integer;
  v_existing public.render_jobs;
begin
  if v_user_id is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;

  if p_idempotency_key is not null then
    select j.* into v_existing
    from public.credit_ledger l
    join public.render_jobs j on j.id = l.job_id
    where l.idempotency_key = p_idempotency_key and l.user_id = v_user_id;

    if v_existing.id is not null then
      return jsonb_build_object(
        'job_id',            v_existing.id,
        'credits_charged',   v_existing.credits_charged,
        'attempts_included', v_existing.attempts_included,
        'attempts_used',     v_existing.attempts_used,
        'credits_available', (select credits_available from public.profiles where id = v_user_id),
        'reused',            true
      );
    end if;
  end if;

  perform public.credits_renew_if_due(v_user_id);

  select * into v_price from public.credit_prices where action = p_action and active;
  if v_price.action is null then
    raise exception 'UNKNOWN_ACTION: %', p_action using errcode = 'P0002';
  end if;

  insert into public.render_jobs
    (user_id, kind, action, credits_charged, attempts_included, params)
  values
    (v_user_id,
     case
       when p_action like 'image%' then 'image'
       when p_action like 'video_upscale%' then 'upscale'
       else 'video'
     end,
     p_action, v_price.credits, v_price.included_attempts, p_params)
  returning id into v_job_id;

  v_balance := public.credits_debit(
    v_user_id, v_price.credits,
    case
      when p_action like 'image%' then 'render'
      when p_action like 'video_upscale%' then 'upscale'
      else 'video'
    end,
    p_action, v_job_id, p_idempotency_key, p_params
  );

  return jsonb_build_object(
    'job_id',            v_job_id,
    'credits_charged',   v_price.credits,
    'attempts_included', v_price.included_attempts,
    'attempts_used',     0,
    'credits_available', v_balance,
    'reused',            false
  );
end $$;

-- Reserva una generación del job. SE LLAMA ANTES de pedirle la imagen al
-- modelo, no después: si al usuario ya se le acabaron los retries incluidos y
-- no le queda saldo, hay que rechazarlo antes de gastar con el proveedor. El
-- cobro y el conteo pasan bajo el lock de la fila, así que dos pestañas
-- dándole a "regenerar" al mismo tiempo no pueden pasarse del saldo.
create or replace function public.register_render_attempt(p_job_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_job     public.render_jobs;
  v_price   public.credit_prices;
  v_charge  integer := 0;
  v_balance integer;
begin
  if v_user_id is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_job from public.render_jobs where id = p_job_id and user_id = v_user_id for update;
  if v_job.id is null then
    raise exception 'JOB_NOT_FOUND' using errcode = 'P0002';
  end if;
  -- 'running' = abierto para retries. El job se cierra al fallar del todo, al
  -- terminar un video/upscale (que no llevan retries incluidos) o al vencer.
  if v_job.status <> 'running' then
    raise exception 'JOB_CLOSED' using errcode = 'P0001';
  end if;

  select * into v_price from public.credit_prices where action = v_job.action;

  -- Un job no queda abierto para siempre: pasada la ventana, el siguiente
  -- retry tiene que abrir (y cobrar) un job nuevo.
  if now() > v_job.created_at + make_interval(hours => v_price.retry_window_hours) then
    raise exception 'JOB_EXPIRED' using errcode = 'P0001';
  end if;

  if v_job.attempts_used >= v_job.attempts_included then
    v_charge := v_price.extra_attempt_credits;
    if v_charge > 0 then
      v_balance := public.credits_debit(
        v_user_id, v_charge, 'extra_attempt', v_job.action, v_job.id, null::text,
        jsonb_build_object('attempt', v_job.attempts_used + 1)
      );
    end if;
  end if;

  update public.render_jobs set
    attempts_used         = attempts_used + 1,
    extra_credits_charged = extra_credits_charged + v_charge
  where id = p_job_id
  returning * into v_job;

  return jsonb_build_object(
    'job_id',            v_job.id,
    'attempt',           v_job.attempts_used,
    'attempts_included', v_job.attempts_included,
    'attempts_left',     greatest(v_job.attempts_included - v_job.attempts_used, 0),
    'extra_charged',     v_charge,
    'credits_available', coalesce(v_balance, (select credits_available from public.profiles where id = v_user_id))
  );
end $$;

-- Cierra la generación reservada. Un intento que FALLA no se cobra ni gasta
-- retry: se devuelve el crédito extra (si se había cobrado) y el contador
-- regresa a donde estaba. El usuario no paga nuestros errores.
create or replace function public.settle_render_attempt(
  p_job_id    uuid,
  p_succeeded boolean,
  p_error     text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_job     public.render_jobs;
  v_price   public.credit_prices;
  v_refund  integer := 0;
  v_balance integer;
begin
  if v_user_id is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;

  select * into v_job from public.render_jobs where id = p_job_id and user_id = v_user_id for update;
  if v_job.id is null then
    raise exception 'JOB_NOT_FOUND' using errcode = 'P0002';
  end if;

  if p_succeeded then
    update public.render_jobs set successful_attempts = successful_attempts + 1
    where id = p_job_id returning * into v_job;
  else
    select * into v_price from public.credit_prices where action = v_job.action;

    -- Si este intento estaba por encima del cupo, se había cobrado: va de
    -- vuelta. El monto se recalcula aquí (no lo manda el backend) para que
    -- nadie pueda pedir un reembolso de un tamaño que no le toca.
    if v_job.attempts_used > v_job.attempts_included then
      v_refund := v_price.extra_attempt_credits;
    end if;

    update public.render_jobs set
      attempts_used         = greatest(attempts_used - 1, 0),
      extra_credits_charged = greatest(extra_credits_charged - v_refund, 0),
      error                 = p_error
    where id = p_job_id
    returning * into v_job;

    if v_refund > 0 then
      v_balance := public.credits_grant(
        v_user_id, v_refund, 'refund', public.credits_refund_bucket(v_user_id),
        v_job.id, null::text, jsonb_build_object('error', p_error, 'scope', 'attempt')
      );
    end if;
  end if;

  return jsonb_build_object(
    'job_id',            v_job.id,
    'attempts_used',     v_job.attempts_used,
    'attempts_left',     greatest(v_job.attempts_included - v_job.attempts_used, 0),
    'refunded',          v_refund,
    'credits_available', coalesce(v_balance, (select credits_available from public.profiles where id = v_user_id))
  );
end $$;

-- Cierra el job. Si terminó en error sin ninguna generación buena, devuelve
-- TODO lo cobrado: un fallo del proveedor no debe costarle créditos al usuario
-- (y sin este reembolso automático, cada caída se vuelve una aclaración).
create or replace function public.finish_render_job(
  p_job_id              uuid,
  p_status              text,
  p_error               text default null,
  p_provider_cost_cents integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_job     public.render_jobs;
  v_refund  integer := 0;
  v_balance integer;
  v_status  text;
begin
  if v_user_id is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  if p_status not in ('succeeded', 'failed') then
    raise exception 'INVALID_STATUS: %', p_status using errcode = 'P0001';
  end if;

  select * into v_job from public.render_jobs where id = p_job_id and user_id = v_user_id for update;
  if v_job.id is null then
    raise exception 'JOB_NOT_FOUND' using errcode = 'P0002';
  end if;
  if v_job.status <> 'running' then
    return jsonb_build_object('job_id', v_job.id, 'status', v_job.status, 'refunded', 0,
      'credits_available', (select credits_available from public.profiles where id = v_user_id));
  end if;

  v_status := p_status;
  if p_status = 'failed' and v_job.successful_attempts = 0 then
    v_refund := v_job.credits_charged + v_job.extra_credits_charged;
    if v_refund > 0 then
      v_balance := public.credits_grant(
        v_user_id, v_refund, 'refund', public.credits_refund_bucket(v_user_id), v_job.id,
        'refund:' || v_job.id::text,
        jsonb_build_object('error', p_error, 'scope', 'job')
      );

      -- Libera la clave de idempotencia del cargo reembolsado. Si no, el
      -- siguiente POST del front (mismo botón, misma clave) recibiría este job
      -- ya cerrado en vez de abrir uno nuevo, y el usuario no podría reintentar.
      update public.credit_ledger set idempotency_key = null
      where job_id = v_job.id and idempotency_key is not null and reason <> 'refund';

      v_status := 'refunded';
    end if;
  end if;

  update public.render_jobs set
    status              = v_status,
    error               = p_error,
    provider_cost_cents = coalesce(p_provider_cost_cents, provider_cost_cents),
    finished_at         = now()
  where id = p_job_id;

  return jsonb_build_object(
    'job_id', v_job.id,
    'status', v_status,
    'refunded', v_refund,
    'credits_available', coalesce(v_balance, (select credits_available from public.profiles where id = v_user_id))
  );
end $$;

-- Cuánto cuesta algo y si alcanza: para que la UI avise ANTES de que el
-- usuario arme el render completo y se lo rechacemos al final.
create or replace function public.credits_quote(p_action text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id uuid := auth.uid();
  v_price   public.credit_prices;
  v_balance integer;
begin
  if v_user_id is null then
    raise exception 'NOT_AUTHENTICATED' using errcode = '42501';
  end if;
  perform public.credits_renew_if_due(v_user_id);
  select * into v_price from public.credit_prices where action = p_action and active;
  if v_price.action is null then
    raise exception 'UNKNOWN_ACTION: %', p_action using errcode = 'P0002';
  end if;
  select credits_available into v_balance from public.profiles where id = v_user_id;

  return jsonb_build_object(
    'action', v_price.action,
    'label', v_price.label,
    'credits', v_price.credits,
    'included_attempts', v_price.included_attempts,
    'extra_attempt_credits', v_price.extra_attempt_credits,
    'credits_available', v_balance,
    'affordable', v_balance >= v_price.credits
  );
end $$;


-- ── Operaciones de cobro (solo servidor con service_role) ───────────────────

-- Activa/renueva un plan tras un pago. 'subscription' repone el ciclo;
-- 'pack' suma a la bolsa que no expira.
create or replace function public.apply_plan_purchase(
  p_user_id         uuid,
  p_plan_id         text,
  p_idempotency_key text default null,
  p_metadata        jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_plan    public.plans;
  v_balance integer;
begin
  select * into v_plan from public.plans where id = p_plan_id;
  if v_plan.id is null then
    raise exception 'UNKNOWN_PLAN: %', p_plan_id using errcode = 'P0002';
  end if;

  if p_idempotency_key is not null
     and exists (select 1 from public.credit_ledger where idempotency_key = p_idempotency_key) then
    return jsonb_build_object('plan', p_plan_id, 'reused', true,
      'credits_available', (select credits_available from public.profiles where id = p_user_id));
  end if;

  if v_plan.kind = 'pack' then
    update public.profiles set plan_id = p_plan_id where id = p_user_id;
    v_balance := public.credits_grant(p_user_id, v_plan.credits, 'topup_purchase', 'topup',
                                      null::uuid, p_idempotency_key, p_metadata);
  else
    update public.profiles set
      plan_id                 = p_plan_id,
      plan_status             = 'active',
      cycle_credits_total     = v_plan.credits,
      cycle_credits_remaining = v_plan.credits,
      cycle_started_at        = now(),
      cycle_ends_at           = now() + make_interval(days => v_plan.period_days)
    where id = p_user_id
    returning credits_available into v_balance;

    if v_balance is null then
      raise exception 'PROFILE_NOT_FOUND' using errcode = 'P0002';
    end if;

    insert into public.credit_ledger
      (user_id, delta, balance_after, bucket, reason, idempotency_key, metadata)
    values
      (p_user_id, v_plan.credits, v_balance, 'cycle', 'plan_purchase', p_idempotency_key, p_metadata);
  end if;

  return jsonb_build_object('plan', p_plan_id, 'reused', false, 'credits_available', v_balance);
end $$;

-- Ajuste manual (cortesía, aclaración, corrección).
create or replace function public.admin_adjust_credits(
  p_user_id uuid,
  p_credits integer,
  p_note    text
)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_credits >= 0 then
    return public.credits_grant(p_user_id, p_credits, 'admin_adjust', 'topup', null::uuid, null::text,
                                jsonb_build_object('note', p_note));
  end if;
  return public.credits_debit(p_user_id, -p_credits, 'admin_adjust', null::text, null::uuid, null::text,
                              jsonb_build_object('note', p_note));
end $$;

-- Para pg_cron (opcional): cierra los ciclos vencidos aunque el usuario no
-- entre. La renovación perezosa ya cubre el caso de uso; esto mantiene los
-- reportes al día.
--   select cron.schedule('credits-renew', '0 7 * * *', $$select public.renew_due_cycles()$$);
create or replace function public.renew_due_cycles()
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id    uuid;
  v_count integer := 0;
begin
  for v_id in
    select id from public.profiles
    where cycle_ends_at is not null and cycle_ends_at <= now()
      and plan_status in ('active', 'trialing')
  loop
    perform public.credits_renew_if_due(v_id);
    v_count := v_count + 1;
  end loop;
  return v_count;
end $$;


-- ============================================================================
-- 10) Permisos de ejecución
-- ============================================================================
-- El usuario solo puede pedir cotización, abrir job, registrar intento y
-- cerrarlo. Las funciones que ABONAN créditos no están a su alcance.
revoke all on function
  public.credits_debit(uuid, integer, text, text, uuid, text, jsonb),
  public.credits_grant(uuid, integer, text, text, uuid, text, jsonb),
  public.credits_renew_if_due(uuid),
  public.credits_refund_bucket(uuid),
  public.apply_plan_purchase(uuid, text, text, jsonb),
  public.admin_adjust_credits(uuid, integer, text),
  public.renew_due_cycles(),
  public.start_render_job(text, jsonb, text),
  public.register_render_attempt(uuid),
  public.settle_render_attempt(uuid, boolean, text),
  public.finish_render_job(uuid, text, text, integer),
  public.credits_quote(text),
  public.ensure_profile()
  from public, anon, authenticated;

grant execute on function
  public.start_render_job(text, jsonb, text),
  public.register_render_attempt(uuid),
  public.settle_render_attempt(uuid, boolean, text),
  public.finish_render_job(uuid, text, text, integer),
  public.credits_quote(text),
  public.ensure_profile()
  to authenticated;

grant execute on function
  public.credits_debit(uuid, integer, text, text, uuid, text, jsonb),
  public.credits_grant(uuid, integer, text, text, uuid, text, jsonb),
  public.credits_renew_if_due(uuid),
  public.credits_refund_bucket(uuid),
  public.apply_plan_purchase(uuid, text, text, jsonb),
  public.admin_adjust_credits(uuid, integer, text),
  public.renew_due_cycles()
  to service_role;
