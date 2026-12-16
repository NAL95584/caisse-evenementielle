import { useEffect, useMemo, useRef, useState } from 'react';
import type { AppState, Order, OrderLine, Product, Profile } from './lib/types.ts';
import { PAYMENT_METHODS } from './lib/types.ts';
import {
  adjustStock, cancelOrder, claimOrder, computeStats, correctPendingOrder, createOrder, eur,
  finalizeOrder, linesTotal, refundedFor, refundOrder, setEventStatus, toCsv, uid,
} from './lib/logic.ts';
import { seedState } from './lib/seed.ts';
import { getSupabase, loadSupabaseConfig, saveSupabaseConfig, type SupabaseConfig } from './lib/supabase.ts';

const STATE_KEY = 'caisse-state-v1';
type Tab = 'caisse' | 'attente' | 'historique' | 'stats' | 'produits' | 'stock' | 'cloture' | 'reglages';
type SyncStatus = 'local' | 'connecting' | 'synced' | 'pending' | 'error';

function loadLocalState(): AppState {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (raw) return JSON.parse(raw) as AppState;
  } catch { /* ignore */ }
  return seedState();
}

function download(filename: string, content: string, type = 'text/csv;charset=utf-8') {
  const blob = new Blob(['\ufeff' + content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename; a.click();
  URL.revokeObjectURL(url);
}

const fmtDate = (iso?: string | null) =>
  iso ? new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—';

function ProductImage({ product }: { product: Product }) {
  const [failed, setFailed] = useState(false);
  if (!product.imageUrl || failed) {
    return <div className="product-img fallback" aria-label={product.name}>{product.name.slice(0, 1).toUpperCase()}</div>;
  }
  return <img className="product-img" src={product.imageUrl} alt={product.name} loading="lazy" onError={() => setFailed(true)} />;
}

export default function App() {
  const [state, setState] = useState<AppState>(loadLocalState);
  const [currentUserId, setCurrentUserId] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('caisse');
  const [toast, setToast] = useState<string | null>(null);
  const [confirmBox, setConfirmBox] = useState<{ title: string; body: string; action: () => void } | null>(null);

  // Panier
  const [cart, setCart] = useState<Record<string, number>>({});
  const [tableNumber, setTableNumber] = useState('');
  const [search, setSearch] = useState('');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [cartOpenMobile, setCartOpenMobile] = useState(false);

  // Supabase
  const [sbConfig, setSbConfig] = useState<SupabaseConfig | null>(() => loadSupabaseConfig());
  const [sbEmail, setSbEmail] = useState<string | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('local');
  const remoteVersion = useRef<number | null>(null);
  const applyingRemote = useRef(false);
  const pushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const currentUser: Profile | undefined = state.profiles.find((p) => p.id === currentUserId);
  const isModerator = currentUser?.role === 'moderator';
  const currentEvent = state.events.find((e) => e.id === state.currentEventId) || state.events[0];

  const showToast = (msg: string) => { setToast(msg); setTimeout(() => setToast(null), 4200); };

  // Cache local (sauvegarde) — en mode Supabase, la source principale est la base partagée.
  useEffect(() => { localStorage.setItem(STATE_KEY, JSON.stringify(state)); }, [state]);

  // Session Supabase
  useEffect(() => {
    if (!sbConfig) { setSyncStatus('local'); return; }
    const sb = getSupabase(sbConfig);
    sb.auth.getSession().then(({ data }) => setSbEmail(data.session?.user.email ?? null));
    const { data: sub } = sb.auth.onAuthStateChange((_e, session) => setSbEmail(session?.user.email ?? null));
    return () => sub.subscription.unsubscribe();
  }, [sbConfig]);

  // Chargement + temps réel depuis Supabase
  useEffect(() => {
    if (!sbConfig) return;
    const sb = getSupabase(sbConfig);
    let cancelled = false;
    setSyncStatus('connecting');
    (async () => {
      const { data, error } = await sb.from('caisse_state').select('*').eq('id', 'main').maybeSingle();
      if (cancelled) return;
      if (error) { setSyncStatus('error'); showToast(`Supabase : ${error.message}`); return; }
      if (data) {
        applyingRemote.current = true;
        remoteVersion.current = data.version as number;
        setState(data.data as AppState);
        setSyncStatus('synced');
      } else {
        const fresh = seedState();
        const { error: insertError } = await sb.from('caisse_state').insert({ id: 'main', data: fresh, version: 1 });
        if (insertError) { setSyncStatus('error'); showToast(`Supabase : ${insertError.message}`); }
        else {
          applyingRemote.current = true;
          remoteVersion.current = 1;
          setState(fresh);
          setSyncStatus('synced');
        }
      }
    })();
    const channel = sb.channel('caisse-state')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'caisse_state' }, (payload) => {
        const row = payload.new as { data: AppState; version: number } | undefined;
        if (row && remoteVersion.current !== null && row.version > remoteVersion.current) {
          applyingRemote.current = true;
          remoteVersion.current = row.version;
          setState(row.data);
          setSyncStatus('synced');
        }
      })
      .subscribe();
    return () => { cancelled = true; sb.removeChannel(channel); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sbConfig, sbEmail]);

  // Envoi des changements vers Supabase (avec contrôle de version anti-écrasement)
  useEffect(() => {
    if (!sbConfig || remoteVersion.current === null) return;
    if (applyingRemote.current) { applyingRemote.current = false; return; }
    setSyncStatus('pending');
    if (pushTimer.current) clearTimeout(pushTimer.current);
    pushTimer.current = setTimeout(async () => {
      const sb = getSupabase(sbConfig);
      const expected = remoteVersion.current as number;
      const { data, error } = await sb.from('caisse_state')
        .update({ data: state, version: expected + 1, updated_at: new Date().toISOString() })
        .eq('id', 'main').eq('version', expected).select();
      if (error) { setSyncStatus('error'); showToast(`Synchronisation impossible : ${error.message}. Tes données restent en cache local.`); return; }
      if (!data || data.length === 0) {
        // Un autre appareil a écrit entre-temps : on recharge la version la plus récente.
        const { data: fresh } = await sb.from('caisse_state').select('*').eq('id', 'main').maybeSingle();
        if (fresh) {
          applyingRemote.current = true;
          remoteVersion.current = fresh.version as number;
          setState(fresh.data as AppState);
          showToast('Un autre appareil venait de modifier les données : version la plus récente rechargée, vérifie puis recommence si besoin.');
        }
        setSyncStatus('synced');
        return;
      }
      remoteVersion.current = expected + 1;
      setSyncStatus('synced');
    }, 600);
  }, [state, sbConfig, sbEmail]);

  // Connexion automatique au profil correspondant à l'email Supabase
  useEffect(() => {
    if (sbEmail && !currentUserId) {
      const profile = state.profiles.find((p) => p.email.toLowerCase() === sbEmail.toLowerCase() && p.active);
      if (profile) setCurrentUserId(profile.id);
    }
  }, [sbEmail, state.profiles, currentUserId]);

  const apply = (result: { state: AppState; error?: string }, successMsg?: string): boolean => {
    if (result.error) { showToast(result.error); return false; }
    setState(result.state);
    if (successMsg) showToast(successMsg);
    return true;
  };

  const eventProducts = useMemo(
    () => state.products.filter((p) => p.eventId === currentEvent?.id && p.active),
    [state.products, currentEvent],
  );
  const eventCategories = state.categories.filter((c) => c.eventId === currentEvent?.id);
  const visibleProducts = eventProducts.filter((p) =>
    (categoryFilter === 'all' || p.categoryId === categoryFilter) &&
    p.name.toLowerCase().includes(search.toLowerCase()),
  );
  const cartLines: OrderLine[] = Object.entries(cart)
    .filter(([, qty]) => qty > 0)
    .map(([productId, quantity]) => {
      const p = state.products.find((x) => x.id === productId)!;
      return { productId, name: p.name, unitPriceCents: p.priceCents, quantity };
    })
    .filter((l) => l.name);
  const cartTotal = linesTotal(cartLines);
  const cartCount = cartLines.reduce((s, l) => s + l.quantity, 0);

  const pendingOrders = state.orders.filter((o) => {
    if (o.eventId !== currentEvent?.id || o.status !== 'pending') return false;
    if (isModerator) return true;
    if (o.sellerId === currentUserId) return true;
    // Commande client : visible par tous tant qu'elle n'est pas prise,
    // puis uniquement par le vendeur qui s'en occupe.
    if (o.source === 'client' && (!o.claimedBy || o.claimedBy === currentUserId)) return true;
    return false;
  });
  const sellerName = (id: string) => id === 'client' ? 'Client (QR code)' : state.profiles.find((p) => p.id === id)?.name || 'Vendeur inconnu';

  const addToCart = (p: Product) => {
    if (currentEvent?.status !== 'open') { showToast("L'événement n'est pas ouvert aux ventes."); return; }
    const inCart = cart[p.id] || 0;
    if (inCart + 1 > p.stock) { showToast(`Stock maximum atteint pour ${p.name} (${p.stock}).`); return; }
    setCart({ ...cart, [p.id]: inCart + 1 });
  };
  const setCartQty = (productId: string, qty: number) => {
    const next = { ...cart };
    if (qty <= 0) delete next[productId]; else next[productId] = qty;
    setCart(next);
  };

  const savePendingOrder = () => {
    if (!currentUser || !currentEvent) return;
    const result = createOrder(state, {
      eventId: currentEvent.id, tableNumber, sellerId: currentUser.id, sellerName: currentUser.name, lines: cartLines,
    });
    if (apply(result, `Commande ${result.order?.number} enregistrée en attente · ${eur(cartTotal)}`)) {
      setCart({}); setTableNumber(''); setCartOpenMobile(false);
    }
  };

  const checkoutDirect = (paymentMethod: string) => {
    if (!currentUser || !currentEvent) return;
    const created = createOrder(state, {
      eventId: currentEvent.id, tableNumber, sellerId: currentUser.id, sellerName: currentUser.name, lines: cartLines,
    });
    if (created.error || !created.order) { showToast(created.error || 'Erreur'); return; }
    const finalized = finalizeOrder(created.state, created.order.id, paymentMethod, currentUser.name);
    if (apply(finalized, `Vente ${created.order.number} finalisée · ${eur(cartTotal)} · ${paymentMethod}`)) {
      setCart({}); setTableNumber(''); setCartOpenMobile(false);
    }
  };

  const isClientMode = new URLSearchParams(window.location.search).get('client') === '1';
  if (isClientMode && currentEvent) {
    return (
      <ClientPage
        state={state}
        eventId={currentEvent.id}
        eventName={currentEvent.name}
        eventStatus={currentEvent.status}
        syncStatus={syncStatus}
        sellerName={sellerName}
        onSubmit={(lines, table, name) => {
          const result = createOrder(state, {
            eventId: currentEvent.id, tableNumber: table, sellerId: 'client',
            sellerName: name || 'Client', lines, customerName: name, source: 'client',
          });
          if (result.error) return { error: result.error };
          setState(result.state);
          return { order: result.order };
        }}
      />
    );
  }

  if (!currentUser) {
    return (
      <LoginScreen
        profiles={state.profiles.filter((p) => p.active)}
        onPick={(id) => setCurrentUserId(id)}
        sbConfig={sbConfig}
        sbEmail={sbEmail}
        onSbConfig={(cfg) => { saveSupabaseConfig(cfg); setSbConfig(cfg); }}
        showToast={showToast}
      />
    );
  }

  const tabs: { id: Tab; label: string; badge?: number }[] = [
    { id: 'caisse', label: 'Vendre' },
    { id: 'attente', label: 'À payer', badge: pendingOrders.length },
    { id: 'historique', label: 'Ventes' },
    ...(isModerator || currentUser.canViewStats ? [{ id: 'stats' as Tab, label: 'Chiffres' }] : []),
    ...(isModerator ? [
      { id: 'produits' as Tab, label: 'Produits' },
      { id: 'stock' as Tab, label: 'Stock' },
      { id: 'cloture' as Tab, label: 'Clôture' },
      { id: 'reglages' as Tab, label: 'Réglages' },
    ] : []),
  ];

  return (
    <div className="app">
      <header className="topbar">
        <div>
          <div className="brand">Caisse événementielle</div>
          <div className="event-line">
            {currentEvent?.name} ·{' '}
            <span className={`status status-${currentEvent?.status}`}>
              {currentEvent?.status === 'open' ? 'Ouvert' : currentEvent?.status === 'paused' ? 'Suspendu' : 'Clôturé'}
            </span>
          </div>
        </div>
        <div className="topbar-right">
          <span className={`sync sync-${syncStatus}`} title="État de synchronisation">
            {syncStatus === 'local' && 'Mode démo (cet appareil)'}
            {syncStatus === 'connecting' && 'Connexion…'}
            {syncStatus === 'synced' && '✓ Sauvegardé en ligne'}
            {syncStatus === 'pending' && 'Enregistrement…'}
            {syncStatus === 'error' && '⚠ Pas enregistré : vérifie internet'}
          </span>
          <span className="user-chip">{currentUser.name} ({isModerator ? 'Modérateur' : 'Vendeur'})</span>
          <button className="btn ghost" onClick={() => setCurrentUserId(null)}>Changer de compte</button>
        </div>
      </header>

      {syncStatus === 'local' && (
        <div className="banner">
          Mode démo : les ventes restent sur cet appareil et ne sont pas partagées avec les autres téléphones.
        </div>
      )}
      {currentEvent?.status === 'closed' && (
        <div className="banner warn">
          Cet événement est clôturé : les nouvelles ventes sont bloquées, toutes les données sont conservées.
          {isModerator && ' Tu peux le rouvrir depuis l\'onglet Clôture (« Continuer l\'événement »).'}
        </div>
      )}

      <nav className="tabs">
        {tabs.map((t) => (
          <button key={t.id} className={tab === t.id ? 'tab active' : 'tab'} onClick={() => setTab(t.id)}>
            {t.label}{t.badge ? <span className="badge">{t.badge}</span> : null}
          </button>
        ))}
      </nav>

      {isModerator && ['produits', 'stock', 'stats', 'cloture', 'reglages'].includes(tab) && (
        <div className="subtabs">
          {([['produits', 'Produits'], ['stock', 'Stock'], ['stats', 'Chiffres'], ['cloture', 'Fin de journée'], ['reglages', 'Réglages']] as [Tab, string][]).map(([id, label]) => (
            <button key={id} className={tab === id ? 'chip active' : 'chip'} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
      )}

      <main>
        {tab === 'caisse' && (
          <section className="caisse-layout">
            <div className="catalogue">
              <h2 className="simple-title">Que veux-tu vendre ?</h2>
              <p className="help-text">Touche un produit pour l'ajouter au panier, puis choisis « Payer maintenant » ou « Payer plus tard ».</p>
              <div className="toolbar">
                <input className="search" placeholder="Rechercher un produit…" value={search} onChange={(e) => setSearch(e.target.value)} />
                <div className="chips">
                  <button className={categoryFilter === 'all' ? 'chip active' : 'chip'} onClick={() => setCategoryFilter('all')}>Tout</button>
                  {eventCategories.map((c) => (
                    <button key={c.id} className={categoryFilter === c.id ? 'chip active' : 'chip'} onClick={() => setCategoryFilter(c.id)}>{c.name}</button>
                  ))}
                </div>
              </div>
              <div className="product-grid">
                {visibleProducts.map((p) => (
                  <button key={p.id} className="product-card" onClick={() => addToCart(p)} disabled={p.stock <= 0}>
                    <ProductImage product={p} />
                    <div className="product-body">
                      <div className="product-name">{p.name}</div>
                      <div className="product-desc">{p.description}</div>
                      <div className="product-meta">
                        <span className="price">{eur(p.priceCents)}</span>
                        <span className={p.stock <= 0 ? 'stock out' : p.stock <= p.lowThreshold ? 'stock low' : 'stock'}>
                          {p.stock <= 0 ? 'Rupture' : `Stock : ${p.stock}`}
                        </span>
                      </div>
                      {cart[p.id] ? <div className="in-cart">{cart[p.id]} dans le panier</div> : null}
                    </div>
                  </button>
                ))}
                {visibleProducts.length === 0 && <p className="empty">Aucun produit ne correspond.</p>}
              </div>
            </div>

            <aside className={`cart-panel ${cartOpenMobile ? 'open' : ''}`}>
              <h2>Panier du client</h2>
              <label className="field">Numéro de table (si besoin)
                <input value={tableNumber} onChange={(e) => setTableNumber(e.target.value)} placeholder="Ex. 12" inputMode="numeric" />
              </label>
              {cartLines.length === 0 && <p className="empty">Touche un produit pour l'ajouter.</p>}
              {cartLines.map((line) => (
                <div key={line.productId} className="cart-line">
                  <div className="cart-line-info">
                    <strong>{line.name}</strong>
                    <span>{eur(line.unitPriceCents)} × {line.quantity} = {eur(line.unitPriceCents * line.quantity)}</span>
                  </div>
                  <div className="qty-controls">
                    <button onClick={() => setCartQty(line.productId, line.quantity - 1)}>−</button>
                    <span>{line.quantity}</span>
                    <button onClick={() => {
                      const p = state.products.find((x) => x.id === line.productId);
                      if (p && line.quantity + 1 > p.stock) { showToast(`Stock maximum : ${p.stock}`); return; }
                      setCartQty(line.productId, line.quantity + 1);
                    }}>+</button>
                    <button className="danger-link" onClick={() => setCartQty(line.productId, 0)}>Retirer</button>
                  </div>
                </div>
              ))}
              <div className="cart-total"><span>Total</span><strong>{eur(cartTotal)}</strong></div>
              <button className="btn primary big" disabled={cartLines.length === 0} onClick={savePendingOrder}>
                Payer plus tard (mettre de côté)
              </button>
              <CheckoutButtons disabled={cartLines.length === 0} onCheckout={checkoutDirect} />
              {cartLines.length > 0 && (
                <button className="btn ghost" onClick={() => setCart({})}>Vider le panier</button>
              )}
            </aside>

            <button className="cart-bar" onClick={() => setCartOpenMobile(!cartOpenMobile)}>
              Panier · {cartCount} article(s) · {eur(cartTotal)} {cartOpenMobile ? '▼' : '▲'}
            </button>
          </section>
        )}

        {tab === 'attente' && (
          <PendingOrders
            orders={pendingOrders} sellerName={sellerName} isModerator={!!isModerator} currentUserId={currentUser.id}
            onClaim={(order) => apply(claimOrder(state, order.id, currentUser.id, currentUser.name),
              `C'est toi qui t'occupes de ${order.number} (table ${order.tableNumber}). Les autres vendeurs ne peuvent plus la prendre.`)}
            onFinalize={(order, method) => apply(finalizeOrder(state, order.id, method, currentUser.name), `${order.number} finalisée · ${eur(order.totalCents)} · ${method}`)}
            onCancel={(order) => setConfirmBox({
              title: 'Annuler cette commande ?',
              body: `${order.number} · table ${order.tableNumber} · ${eur(order.totalCents)}. Elle ne sera pas comptée comme une vente.`,
              action: () => apply(cancelOrder(state, order.id, currentUser.name), `${order.number} annulée`),
            })}
            onCorrect={(order, table, lines) => apply(correctPendingOrder(state, order.id, table, lines, currentUser.name), `${order.number} corrigée`)}
          />
        )}

        {tab === 'historique' && (
          <History
            state={state} eventId={currentEvent.id} isModerator={!!isModerator} currentUserId={currentUser.id}
            sellerName={sellerName}
            onRefund={(order, amountCents, reason, restock) =>
              apply(refundOrder(state, order.id, amountCents, reason, restock, currentUser.name), `Remboursement de ${eur(amountCents)} enregistré pour ${order.number}`)}
          />
        )}

        {tab === 'stats' && (
          <StatsView
            state={isModerator ? state : { ...state, orders: state.orders.filter((o) => o.sellerId === currentUser.id) }}
            eventId={currentEvent.id} sellerName={sellerName} isModerator={!!isModerator}
          />
        )}

        {tab === 'produits' && isModerator && (
          <ProductsAdmin state={state} eventId={currentEvent.id} setState={setState} showToast={showToast} setConfirmBox={setConfirmBox} />
        )}

        {tab === 'stock' && isModerator && (
          <StockAdmin
            state={state} eventId={currentEvent.id}
            onAdjust={(productId, delta, reason) => apply(adjustStock(state, productId, delta, reason, currentUser.name), 'Stock mis à jour')}
          />
        )}

        {tab === 'cloture' && isModerator && (
          <ClosureAdmin
            state={state} eventId={currentEvent.id} setState={setState} showToast={showToast} setConfirmBox={setConfirmBox}
            actorName={currentUser.name}
            onSetStatus={(status) => apply(setEventStatus(state, currentEvent.id, status, currentUser.name),
              status === 'closed' ? 'Événement clôturé. Données conservées.' :
              status === 'open' ? "Événement rouvert : les ventes reprennent, l'historique est intact." : 'Événement suspendu')}
          />
        )}

        {tab === 'reglages' && isModerator && (
          <SettingsAdmin
            state={state} setState={setState} showToast={showToast} setConfirmBox={setConfirmBox}
            sbConfig={sbConfig} sbEmail={sbEmail}
            onSbConfig={(cfg) => { saveSupabaseConfig(cfg); setSbConfig(cfg); }}
          />
        )}
      </main>

      <nav className="bottom-nav">
        <button className={tab === 'caisse' ? 'active' : ''} onClick={() => setTab('caisse')}>
          <span className="nav-icon">🛒</span>Vendre
        </button>
        <button className={tab === 'attente' ? 'active' : ''} onClick={() => setTab('attente')}>
          <span className="nav-icon">🧾</span>À payer{pendingOrders.length ? ` (${pendingOrders.length})` : ''}
        </button>
        <button className={tab === 'historique' ? 'active' : ''} onClick={() => setTab('historique')}>
          <span className="nav-icon">📋</span>Ventes
        </button>
        {isModerator ? (
          <button className={['produits', 'stock', 'stats', 'cloture', 'reglages'].includes(tab) ? 'active' : ''} onClick={() => setTab('produits')}>
            <span className="nav-icon">⚙️</span>Gérer
          </button>
        ) : currentUser.canViewStats ? (
          <button className={tab === 'stats' ? 'active' : ''} onClick={() => setTab('stats')}>
            <span className="nav-icon">📊</span>Chiffres
          </button>
        ) : null}
      </nav>

      {toast && <div className="toast">{toast}</div>}
      {confirmBox && (
        <div className="modal-backdrop" onClick={() => setConfirmBox(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>{confirmBox.title}</h3>
            <p>{confirmBox.body}</p>
            <div className="modal-actions">
              <button className="btn ghost" onClick={() => setConfirmBox(null)}>Retour</button>
              <button className="btn primary" onClick={() => { confirmBox.action(); setConfirmBox(null); }}>Confirmer</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function CheckoutButtons({ disabled, onCheckout }: { disabled: boolean; onCheckout: (method: string) => void }) {
  const [method, setMethod] = useState<string>(PAYMENT_METHODS[0]);
  return (
    <div className="checkout-box">
      <label className="field">Comment le client paie ?
        <select value={method} onChange={(e) => setMethod(e.target.value)}>
          {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
      </label>
      <button className="btn gold big" disabled={disabled} onClick={() => onCheckout(method)}>Payer maintenant</button>
    </div>
  );
}

function LoginScreen(props: {
  profiles: Profile[];
  onPick: (id: string) => void;
  sbConfig: SupabaseConfig | null;
  sbEmail: string | null;
  onSbConfig: (cfg: SupabaseConfig | null) => void;
  showToast: (m: string) => void;
}) {
  const [moderator, setModerator] = useState<Profile | null>(null);
  const [pin, setPin] = useState('');

  const pick = (profile: Profile) => {
    if (profile.role === 'moderator') { setModerator(profile); setPin(''); }
    else props.onPick(profile.id);
  };

  const checkPin = () => {
    if (!moderator) return;
    if (pin === (moderator.pin || '1234')) props.onPick(moderator.id);
    else props.showToast('Code incorrect. Réessaie.');
  };

  return (
    <div className="login-wrap">
      <div className="login-card">
        <h1>🧾 Caisse événementielle</h1>
        {props.sbConfig ? (
          <p className="muted">✓ Les ventes sont sauvegardées en ligne automatiquement, sur tous les téléphones.</p>
        ) : (
          <p className="muted">Mode démo : les ventes restent sur cet appareil.</p>
        )}
        {!moderator ? (
          <>
            <p><strong>Qui es-tu ?</strong> Touche ton nom pour commencer.</p>
            {props.profiles.map((profile) => (
              <button key={profile.id} className="account-btn" onClick={() => pick(profile)}>
                <strong>{profile.role === 'moderator' ? '⭐ ' : '🙂 '}{profile.name}</strong>
                <span>{profile.role === 'moderator' ? 'Je vois toutes les ventes et je gère tout' : 'Je vends et je vois mes ventes'}</span>
              </button>
            ))}
          </>
        ) : (
          <>
            <p><strong>Code du modérateur</strong></p>
            <p className="muted">Code par défaut : 1234 (modifiable dans Gérer → Réglages).</p>
            <label className="field">Ton code
              <input value={pin} onChange={(e) => setPin(e.target.value)} inputMode="numeric" type="password"
                placeholder="••••" autoFocus onKeyDown={(e) => e.key === 'Enter' && checkPin()} />
            </label>
            <button className="btn primary big" onClick={checkPin}>Entrer</button>
            <button className="btn ghost big" onClick={() => setModerator(null)}>Retour</button>
          </>
        )}
      </div>
    </div>
  );
}

function OrderLinesList({ order }: { order: Order }) {
  return (
    <ul className="order-lines">
      {order.lines.map((l) => (
        <li key={l.productId}><span>{l.quantity} × {l.name}</span><span>{eur(l.unitPriceCents * l.quantity)}</span></li>
      ))}
    </ul>
  );
}

function PendingOrders(props: {
  orders: Order[];
  sellerName: (id: string) => string;
  isModerator: boolean;
  currentUserId: string;
  onClaim: (order: Order) => void;
  onFinalize: (order: Order, method: string) => void;
  onCancel: (order: Order) => void;
  onCorrect: (order: Order, table: string, lines: OrderLine[]) => void;
}) {
  const [methods, setMethods] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<string | null>(null);
  const [editTable, setEditTable] = useState('');
  const [editLines, setEditLines] = useState<OrderLine[]>([]);

  if (props.orders.length === 0) return <p className="empty">Aucune commande à payer pour le moment. Les commandes envoyées par les clients avec le QR code apparaîtront ici.</p>;
  return (
    <section className="cards-list">
      {props.orders.map((order) => (
        <article key={order.id} className="card">
          <div className="card-head">
            <strong>{order.number}</strong>
            <span>
              {order.source === 'client'
                ? <>📱 <strong>Commande client</strong>{order.customerName ? ` · ${order.customerName}` : ''} · Table {order.tableNumber}</>
                : <>Table {order.tableNumber} · {props.sellerName(order.sellerId)}</>}
              {' '}· {fmtDate(order.createdAt)}
            </span>
            <strong className="price">{eur(order.totalCents)}</strong>
          </div>
          <OrderLinesList order={order} />
          {order.source === 'client' && !order.claimedBy && (
            <button className="btn gold big" onClick={() => props.onClaim(order)}>
              🙋 Je m'en occupe (premier arrivé, premier servi)
            </button>
          )}
          {order.source === 'client' && order.claimedBy && (
            <p className="muted">
              {order.claimedBy === props.currentUserId
                ? '✅ C\'est toi qui t\'en occupes : va à la table pour le paiement, puis finalise ici.'
                : `🙂 Prise en charge par ${props.sellerName(order.claimedBy)}`}
            </p>
          )}
          {editing === order.id ? (
            <div className="edit-box">
              <label className="field">Table<input value={editTable} onChange={(e) => setEditTable(e.target.value)} /></label>
              {editLines.map((line, i) => (
                <div key={line.productId} className="cart-line">
                  <span>{line.name}</span>
                  <div className="qty-controls">
                    <button onClick={() => setEditLines(editLines.map((l, j) => j === i ? { ...l, quantity: Math.max(0, l.quantity - 1) } : l))}>−</button>
                    <span>{line.quantity}</span>
                    <button onClick={() => setEditLines(editLines.map((l, j) => j === i ? { ...l, quantity: l.quantity + 1 } : l))}>+</button>
                  </div>
                </div>
              ))}
              <div className="row-actions">
                <button className="btn primary" onClick={() => { props.onCorrect(order, editTable, editLines.filter((l) => l.quantity > 0)); setEditing(null); }}>Enregistrer la correction</button>
                <button className="btn ghost" onClick={() => setEditing(null)}>Retour</button>
              </div>
            </div>
          ) : (order.source === 'client' && !order.claimedBy) ? null : (
            <div className="row-actions">
              <select value={methods[order.id] || PAYMENT_METHODS[0]} onChange={(e) => setMethods({ ...methods, [order.id]: e.target.value })}>
                {PAYMENT_METHODS.map((m) => <option key={m} value={m}>{m}</option>)}
              </select>
              <button className="btn gold" onClick={() => props.onFinalize(order, methods[order.id] || PAYMENT_METHODS[0])}>Finaliser (payé)</button>
              <button className="btn" onClick={() => { setEditing(order.id); setEditTable(order.tableNumber); setEditLines(order.lines); }}>Modifier</button>
              <button className="btn danger" onClick={() => props.onCancel(order)}>Annuler</button>
            </div>
          )}
        </article>
      ))}
    </section>
  );
}

function History(props: {
  state: AppState; eventId: string; isModerator: boolean; currentUserId: string;
  sellerName: (id: string) => string;
  onRefund: (order: Order, amountCents: number, reason: string, restock: boolean) => void;
}) {
  const [query, setQuery] = useState('');
  const [refundFor, setRefundFor] = useState<Order | null>(null);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState('');
  const [restock, setRestock] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const orders = props.state.orders.filter((o) => {
    if (o.eventId !== props.eventId) return false;
    if (!props.isModerator && o.sellerId !== props.currentUserId) return false;
    const q = query.toLowerCase();
    if (!q) return true;
    return o.number.toLowerCase().includes(q) || o.tableNumber.toLowerCase().includes(q) ||
      props.sellerName(o.sellerId).toLowerCase().includes(q) ||
      o.lines.some((l) => l.name.toLowerCase().includes(q)) ||
      fmtDate(o.createdAt).includes(q);
  });

  return (
    <section>
      <input className="search" placeholder="Rechercher : n° commande, table, produit, vendeur, date…" value={query} onChange={(e) => setQuery(e.target.value)} />
      <div className="cards-list" style={{ marginTop: 14 }}>
        {orders.map((order) => {
          const refunded = refundedFor(props.state, order.id);
          return (
            <article key={order.id} className="card">
              <div className="card-head">
                <strong>{order.number}</strong>
                <span>Table {order.tableNumber} · {props.sellerName(order.sellerId)} · {fmtDate(order.createdAt)}</span>
                <span className={`status status-${order.status}`}>
                  {order.status === 'finalized' ? `Finalisée · ${order.paymentMethod}` : order.status === 'pending' ? 'En attente' : 'Annulée'}
                </span>
                <strong className="price">{eur(order.totalCents)}{refunded > 0 ? ` (− ${eur(refunded)} remboursé)` : ''}</strong>
              </div>
              <OrderLinesList order={order} />
              <div className="row-actions">
                <button className="btn ghost" onClick={() => setOpenId(openId === order.id ? null : order.id)}>
                  {openId === order.id ? 'Masquer la trace' : 'Voir la trace (avant / après)'}
                </button>
                {props.isModerator && order.status === 'finalized' && refunded < order.totalCents && (
                  <button className="btn" onClick={() => { setRefundFor(order); setAmount(((order.totalCents - refunded) / 100).toFixed(2)); }}>
                    Rembourser
                  </button>
                )}
              </div>
              {openId === order.id && (
                <ul className="trace">
                  {order.history.map((h, i) => <li key={i}>{fmtDate(h.at)} · {h.actor} · <strong>{h.action}</strong> — {h.details}</li>)}
                </ul>
              )}
            </article>
          );
        })}
        {orders.length === 0 && <p className="empty">Aucune commande trouvée.</p>}
      </div>

      {refundFor && (
        <div className="modal-backdrop" onClick={() => setRefundFor(null)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <h3>Remboursement — {refundFor.number}</h3>
            <p className="muted">Vente de {eur(refundFor.totalCents)}, déjà remboursé {eur(refundedFor(props.state, refundFor.id))}. La vente d'origine n'est jamais supprimée.</p>
            <label className="field">Montant à rembourser (€)<input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" /></label>
            <label className="field">Motif<input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Ex. produit retourné, erreur de quantité…" /></label>
            <label className="check"><input type="checkbox" checked={restock} onChange={(e) => setRestock(e.target.checked)} /> Réintégrer les produits au stock</label>
            <div className="modal-actions">
              <button className="btn ghost" onClick={() => setRefundFor(null)}>Retour</button>
              <button className="btn primary" onClick={() => {
                props.onRefund(refundFor, Math.round(parseFloat(amount.replace(',', '.')) * 100) || 0, reason, restock);
                setRefundFor(null);
              }}>Confirmer le remboursement</button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function StatsView(props: { state: AppState; eventId: string; sellerName: (id: string) => string; isModerator: boolean }) {
  const stats = computeStats(props.state, props.eventId);
  const exportSales = () => {
    const rows: (string | number)[][] = [['Numéro', 'Date', 'Table', 'Vendeur', 'Statut', 'Paiement', 'Total (€)', 'Remboursé (€)', 'Produits']];
    for (const o of props.state.orders.filter((x) => x.eventId === props.eventId)) {
      rows.push([o.number, fmtDate(o.createdAt), o.tableNumber, props.sellerName(o.sellerId), o.status, o.paymentMethod || '',
        (o.totalCents / 100).toFixed(2), (refundedFor(props.state, o.id) / 100).toFixed(2),
        o.lines.map((l) => `${l.quantity}× ${l.name}`).join(', ')]);
    }
    download('ventes.csv', toCsv(rows));
  };
  const exportRefunds = () => {
    const rows: (string | number)[][] = [['Date', 'Commande', 'Montant (€)', 'Motif', 'Par', 'Stock réintégré']];
    for (const r of props.state.refunds.filter((x) => x.eventId === props.eventId)) {
      const order = props.state.orders.find((o) => o.id === r.orderId);
      rows.push([fmtDate(r.createdAt), order?.number || '', (r.amountCents / 100).toFixed(2), r.reason, r.createdBy, r.restocked ? 'oui' : 'non']);
    }
    download('remboursements.csv', toCsv(rows));
  };
  const exportMovements = () => {
    const rows: (string | number)[][] = [['Date', 'Produit', 'Variation', 'Motif', 'Par']];
    for (const m of props.state.movements.filter((x) => x.eventId === props.eventId)) {
      rows.push([fmtDate(m.createdAt), m.productName, m.delta, m.reason, m.createdBy]);
    }
    download('mouvements-stock.csv', toCsv(rows));
  };

  return (
    <section>
      <div className="stat-grid">
        <div className="stat-card"><span>CA brut</span><strong>{eur(stats.grossCents)}</strong></div>
        <div className="stat-card"><span>Remboursements</span><strong>− {eur(stats.refundsCents)}</strong></div>
        <div className="stat-card highlight"><span>CA net</span><strong>{eur(stats.netCents)}</strong></div>
        <div className="stat-card"><span>Ventes finalisées</span><strong>{stats.finalizedCount}</strong></div>
        <div className="stat-card"><span>En attente / annulées</span><strong>{stats.pendingCount} / {stats.cancelledCount}</strong></div>
        <div className="stat-card"><span>Produits vendus</span><strong>{stats.itemsSold}</strong></div>
        <div className="stat-card"><span>Panier moyen</span><strong>{eur(stats.averageBasketCents)}</strong></div>
      </div>

      <div className="two-cols">
        <div className="card"><h3>Par moyen de paiement (net)</h3>
          {Object.entries(stats.byPayment).map(([k, v]) => <div key={k} className="kv"><span>{k}</span><strong>{eur(v)}</strong></div>)}
          {Object.keys(stats.byPayment).length === 0 && <p className="empty">Aucune vente finalisée.</p>}
        </div>
        <div className="card"><h3>Meilleures ventes</h3>
          {stats.byProduct.slice(0, 8).map((p) => <div key={p.name} className="kv"><span>{p.name} × {p.quantity}</span><strong>{eur(p.amountCents)}</strong></div>)}
          {stats.byProduct.length === 0 && <p className="empty">Aucune vente finalisée.</p>}
        </div>
        <div className="card"><h3>Par catégorie</h3>
          {stats.byCategory.map((c) => <div key={c.name} className="kv"><span>{c.name}</span><strong>{eur(c.amountCents)}</strong></div>)}
        </div>
        {props.isModerator && (
          <div className="card"><h3>Par vendeur (net)</h3>
            {stats.bySeller.map((s) => <div key={s.sellerId} className="kv"><span>{props.sellerName(s.sellerId)} · {s.count} vente(s)</span><strong>{eur(s.netCents)}</strong></div>)}
            {stats.bySeller.length === 0 && <p className="empty">Aucune vente finalisée.</p>}
          </div>
        )}
      </div>

      <div className="row-actions" style={{ marginTop: 16 }}>
        <button className="btn" onClick={exportSales}>Exporter les ventes (CSV)</button>
        <button className="btn" onClick={exportRefunds}>Exporter les remboursements (CSV)</button>
        <button className="btn" onClick={exportMovements}>Exporter les mouvements de stock (CSV)</button>
      </div>
    </section>
  );
}

type ConfirmSetter = (c: { title: string; body: string; action: () => void } | null) => void;

function ProductsAdmin(props: {
  state: AppState; eventId: string;
  setState: (s: AppState) => void; showToast: (m: string) => void; setConfirmBox: ConfirmSetter;
}) {
  const categories = props.state.categories.filter((c) => c.eventId === props.eventId);
  const products = props.state.products.filter((p) => p.eventId === props.eventId);
  const [editing, setEditing] = useState<Product | null>(null);
  const [newCategory, setNewCategory] = useState('');
  const blank: Product = {
    id: '', eventId: props.eventId, categoryId: categories[0]?.id || '', name: '', description: '',
    priceCents: 0, imageUrl: '', stock: 0, lowThreshold: 5, active: true,
  };
  const [form, setForm] = useState<Product>(blank);

  const save = () => {
    if (!form.name.trim()) { props.showToast('Donne un nom au produit.'); return; }
    const next = JSON.parse(JSON.stringify(props.state)) as AppState;
    if (editing) {
      const idx = next.products.findIndex((p) => p.id === editing.id);
      next.products[idx] = { ...form, id: editing.id };
      props.showToast(`Produit « ${form.name} » modifié.`);
    } else {
      next.products.push({ ...form, id: uid() });
      props.showToast(`Produit « ${form.name} » ajouté.`);
    }
    props.setState(next);
    setEditing(null); setForm(blank);
  };

  const onPhoto = (file: File | undefined) => {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => setForm({ ...form, imageUrl: String(reader.result) });
    reader.readAsDataURL(file);
  };

  return (
    <section className="two-cols">
      <div className="card">
        <h3>{editing ? `Modifier « ${editing.name} »` : '➕ Ajouter un produit'}</h3>
        <p className="muted small">Nom, prix, stock : c'est tout ce qu'il faut. La photo est optionnelle.</p>
        <label className="field">Nom<input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
        <label className="field">Description<input value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} /></label>
        <label className="field">Catégorie
          <select value={form.categoryId} onChange={(e) => setForm({ ...form, categoryId: e.target.value })}>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <div className="form-row">
          <label className="field">Prix (€)<input inputMode="decimal" value={(form.priceCents / 100).toString()} onChange={(e) => setForm({ ...form, priceCents: Math.round((parseFloat(e.target.value.replace(',', '.')) || 0) * 100) })} /></label>
          <label className="field">Stock initial<input inputMode="numeric" value={form.stock} onChange={(e) => setForm({ ...form, stock: parseInt(e.target.value) || 0 })} /></label>
          <label className="field">Alerte stock faible<input inputMode="numeric" value={form.lowThreshold} onChange={(e) => setForm({ ...form, lowThreshold: parseInt(e.target.value) || 0 })} /></label>
        </div>
        <label className="field">Photo (URL)<input value={form.imageUrl.startsWith('data:') ? '' : form.imageUrl} onChange={(e) => setForm({ ...form, imageUrl: e.target.value })} placeholder="https://…" /></label>
        <label className="field">…ou photo depuis l'appareil<input type="file" accept="image/*" onChange={(e) => onPhoto(e.target.files?.[0])} /></label>
        <label className="check"><input type="checkbox" checked={form.active} onChange={(e) => setForm({ ...form, active: e.target.checked })} /> Produit visible à la caisse</label>
        <div className="row-actions">
          <button className="btn primary" onClick={save}>{editing ? 'Enregistrer' : 'Ajouter le produit'}</button>
          {editing && <button className="btn ghost" onClick={() => { setEditing(null); setForm(blank); }}>Annuler</button>}
        </div>
        <hr />
        <h3>Nouvelle catégorie</h3>
        <div className="form-row">
          <input value={newCategory} onChange={(e) => setNewCategory(e.target.value)} placeholder="Ex. Snacks" />
          <button className="btn" onClick={() => {
            if (!newCategory.trim()) return;
            const next = JSON.parse(JSON.stringify(props.state)) as AppState;
            next.categories.push({ id: uid(), eventId: props.eventId, name: newCategory.trim() });
            props.setState(next); setNewCategory('');
            props.showToast('Catégorie ajoutée.');
          }}>Ajouter</button>
        </div>
      </div>

      <div className="cards-list">
        {products.map((p) => (
          <article key={p.id} className="card product-admin">
            <ProductImage product={p} />
            <div className="grow">
              <strong>{p.name}</strong> · {eur(p.priceCents)} · stock {p.stock}
              <div className="muted small">{categories.find((c) => c.id === p.categoryId)?.name} · {p.description}{p.active ? '' : ' · masqué'}</div>
            </div>
            <button className="btn" onClick={() => { setEditing(p); setForm(p); }}>Modifier</button>
            <button className="btn danger" onClick={() => props.setConfirmBox({
              title: `Supprimer « ${p.name} » ?`,
              body: 'Les anciennes commandes garderont le nom et le prix vendus. Cette suppression ne touche pas aux ventes passées.',
              action: () => {
                const next = JSON.parse(JSON.stringify(props.state)) as AppState;
                next.products = next.products.filter((x) => x.id !== p.id);
                props.setState(next);
                props.showToast('Produit supprimé.');
              },
            })}>Supprimer</button>
          </article>
        ))}
      </div>
    </section>
  );
}

function StockAdmin(props: {
  state: AppState; eventId: string;
  onAdjust: (productId: string, delta: number, reason: string) => void;
}) {
  const products = props.state.products.filter((p) => p.eventId === props.eventId);
  const movements = props.state.movements.filter((m) => m.eventId === props.eventId);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});

  return (
    <section>
      <div className="cards-list">
        {products.map((p) => (
          <article key={p.id} className="card">
            <div className="card-head">
              <strong>{p.name}</strong>
              <span className={p.stock <= 0 ? 'stock out' : p.stock <= p.lowThreshold ? 'stock low' : 'stock'}>
                {p.stock <= 0 ? 'RUPTURE' : p.stock <= p.lowThreshold ? `Stock faible : ${p.stock}` : `Stock : ${p.stock}`}
              </span>
            </div>
            <div className="form-row">
              <input inputMode="numeric" placeholder="Quantité (+ / −)" value={amounts[p.id] || ''} onChange={(e) => setAmounts({ ...amounts, [p.id]: e.target.value })} />
              <input placeholder="Motif (ex. réapprovisionnement, casse…)" value={reasons[p.id] || ''} onChange={(e) => setReasons({ ...reasons, [p.id]: e.target.value })} />
              <button className="btn primary" onClick={() => props.onAdjust(p.id, parseInt(amounts[p.id]) || 0, reasons[p.id] || '')}>Appliquer</button>
            </div>
          </article>
        ))}
      </div>
      <div className="card" style={{ marginTop: 16 }}>
        <h3>Historique des mouvements de stock</h3>
        {movements.slice(0, 50).map((m) => (
          <div key={m.id} className="kv">
            <span>{fmtDate(m.createdAt)} · {m.productName} · {m.reason} · par {m.createdBy}</span>
            <strong className={m.delta >= 0 ? 'positive' : 'negative'}>{m.delta > 0 ? '+' : ''}{m.delta}</strong>
          </div>
        ))}
        {movements.length === 0 && <p className="empty">Aucun mouvement pour le moment.</p>}
      </div>
    </section>
  );
}

function ClosureAdmin(props: {
  state: AppState; eventId: string; actorName: string;
  setState: (s: AppState) => void; showToast: (m: string) => void; setConfirmBox: ConfirmSetter;
  onSetStatus: (status: 'open' | 'paused' | 'closed') => void;
}) {
  const stats = computeStats(props.state, props.eventId);
  const ev = props.state.events.find((e) => e.id === props.eventId)!;
  const expectedCash = stats.byPayment['Espèces'] || 0;
  const [counted, setCounted] = useState('');
  const countedCents = Math.round((parseFloat(counted.replace(',', '.')) || 0) * 100);
  const [newEventName, setNewEventName] = useState('');
  const [copyCatalog, setCopyCatalog] = useState(true);

  const saveClosure = () => {
    const next = JSON.parse(JSON.stringify(props.state)) as AppState;
    next.closures.unshift({
      id: uid(), eventId: props.eventId, expectedCashCents: expectedCash, countedCashCents: countedCents,
      differenceCents: countedCents - expectedCash, netCents: stats.netCents,
      createdBy: props.actorName, createdAt: new Date().toISOString(),
    });
    next.audit.unshift({
      id: uid(), eventId: props.eventId, actor: props.actorName, action: 'Clôture de caisse enregistrée',
      details: `Espèces théoriques ${eur(expectedCash)}, comptées ${eur(countedCents)}, écart ${eur(countedCents - expectedCash)}`,
      createdAt: new Date().toISOString(),
    });
    props.setState(next);
    props.showToast('Rapport de clôture enregistré.');
  };

  const exportReport = () => {
    const rows: (string | number)[][] = [
      ['Rapport de clôture', ev.name], ['Date', fmtDate(new Date().toISOString())],
      ['CA brut (€)', (stats.grossCents / 100).toFixed(2)],
      ['Remboursements (€)', (stats.refundsCents / 100).toFixed(2)],
      ['CA net (€)', (stats.netCents / 100).toFixed(2)],
      ['Ventes finalisées', stats.finalizedCount],
      ...Object.entries(stats.byPayment).map(([k, v]) => [`Encaissé ${k} (€)`, (v / 100).toFixed(2)]),
      ['Espèces théoriques (€)', (expectedCash / 100).toFixed(2)],
      ['Espèces comptées (€)', (countedCents / 100).toFixed(2)],
      ['Écart (€)', ((countedCents - expectedCash) / 100).toFixed(2)],
    ];
    download('rapport-cloture.csv', toCsv(rows));
  };

  const createNewEvent = () => {
    if (!newEventName.trim()) { props.showToast("Donne un nom au nouvel événement."); return; }
    const next = JSON.parse(JSON.stringify(props.state)) as AppState;
    const newId = uid();
    next.events.push({ id: newId, name: newEventName.trim(), status: 'open', createdAt: new Date().toISOString(), closedAt: null });
    if (copyCatalog) {
      const catMap = new Map<string, string>();
      for (const c of next.categories.filter((x) => x.eventId === props.eventId)) {
        const id = uid(); catMap.set(c.id, id);
        next.categories.push({ id, eventId: newId, name: c.name });
      }
      for (const p of next.products.filter((x) => x.eventId === props.eventId)) {
        next.products.push({ ...p, id: uid(), eventId: newId, categoryId: catMap.get(p.categoryId) || '' });
      }
    }
    next.currentEventId = newId;
    props.setState(next);
    setNewEventName('');
    props.showToast(`Nouvel événement « ${newEventName} » créé. Les archives précédentes sont conservées.`);
  };

  return (
    <section className="two-cols">
      <div className="card">
        <h3>Clôture de caisse</h3>
        {Object.entries(stats.byPayment).map(([k, v]) => <div key={k} className="kv"><span>Encaissé · {k}</span><strong>{eur(v)}</strong></div>)}
        <div className="kv"><span>Remboursements</span><strong>− {eur(stats.refundsCents)}</strong></div>
        <div className="kv"><span>Chiffre d'affaires net</span><strong>{eur(stats.netCents)}</strong></div>
        <div className="kv"><span>Espèces théoriques en caisse</span><strong>{eur(expectedCash)}</strong></div>
        <label className="field">Espèces réellement comptées (€)
          <input inputMode="decimal" value={counted} onChange={(e) => setCounted(e.target.value)} placeholder="0,00" />
        </label>
        <div className="kv"><span>Écart</span><strong className={countedCents - expectedCash === 0 ? 'positive' : 'negative'}>{eur(countedCents - expectedCash)}</strong></div>
        <div className="row-actions">
          <button className="btn primary" onClick={saveClosure}>Enregistrer le rapport</button>
          <button className="btn" onClick={exportReport}>Exporter (CSV)</button>
        </div>
        {props.state.closures.filter((c) => c.eventId === props.eventId).map((c) => (
          <div key={c.id} className="kv">
            <span>{fmtDate(c.createdAt)} · par {c.createdBy}</span>
            <span>théorique {eur(c.expectedCashCents)} · compté {eur(c.countedCashCents)} · écart {eur(c.differenceCents)}</span>
          </div>
        ))}
      </div>

      <div className="card">
        <h3>Événement : {ev.name}</h3>
        <p className="muted">
          {stats.finalizedCount} vente(s) finalisée(s) · CA net {eur(stats.netCents)} · {stats.pendingCount} commande(s) encore en attente.
          {ev.closedAt ? ` Clôturé le ${fmtDate(ev.closedAt)}.` : ''}
        </p>
        {ev.status === 'open' && (
          <div className="row-actions">
            <button className="btn" onClick={() => props.onSetStatus('paused')}>Suspendre les ventes</button>
            <button className="btn danger big" onClick={() => props.setConfirmBox({
              title: "Fin de l'événement ?",
              body: `${stats.finalizedCount} vente(s), CA net ${eur(stats.netCents)}${stats.pendingCount ? `, ATTENTION : ${stats.pendingCount} commande(s) encore en attente non finalisée(s)` : ''}. Les nouvelles ventes seront bloquées, mais rien ne sera supprimé et tu pourras rouvrir avec « Continuer l'événement ».`,
              action: () => props.onSetStatus('closed'),
            })}>Fin de l'événement</button>
          </div>
        )}
        {ev.status === 'paused' && (
          <div className="row-actions">
            <button className="btn gold big" onClick={() => props.onSetStatus('open')}>Reprendre les ventes</button>
            <button className="btn danger" onClick={() => props.setConfirmBox({
              title: "Fin de l'événement ?",
              body: `CA net ${eur(stats.netCents)}, ${stats.pendingCount} commande(s) en attente. Rien ne sera supprimé.`,
              action: () => props.onSetStatus('closed'),
            })}>Fin de l'événement</button>
          </div>
        )}
        {ev.status === 'closed' && (
          <button className="btn gold big" onClick={() => props.setConfirmBox({
            title: "Continuer l'événement ?",
            body: "L'événement sera rouvert : toutes les ventes précédentes sont conservées et les commandes reprennent normalement. L'opération sera journalisée.",
            action: () => props.onSetStatus('open'),
          })}>Continuer l'événement (rouvrir)</button>
        )}
        <hr />
        <h3>Événements et archives</h3>
        {props.state.events.map((e) => (
          <div key={e.id} className="kv">
            <span>{e.name} · {e.status === 'open' ? 'ouvert' : e.status === 'paused' ? 'suspendu' : 'clôturé'}</span>
            {e.id !== props.eventId && (
              <button className="btn ghost" onClick={() => {
                const next = JSON.parse(JSON.stringify(props.state)) as AppState;
                next.currentEventId = e.id;
                props.setState(next);
              }}>Ouvrir</button>
            )}
          </div>
        ))}
        <label className="field">Nom du nouvel événement<input value={newEventName} onChange={(e) => setNewEventName(e.target.value)} placeholder="Ex. Fête du village 2027" /></label>
        <label className="check"><input type="checkbox" checked={copyCatalog} onChange={(e) => setCopyCatalog(e.target.checked)} /> Copier le catalogue (produits, prix, stocks actuels)</label>
        <button className="btn primary" onClick={createNewEvent}>Créer un nouvel événement</button>
      </div>
    </section>
  );
}

function SettingsAdmin(props: {
  state: AppState; setState: (s: AppState) => void; showToast: (m: string) => void; setConfirmBox: ConfirmSetter;
  sbConfig: SupabaseConfig | null; sbEmail: string | null;
  onSbConfig: (cfg: SupabaseConfig | null) => void;
}) {
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'moderator' | 'seller'>('seller');
  const [canStats, setCanStats] = useState(true);
  const [url, setUrl] = useState(props.sbConfig?.url || '');
  const [anonKey, setAnonKey] = useState(props.sbConfig?.anonKey || '');

  const addProfile = () => {
    if (!name.trim() || !email.trim()) { props.showToast('Nom et email obligatoires.'); return; }
    const next = JSON.parse(JSON.stringify(props.state)) as AppState;
    next.profiles.push({ id: uid(), name: name.trim(), email: email.trim().toLowerCase(), role, canViewStats: canStats, active: true });
    props.setState(next);
    setName(''); setEmail('');
    props.showToast(`Compte ${name} créé. En mode Supabase, crée aussi cet utilisateur dans Supabase Auth avec le même email.`);
  };

  const toggleProfile = (id: string, patch: Partial<Profile>) => {
    const next = JSON.parse(JSON.stringify(props.state)) as AppState;
    const p = next.profiles.find((x) => x.id === id);
    if (p) Object.assign(p, patch);
    props.setState(next);
  };

  const importBackup = (file: File | undefined) => {
    if (!file) return;
    file.text().then((text) => {
      try {
        const parsed = JSON.parse(text) as AppState;
        if (!parsed.events || !parsed.products) throw new Error('format');
        props.setState(parsed);
        props.showToast('Sauvegarde restaurée.');
      } catch { props.showToast('Fichier de sauvegarde invalide.'); }
    });
  };

  return (
    <section className="two-cols">
      <div className="card">
        <h3>Qui peut vendre ?</h3>
        <p className="muted small">Renomme les vendeurs avec leurs vrais prénoms : ils toucheront leur nom à l'ouverture de l'application. Le code du modérateur protège l'accès à la gestion.</p>
        <label className="field">Code du modérateur (4 chiffres ou plus)
          <input inputMode="numeric" defaultValue={props.state.profiles.find((x) => x.role === 'moderator')?.pin || '1234'}
            onBlur={(e) => {
              const value = e.target.value.trim();
              if (value.length < 4) { props.showToast('Le code doit faire au moins 4 chiffres.'); return; }
              const next = JSON.parse(JSON.stringify(props.state)) as AppState;
              next.profiles.forEach((x) => { if (x.role === 'moderator') x.pin = value; });
              props.setState(next);
              props.showToast('Code du modérateur mis à jour.');
            }} />
        </label>
        {props.state.profiles.map((p) => (
          <div key={p.id} className="kv wrap">
            <span><strong>{p.name}</strong> · {p.email} · {p.role === 'moderator' ? 'Modérateur' : 'Vendeur'}{p.active ? '' : ' · désactivé'}</span>
            <span className="row-actions">
              <label className="check small"><input type="checkbox" checked={p.canViewStats} onChange={(e) => toggleProfile(p.id, { canViewStats: e.target.checked })} /> stats</label>
              <button className="btn ghost" onClick={() => {
                const name = window.prompt('Nouveau nom affiché :', p.name);
                if (name && name.trim()) toggleProfile(p.id, { name: name.trim() });
              }}>Renommer</button>
              <button className="btn ghost" onClick={() => toggleProfile(p.id, { active: !p.active })}>{p.active ? 'Désactiver' : 'Réactiver'}</button>
            </span>
          </div>
        ))}
        <hr />
        <label className="field">Nom<input value={name} onChange={(e) => setName(e.target.value)} /></label>
        <label className="field">Email<input value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label className="field">Rôle
          <select value={role} onChange={(e) => setRole(e.target.value as 'moderator' | 'seller')}>
            <option value="seller">Vendeur</option>
            <option value="moderator">Modérateur</option>
          </select>
        </label>
        <label className="check"><input type="checkbox" checked={canStats} onChange={(e) => setCanStats(e.target.checked)} /> Peut voir ses statistiques</label>
        <button className="btn primary" onClick={addProfile}>Créer le compte</button>
      </div>

      <div>
        <div className="card">
          <h3>Synchronisation Supabase (plusieurs appareils)</h3>
          <p className="muted small">
            {props.sbEmail ? `Connecté : ${props.sbEmail}` : 'Non connecté à Supabase sur cet appareil.'}
            {' '}Crée un projet gratuit sur supabase.com, exécute le fichier <code>supabase/schema.sql</code> du dépôt dans le SQL Editor,
            crée les utilisateurs dans Authentication, puis colle ici l'URL du projet et la clé publique « anon ».
            Chaque vendeur fait la même chose sur son téléphone et se connecte avec son email.
          </p>
          <label className="field">URL du projet<input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://xxxx.supabase.co" /></label>
          <label className="field">Clé publique « anon »<input value={anonKey} onChange={(e) => setAnonKey(e.target.value)} /></label>
          <div className="row-actions">
            <button className="btn gold" onClick={() => { props.onSbConfig({ url: url.trim(), anonKey: anonKey.trim() }); props.showToast('Configuration enregistrée. Déconnecte-toi puis connecte-toi avec ton email Supabase.'); }}>Enregistrer</button>
            {props.sbConfig && <button className="btn ghost" onClick={() => props.onSbConfig(null)}>Retirer la configuration</button>}
            {props.sbEmail && props.sbConfig && (
              <button className="btn ghost" onClick={async () => { await getSupabase(props.sbConfig!).auth.signOut(); props.showToast('Session Supabase fermée.'); }}>Fermer la session Supabase</button>
            )}
          </div>
        </div>

        <div className="card" style={{ marginTop: 16 }}>
          <h3>Sauvegarde et restauration</h3>
          <div className="row-actions">
            <button className="btn" onClick={() => download('sauvegarde-caisse.json', JSON.stringify(props.state, null, 2), 'application/json')}>Télécharger une sauvegarde (JSON)</button>
            <label className="btn file-btn">Restaurer une sauvegarde
              <input type="file" accept="application/json" hidden onChange={(e) => importBackup(e.target.files?.[0])} />
            </label>
            <button className="btn danger" onClick={() => props.setConfirmBox({
              title: 'Réinitialiser la démonstration ?',
              body: 'Toutes les données locales seront remplacées par les produits de démonstration. Télécharge une sauvegarde avant si besoin.',
              action: () => { props.setState(seedState()); props.showToast('Démonstration réinitialisée.'); },
            })}>Réinitialiser la démo</button>
          </div>
        </div>

        <div className="card" style={{ marginTop: 16 }}>
          <h3>Journal d'audit</h3>
          {props.state.audit.slice(0, 40).map((a) => (
            <div key={a.id} className="kv"><span>{fmtDate(a.createdAt)} · {a.actor} · <strong>{a.action}</strong> — {a.details}</span></div>
          ))}
          {props.state.audit.length === 0 && <p className="empty">Aucune opération journalisée pour le moment.</p>}
        </div>
      </div>
    </section>
  );
}

/** Page client ouverte par le QR code des tables : commander sans compte, sans accès au reste. */
function ClientPage(props: {
  state: AppState;
  eventId: string;
  eventName: string;
  eventStatus: string;
  syncStatus: SyncStatus;
  sellerName: (id: string) => string;
  onSubmit: (lines: OrderLine[], table: string, name: string) => { order?: Order; error?: string };
}) {
  const [cart, setCart] = useState<Record<string, number>>({});
  const [table, setTable] = useState('');
  const [name, setName] = useState('');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [message, setMessage] = useState<string | null>(null);
  const [lastOrderId, setLastOrderId] = useState<string | null>(() => localStorage.getItem('caisse-client-order'));

  const products = props.state.products.filter((p) => p.eventId === props.eventId && p.active);
  const categories = props.state.categories.filter((c) => c.eventId === props.eventId);
  const visible = products.filter((p) => categoryFilter === 'all' || p.categoryId === categoryFilter);
  const lines: OrderLine[] = Object.entries(cart)
    .filter(([, qty]) => qty > 0)
    .map(([productId, quantity]) => {
      const p = products.find((x) => x.id === productId)!;
      return { productId, name: p?.name || '', unitPriceCents: p?.priceCents || 0, quantity };
    })
    .filter((l) => l.name);
  const total = linesTotal(lines);
  const count = lines.reduce((s, l) => s + l.quantity, 0);
  const lastOrder = lastOrderId ? props.state.orders.find((o) => o.id === lastOrderId) : undefined;

  const setQty = (product: Product, qty: number) => {
    if (qty > product.stock) { setMessage(`Il ne reste que ${product.stock} × ${product.name}.`); return; }
    const next = { ...cart };
    if (qty <= 0) delete next[product.id]; else next[product.id] = qty;
    setCart(next);
  };

  const send = () => {
    if (lines.length === 0) { setMessage('Choisis au moins un produit.'); return; }
    if (!table.trim() && !name.trim()) { setMessage('Indique ton numéro de table (ou ton prénom) pour qu\'on te retrouve.'); return; }
    const result = props.onSubmit(lines, table.trim(), name.trim());
    if (result.error) { setMessage(result.error); return; }
    if (result.order) {
      localStorage.setItem('caisse-client-order', result.order.id);
      setLastOrderId(result.order.id);
      setCart({});
      setMessage(null);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  return (
    <div className="app client-app">
      <header className="topbar">
        <div>
          <div className="brand">🧾 {props.eventName}</div>
          <div className="event-line">Commande depuis ta table, on s'occupe du reste.</div>
        </div>
        <span className={`sync sync-${props.syncStatus}`}>
          {props.syncStatus === 'synced' ? '✓ En ligne' : props.syncStatus === 'pending' ? 'Envoi…' : 'Connexion…'}
        </span>
      </header>

      {props.eventStatus !== 'open' && (
        <div className="banner warn">Les commandes sont fermées pour le moment. Adresse-toi à un vendeur.</div>
      )}

      {lastOrder && (
        <section className="card" style={{ marginTop: 16, borderColor: 'var(--gold)' }}>
          <h3>Ta commande {lastOrder.number} · {eur(lastOrder.totalCents)}</h3>
          <OrderLinesList order={lastOrder} />
          <p>
            {lastOrder.status === 'finalized' && '🎉 Commande terminée et payée. Merci !'}
            {lastOrder.status === 'cancelled' && 'Cette commande a été annulée. Adresse-toi à un vendeur si besoin.'}
            {lastOrder.status === 'pending' && !lastOrder.claimedBy && '✅ Commande bien reçue ! Un vendeur va s\'en occuper, reste à ta table.'}
            {lastOrder.status === 'pending' && lastOrder.claimedBy &&
              `🙂 ${props.sellerName(lastOrder.claimedBy)} s'occupe de ta commande : il arrive à ta table pour le paiement.`}
          </p>
          {lastOrder.status !== 'pending' && (
            <button className="btn primary" onClick={() => { localStorage.removeItem('caisse-client-order'); setLastOrderId(null); }}>
              Passer une nouvelle commande
            </button>
          )}
        </section>
      )}

      <h2 className="simple-title" style={{ marginTop: 20 }}>Que veux-tu commander ?</h2>
      <div className="chips" style={{ marginBottom: 14 }}>
        <button className={categoryFilter === 'all' ? 'chip active' : 'chip'} onClick={() => setCategoryFilter('all')}>Tout</button>
        {categories.map((c) => (
          <button key={c.id} className={categoryFilter === c.id ? 'chip active' : 'chip'} onClick={() => setCategoryFilter(c.id)}>{c.name}</button>
        ))}
      </div>

      <div className="product-grid">
        {visible.map((p) => (
          <div key={p.id} className="product-card" style={{ cursor: 'default' }}>
            <ProductImage product={p} />
            <div className="product-body">
              <div className="product-name">{p.name}</div>
              <div className="product-desc">{p.description}</div>
              <div className="product-meta">
                <span className="price">{eur(p.priceCents)}</span>
                {p.stock <= 0
                  ? <span className="stock out">Épuisé</span>
                  : (
                    <span className="qty-controls">
                      <button onClick={() => setQty(p, (cart[p.id] || 0) - 1)} aria-label="Retirer">−</button>
                      <strong>{cart[p.id] || 0}</strong>
                      <button onClick={() => setQty(p, (cart[p.id] || 0) + 1)} aria-label="Ajouter">+</button>
                    </span>
                  )}
              </div>
            </div>
          </div>
        ))}
      </div>

      <section className="card" id="panier-client" style={{ marginTop: 20 }}>
        <h3>Ton panier</h3>
        {lines.length === 0 && <p className="empty">Touche « + » sur les produits que tu veux.</p>}
        {lines.map((l) => (
          <div key={l.productId} className="kv"><span>{l.quantity} × {l.name}</span><strong>{eur(l.unitPriceCents * l.quantity)}</strong></div>
        ))}
        <div className="cart-total"><span>Total à payer au vendeur</span><strong>{eur(total)}</strong></div>
        <div className="form-row">
          <label className="field">Numéro de table
            <input value={table} onChange={(e) => setTable(e.target.value)} placeholder="Ex. 12" inputMode="numeric" />
          </label>
          <label className="field">Ton prénom
            <input value={name} onChange={(e) => setName(e.target.value)} placeholder="Ex. Karim" />
          </label>
        </div>
        {message && <div className="banner warn">{message}</div>}
        <button className="btn gold big" disabled={lines.length === 0 || props.eventStatus !== 'open'} onClick={send}>
          📩 Envoyer ma commande ({eur(total)})
        </button>
        <p className="muted small">Tu paieras directement au vendeur qui viendra à ta table. Aucun paiement en ligne, aucun compte à créer.</p>
      </section>

      {count > 0 && (
        <a className="cart-bar" href="#panier-client" style={{ textAlign: 'center', textDecoration: 'none' }}>
          Voir mon panier · {count} article(s) · {eur(total)}
        </a>
      )}
    </div>
  );
}
