-- ============================================================
-- Caisse événementielle multi-vendeurs — schéma Supabase
-- À exécuter une fois dans Supabase : SQL Editor > New query > Run
--
-- Ce fichier crée :
--   1. caisse_state : l'état partagé synchronisé en temps réel
--      entre les appareils (utilisé par l'application actuelle).
--   2. Le modèle relationnel complet (événements, produits,
--      commandes, remboursements, stock, audit) avec règles de
--      sécurité RLS et fonctions atomiques, prêt pour la
--      montée en charge.
--
-- Sécurité : la clé "anon" est publique, ce sont les règles
-- RLS ci-dessous qui protègent les données. Ne jamais exposer
-- la clé "service_role" dans le navigateur.
-- ============================================================

create extension if not exists pgcrypto;

-- ------------------------------------------------------------
-- 1. État partagé temps réel (synchronisation multi-appareils)
-- ------------------------------------------------------------
create table if not exists public.caisse_state (
  id text primary key,
  data jsonb not null,
  version integer not null default 1,
  updated_at timestamptz not null default now()
);

alter table public.caisse_state enable row level security;

drop policy if exists "caisse_state lecture connectés" on public.caisse_state;
create policy "caisse_state lecture connectés"
  on public.caisse_state for select
  to authenticated using (true);

drop policy if exists "caisse_state écriture connectés" on public.caisse_state;
create policy "caisse_state écriture connectés"
  on public.caisse_state for all
  to authenticated using (true) with check (true);

-- Temps réel : les changements arrivent instantanément sur les autres appareils
alter publication supabase_realtime add table public.caisse_state;

-- ------------------------------------------------------------
-- 2. Modèle relationnel complet
-- ------------------------------------------------------------
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text not null unique,
  display_name text not null,
  role text not null check (role in ('moderator','seller')),
  can_view_stats boolean not null default true,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.events (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  status text not null default 'open' check (status in ('open','paused','closed')),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now(),
  closed_at timestamptz
);

create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  name text not null
);

create table if not exists public.products (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id) on delete cascade,
  category_id uuid references public.categories(id),
  name text not null,
  description text default '',
  price_cents integer not null check (price_cents >= 0), -- montants en centimes : calculs exacts
  image_url text default '',
  stock integer not null default 0 check (stock >= 0),
  low_stock_threshold integer not null default 5,
  active boolean not null default true,
  created_at timestamptz not null default now()
);

create table if not exists public.orders (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  number text not null,
  table_number text not null default '—',
  seller_id uuid not null references public.profiles(id),
  status text not null default 'pending' check (status in ('pending','finalized','cancelled')),
  total_cents integer not null check (total_cents >= 0),
  payment_method text,
  idempotency_key text unique, -- empêche les doublons en cas de double clic / reconnexion
  created_at timestamptz not null default now(),
  finalized_at timestamptz,
  cancelled_at timestamptz,
  unique (event_id, number)
);

create table if not exists public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  product_id uuid references public.products(id),
  product_name text not null, -- copie du nom au moment de la vente
  unit_price_cents integer not null,
  quantity integer not null check (quantity > 0)
);

create table if not exists public.refunds (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id),
  event_id uuid not null references public.events(id),
  amount_cents integer not null check (amount_cents > 0),
  reason text not null default '',
  restocked boolean not null default false,
  created_by uuid references public.profiles(id),
  idempotency_key text unique,
  created_at timestamptz not null default now()
);

create table if not exists public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  product_id uuid not null references public.products(id),
  delta integer not null,
  reason text not null default '',
  order_id uuid references public.orders(id),
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now()
);

create table if not exists public.audit_log (
  id uuid primary key default gen_random_uuid(),
  event_id uuid references public.events(id),
  actor_id uuid references public.profiles(id),
  action text not null,
  details text default '',
  created_at timestamptz not null default now()
);

create table if not exists public.cash_closures (
  id uuid primary key default gen_random_uuid(),
  event_id uuid not null references public.events(id),
  expected_cash_cents integer not null,
  counted_cash_cents integer not null,
  difference_cents integer not null,
  net_cents integer not null,
  created_by uuid references public.profiles(id),
  created_at timestamptz not null default now()
);

-- ------------------------------------------------------------
-- 3. Fonctions d'aide et règles de sécurité (RLS)
-- ------------------------------------------------------------
create or replace function public.is_moderator()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and role = 'moderator' and active
  );
$$;

alter table public.profiles enable row level security;
alter table public.events enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.refunds enable row level security;
alter table public.stock_movements enable row level security;
alter table public.audit_log enable row level security;
alter table public.cash_closures enable row level security;

-- Profils : chacun voit le sien, le modérateur voit et gère tout
create policy "profils lecture" on public.profiles for select to authenticated
  using (id = auth.uid() or public.is_moderator());
create policy "profils gestion modérateur" on public.profiles for all to authenticated
  using (public.is_moderator()) with check (public.is_moderator());

-- Événements, catégories, produits : lecture pour tous les connectés, écriture modérateur
create policy "événements lecture" on public.events for select to authenticated using (true);
create policy "événements gestion" on public.events for all to authenticated
  using (public.is_moderator()) with check (public.is_moderator());
create policy "catégories lecture" on public.categories for select to authenticated using (true);
create policy "catégories gestion" on public.categories for all to authenticated
  using (public.is_moderator()) with check (public.is_moderator());
create policy "produits lecture" on public.products for select to authenticated using (true);
create policy "produits gestion" on public.products for all to authenticated
  using (public.is_moderator()) with check (public.is_moderator());

-- Commandes : un vendeur ne voit et ne modifie que les siennes (en attente),
-- le modérateur voit tout. Aucune suppression de vente finalisée.
create policy "commandes lecture" on public.orders for select to authenticated
  using (seller_id = auth.uid() or public.is_moderator());
create policy "commandes création" on public.orders for insert to authenticated
  with check (seller_id = auth.uid());
create policy "commandes modification" on public.orders for update to authenticated
  using ((seller_id = auth.uid() and status = 'pending') or public.is_moderator())
  with check ((seller_id = auth.uid()) or public.is_moderator());
-- Pas de policy DELETE : les commandes ne se suppriment pas.

create policy "lignes lecture" on public.order_items for select to authenticated
  using (exists (select 1 from public.orders o where o.id = order_id
                 and (o.seller_id = auth.uid() or public.is_moderator())));
create policy "lignes création" on public.order_items for insert to authenticated
  with check (exists (select 1 from public.orders o where o.id = order_id and o.seller_id = auth.uid()));

-- Remboursements, stock, audit, clôtures : lecture modérateur (stock : tous),
-- écriture via les fonctions atomiques ci-dessous.
create policy "remboursements lecture" on public.refunds for select to authenticated
  using (public.is_moderator());
create policy "mouvements lecture" on public.stock_movements for select to authenticated using (true);
create policy "audit lecture" on public.audit_log for select to authenticated
  using (public.is_moderator());
create policy "clôtures lecture" on public.cash_closures for select to authenticated
  using (public.is_moderator());
create policy "clôtures gestion" on public.cash_closures for insert to authenticated
  with check (public.is_moderator());

-- ------------------------------------------------------------
-- 4. Fonctions atomiques (sécurité côté serveur)
--    Chaque fonction verrouille les lignes concernées : deux
--    vendeurs ne peuvent pas vendre plus que le stock, ni
--    finaliser / rembourser deux fois la même commande.
-- ------------------------------------------------------------
create or replace function public.finalize_order(p_order_id uuid, p_payment_method text)
returns public.orders language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders;
  v_item record;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'Commande introuvable'; end if;
  if v_order.status = 'finalized' then return v_order; end if; -- déjà finalisée : pas de doublon
  if v_order.status = 'cancelled' then raise exception 'Commande annulée'; end if;
  if v_order.seller_id <> auth.uid() and not public.is_moderator() then
    raise exception 'Non autorisé';
  end if;
  if (select status from public.events where id = v_order.event_id) <> 'open' then
    raise exception 'Événement non ouvert';
  end if;

  for v_item in select * from public.order_items where order_id = p_order_id loop
    update public.products
       set stock = stock - v_item.quantity
     where id = v_item.product_id and stock >= v_item.quantity;
    if not found then
      raise exception 'Stock insuffisant pour %', v_item.product_name;
    end if;
    insert into public.stock_movements(event_id, product_id, delta, reason, order_id, created_by)
    values (v_order.event_id, v_item.product_id, -v_item.quantity,
            'Vente ' || v_order.number, p_order_id, auth.uid());
  end loop;

  update public.orders
     set status = 'finalized', payment_method = p_payment_method, finalized_at = now()
   where id = p_order_id returning * into v_order;

  insert into public.audit_log(event_id, actor_id, action, details)
  values (v_order.event_id, auth.uid(), 'Commande finalisée',
          v_order.number || ' · ' || p_payment_method);
  return v_order;
end;
$$;

create or replace function public.refund_order(
  p_order_id uuid, p_amount_cents integer, p_reason text, p_restock boolean)
returns public.refunds language plpgsql security definer set search_path = public as $$
declare
  v_order public.orders;
  v_already integer;
  v_refund public.refunds;
  v_item record;
begin
  if not public.is_moderator() then raise exception 'Réservé au modérateur'; end if;
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'Commande introuvable'; end if;
  if v_order.status <> 'finalized' then raise exception 'Vente non finalisée'; end if;
  select coalesce(sum(amount_cents), 0) into v_already
    from public.refunds where order_id = p_order_id;
  if v_already + p_amount_cents > v_order.total_cents then
    raise exception 'Remboursement supérieur au montant remboursable';
  end if;

  insert into public.refunds(order_id, event_id, amount_cents, reason, restocked, created_by)
  values (p_order_id, v_order.event_id, p_amount_cents, p_reason, p_restock, auth.uid())
  returning * into v_refund;

  if p_restock then
    for v_item in select * from public.order_items where order_id = p_order_id loop
      update public.products set stock = stock + v_item.quantity where id = v_item.product_id;
      insert into public.stock_movements(event_id, product_id, delta, reason, order_id, created_by)
      values (v_order.event_id, v_item.product_id, v_item.quantity,
              'Retour remboursement ' || v_order.number, p_order_id, auth.uid());
    end loop;
  end if;

  insert into public.audit_log(event_id, actor_id, action, details)
  values (v_order.event_id, auth.uid(), 'Remboursement',
          v_order.number || ' · ' || p_amount_cents || ' centimes · ' || p_reason);
  return v_refund;
end;
$$;

create or replace function public.set_event_status(p_event_id uuid, p_status text)
returns public.events language plpgsql security definer set search_path = public as $$
declare v_event public.events;
begin
  if not public.is_moderator() then raise exception 'Réservé au modérateur'; end if;
  update public.events
     set status = p_status,
         closed_at = case when p_status = 'closed' then now()
                          when p_status = 'open' then null
                          else closed_at end
   where id = p_event_id returning * into v_event;
  insert into public.audit_log(event_id, actor_id, action, details)
  values (p_event_id, auth.uid(),
          case when p_status = 'closed' then 'Fin de l''événement'
               when p_status = 'open' then 'Réouverture de l''événement'
               else 'Événement suspendu' end,
          'Aucune donnée supprimée');
  return v_event;
end;
$$;

-- Temps réel sur les tables principales
alter publication supabase_realtime add table public.orders;
alter publication supabase_realtime add table public.products;
alter publication supabase_realtime add table public.events;

-- ============================================================
-- Après l'exécution :
-- 1. Authentication > Users > Add user : crée le modérateur et
--    chaque vendeur (email + mot de passe).
-- 2. Table editor > profiles : ajoute une ligne par utilisateur
--    (id = l'UUID de l'utilisateur, role moderator ou seller).
-- 3. Dans l'application (Réglages), colle l'URL du projet et la
--    clé publique "anon" (Project Settings > API).
-- Sauvegardes : Supabase sauvegarde la base automatiquement
-- (plan gratuit : sauvegardes quotidiennes limitées). Exporte
-- aussi régulièrement le JSON depuis Réglages de l'application.
-- Restauration : réimporte ce JSON, ou restaure la sauvegarde
-- depuis le tableau de bord Supabase (Database > Backups).
-- ============================================================
