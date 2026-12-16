import type { AppState, Order, OrderLine } from './types.ts';

export const uid = (): string =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : Math.random().toString(36).slice(2) + Date.now().toString(36);

export const nowIso = (): string => new Date().toISOString();

export const eur = (cents: number): string =>
  (cents / 100).toLocaleString('fr-FR', { style: 'currency', currency: 'EUR' });

export const linesTotal = (lines: OrderLine[]): number =>
  lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0);

const clone = (s: AppState): AppState => JSON.parse(JSON.stringify(s)) as AppState;

function audit(state: AppState, eventId: string, actor: string, action: string, details: string) {
  state.audit.unshift({ id: uid(), eventId, actor, action, details, createdAt: nowIso() });
}

export interface Result {
  state: AppState;
  error?: string;
}

export function createOrder(
  input: AppState,
  opts: { eventId: string; tableNumber: string; sellerId: string; sellerName: string; lines: OrderLine[]; customerName?: string; source?: 'seller' | 'client' },
): Result & { order?: Order } {
  const state = clone(input);
  const ev = state.events.find((e) => e.id === opts.eventId);
  if (!ev) return { state: input, error: 'Événement introuvable.' };
  if (ev.status !== 'open') return { state: input, error: "L'événement n'est pas ouvert aux ventes." };
  if (opts.lines.length === 0) return { state: input, error: 'Le panier est vide.' };
  state.orderSeq += 1;
  const order: Order = {
    id: uid(),
    number: `CMD-${String(state.orderSeq).padStart(4, '0')}`,
    eventId: opts.eventId,
    tableNumber: opts.tableNumber.trim() || '—',
    sellerId: opts.sellerId,
    status: 'pending',
    lines: opts.lines,
    totalCents: linesTotal(opts.lines),
    paymentMethod: null,
    customerName: opts.customerName?.trim() || '',
    source: opts.source || 'seller',
    claimedBy: opts.source === 'client' ? null : opts.sellerId,
    claimedAt: opts.source === 'client' ? null : nowIso(),
    createdAt: nowIso(),
    finalizedAt: null,
    cancelledAt: null,
    history: [{ at: nowIso(), actor: opts.sellerName, action: 'Création', details: opts.source === 'client' ? 'Commande envoyée par le client (QR code)' : 'Commande mise en attente' }],
  };
  state.orders.unshift(order);
  audit(state, opts.eventId, opts.sellerName, 'Commande créée', `${order.number} · table ${order.tableNumber} · ${eur(order.totalCents)}`);
  return { state, order };
}

/** Finalise une commande : vérifie le stock, le décrémente, empêche les doubles finalisations. */
export function finalizeOrder(
  input: AppState,
  orderId: string,
  paymentMethod: string,
  actorName: string,
): Result {
  const state = clone(input);
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return { state: input, error: 'Commande introuvable.' };
  if (order.status === 'finalized') return { state: input, error: 'Cette commande est déjà finalisée (double finalisation empêchée).' };
  if (order.status === 'cancelled') return { state: input, error: 'Cette commande est annulée.' };
  const ev = state.events.find((e) => e.id === order.eventId);
  if (!ev || ev.status !== 'open') return { state: input, error: "L'événement n'est pas ouvert." };

  for (const line of order.lines) {
    const product = state.products.find((p) => p.id === line.productId);
    if (product && product.stock < line.quantity) {
      return {
        state: input,
        error: `Stock insuffisant pour « ${line.name} » : ${product.stock} restant(s), ${line.quantity} demandé(s).`,
      };
    }
  }
  for (const line of order.lines) {
    const product = state.products.find((p) => p.id === line.productId);
    if (product) {
      product.stock -= line.quantity;
      state.movements.unshift({
        id: uid(), eventId: order.eventId, productId: product.id, productName: product.name,
        delta: -line.quantity, reason: `Vente ${order.number}`, createdBy: actorName,
        createdAt: nowIso(), orderId: order.id,
      });
    }
  }
  order.status = 'finalized';
  order.paymentMethod = paymentMethod;
  order.finalizedAt = nowIso();
  order.history.push({ at: nowIso(), actor: actorName, action: 'Finalisation', details: `Paiement déclaré : ${paymentMethod}` });
  audit(state, order.eventId, actorName, 'Commande finalisée', `${order.number} · ${eur(order.totalCents)} · ${paymentMethod}`);
  return { state };
}

export function cancelOrder(input: AppState, orderId: string, actorName: string): Result {
  const state = clone(input);
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return { state: input, error: 'Commande introuvable.' };
  if (order.status === 'finalized') return { state: input, error: 'Une vente finalisée ne peut pas être annulée : passez par un remboursement.' };
  if (order.status === 'cancelled') return { state: input, error: 'Commande déjà annulée.' };
  order.status = 'cancelled';
  order.cancelledAt = nowIso();
  order.history.push({ at: nowIso(), actor: actorName, action: 'Annulation', details: 'Commande annulée avant paiement' });
  audit(state, order.eventId, actorName, 'Commande annulée', order.number);
  return { state };
}

export function refundedFor(state: AppState, orderId: string): number {
  return state.refunds.filter((r) => r.orderId === orderId).reduce((s, r) => s + r.amountCents, 0);
}

/** Remboursement partiel ou total, plafonné au montant restant remboursable. */
export function refundOrder(
  input: AppState,
  orderId: string,
  amountCents: number,
  reason: string,
  restock: boolean,
  actorName: string,
): Result {
  const state = clone(input);
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return { state: input, error: 'Commande introuvable.' };
  if (order.status !== 'finalized') return { state: input, error: 'Seule une vente finalisée peut être remboursée.' };
  if (amountCents <= 0) return { state: input, error: 'Le montant du remboursement doit être positif.' };
  const already = refundedFor(state, orderId);
  if (already + amountCents > order.totalCents) {
    return {
      state: input,
      error: `Remboursement impossible : déjà remboursé ${eur(already)} sur ${eur(order.totalCents)} (double remboursement empêché).`,
    };
  }
  state.refunds.unshift({
    id: uid(), orderId, eventId: order.eventId, amountCents, reason: reason || 'Sans motif',
    createdBy: actorName, createdAt: nowIso(), restocked: restock,
  });
  if (restock) {
    for (const line of order.lines) {
      const product = state.products.find((p) => p.id === line.productId);
      if (product) {
        product.stock += line.quantity;
        state.movements.unshift({
          id: uid(), eventId: order.eventId, productId: product.id, productName: product.name,
          delta: line.quantity, reason: `Retour remboursement ${order.number}`, createdBy: actorName,
          createdAt: nowIso(), orderId: order.id,
        });
      }
    }
  }
  order.history.push({
    at: nowIso(), actor: actorName, action: 'Remboursement',
    details: `${eur(amountCents)} · ${reason || 'Sans motif'}${restock ? ' · stock réintégré' : ''}`,
  });
  audit(state, order.eventId, actorName, 'Remboursement', `${order.number} · ${eur(amountCents)} · ${reason || 'Sans motif'}`);
  return { state };
}

/** Correction d'une commande en attente (table, quantités) avec trace avant/après. */
export function correctPendingOrder(
  input: AppState,
  orderId: string,
  tableNumber: string,
  lines: OrderLine[],
  actorName: string,
): Result {
  const state = clone(input);
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return { state: input, error: 'Commande introuvable.' };
  if (order.status !== 'pending') return { state: input, error: 'Seule une commande en attente peut être corrigée ainsi.' };
  const before = `table ${order.tableNumber}, ${eur(order.totalCents)}`;
  order.tableNumber = tableNumber.trim() || order.tableNumber;
  order.lines = lines;
  order.totalCents = linesTotal(lines);
  order.history.push({
    at: nowIso(), actor: actorName, action: 'Correction',
    details: `Avant : ${before} → Après : table ${order.tableNumber}, ${eur(order.totalCents)}`,
  });
  audit(state, order.eventId, actorName, 'Correction de commande', `${order.number} · ${before} → table ${order.tableNumber}, ${eur(order.totalCents)}`);
  return { state };
}

export function adjustStock(
  input: AppState,
  productId: string,
  delta: number,
  reason: string,
  actorName: string,
): Result {
  const state = clone(input);
  const product = state.products.find((p) => p.id === productId);
  if (!product) return { state: input, error: 'Produit introuvable.' };
  if (product.stock + delta < 0) return { state: input, error: 'Le stock ne peut pas devenir négatif.' };
  product.stock += delta;
  state.movements.unshift({
    id: uid(), eventId: product.eventId, productId, productName: product.name,
    delta, reason: reason || (delta > 0 ? 'Réapprovisionnement' : 'Correction de stock'),
    createdBy: actorName, createdAt: nowIso(),
  });
  audit(state, product.eventId, actorName, 'Mouvement de stock', `${product.name} ${delta > 0 ? '+' : ''}${delta} · ${reason}`);
  return { state };
}

export function setEventStatus(
  input: AppState,
  eventId: string,
  status: 'open' | 'paused' | 'closed',
  actorName: string,
): Result {
  const state = clone(input);
  const ev = state.events.find((e) => e.id === eventId);
  if (!ev) return { state: input, error: 'Événement introuvable.' };
  const previous = ev.status;
  ev.status = status;
  if (status === 'closed') ev.closedAt = nowIso();
  if (status === 'open' && previous === 'closed') ev.closedAt = null;
  const label =
    status === 'closed' ? "Fin de l'événement" :
    status === 'open' && previous === 'closed' ? "Réouverture de l'événement (Continuer l'événement)" :
    status === 'paused' ? 'Événement suspendu' : 'Événement repris';
  audit(state, eventId, actorName, label, `Statut : ${previous} → ${status}. Aucune donnée supprimée.`);
  return { state };
}

export interface Stats {
  grossCents: number;
  refundsCents: number;
  netCents: number;
  finalizedCount: number;
  pendingCount: number;
  cancelledCount: number;
  itemsSold: number;
  averageBasketCents: number;
  byPayment: Record<string, number>;
  bySeller: { sellerId: string; count: number; netCents: number }[];
  byProduct: { name: string; quantity: number; amountCents: number }[];
  byCategory: { name: string; amountCents: number }[];
}

export function computeStats(state: AppState, eventId: string): Stats {
  const orders = state.orders.filter((o) => o.eventId === eventId);
  const finalized = orders.filter((o) => o.status === 'finalized');
  const refunds = state.refunds.filter((r) => r.eventId === eventId);
  const gross = finalized.reduce((s, o) => s + o.totalCents, 0);
  const refundsTotal = refunds.reduce((s, r) => s + r.amountCents, 0);

  const byPayment: Record<string, number> = {};
  for (const o of finalized) {
    const key = o.paymentMethod || 'Non déclaré';
    byPayment[key] = (byPayment[key] || 0) + o.totalCents;
  }
  // Les remboursements espèces diminuent le théorique espèces
  for (const r of refunds) {
    const order = orders.find((o) => o.id === r.orderId);
    if (order?.paymentMethod) byPayment[order.paymentMethod] = (byPayment[order.paymentMethod] || 0) - r.amountCents;
  }

  const sellerMap = new Map<string, { sellerId: string; count: number; netCents: number }>();
  for (const o of finalized) {
    const entry = sellerMap.get(o.sellerId) || { sellerId: o.sellerId, count: 0, netCents: 0 };
    entry.count += 1;
    entry.netCents += o.totalCents - refundedFor(state, o.id);
    sellerMap.set(o.sellerId, entry);
  }

  const productMap = new Map<string, { name: string; quantity: number; amountCents: number }>();
  const categoryMap = new Map<string, number>();
  for (const o of finalized) {
    for (const line of o.lines) {
      const entry = productMap.get(line.name) || { name: line.name, quantity: 0, amountCents: 0 };
      entry.quantity += line.quantity;
      entry.amountCents += line.unitPriceCents * line.quantity;
      productMap.set(line.name, entry);
      const product = state.products.find((p) => p.id === line.productId);
      const category = state.categories.find((c) => c.id === product?.categoryId);
      const catName = category?.name || 'Sans catégorie';
      categoryMap.set(catName, (categoryMap.get(catName) || 0) + line.unitPriceCents * line.quantity);
    }
  }

  return {
    grossCents: gross,
    refundsCents: refundsTotal,
    netCents: gross - refundsTotal,
    finalizedCount: finalized.length,
    pendingCount: orders.filter((o) => o.status === 'pending').length,
    cancelledCount: orders.filter((o) => o.status === 'cancelled').length,
    itemsSold: finalized.reduce((s, o) => s + o.lines.reduce((a, l) => a + l.quantity, 0), 0),
    averageBasketCents: finalized.length ? Math.round(gross / finalized.length) : 0,
    byPayment,
    bySeller: [...sellerMap.values()].sort((a, b) => b.netCents - a.netCents),
    byProduct: [...productMap.values()].sort((a, b) => b.quantity - a.quantity),
    byCategory: [...categoryMap.entries()].map(([name, amountCents]) => ({ name, amountCents })).sort((a, b) => b.amountCents - a.amountCents),
  };
}

export function toCsv(rows: (string | number)[][]): string {
  return rows
    .map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(';'))
    .join('\n');
}


/**
 * Prise en charge d'une commande client par un vendeur.
 * Le premier qui clique la verrouille : les autres ne peuvent plus la prendre,
 * ce qui évite les doublons et les confusions.
 */
export function claimOrder(
  input: AppState,
  orderId: string,
  sellerId: string,
  sellerName: string,
): Result {
  const state = clone(input);
  const order = state.orders.find((o) => o.id === orderId);
  if (!order) return { state: input, error: 'Commande introuvable.' };
  if (order.status !== 'pending') return { state: input, error: 'Cette commande est déjà terminée.' };
  if (order.claimedBy && order.claimedBy !== sellerId) {
    return { state: input, error: 'Trop tard : un autre vendeur s\'en occupe déjà.' };
  }
  if (order.claimedBy === sellerId) return { state: input };
  order.claimedBy = sellerId;
  order.claimedAt = nowIso();
  order.history.push({ at: nowIso(), actor: sellerName, action: 'Prise en charge', details: `${sellerName} s'occupe de cette commande` });
  audit(state, order.eventId, sellerName, 'Commande prise en charge', `${order.number} · table ${order.tableNumber}`);
  return { state };
}
