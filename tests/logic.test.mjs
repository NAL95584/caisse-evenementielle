import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createOrder, finalizeOrder, cancelOrder, refundOrder,
  correctPendingOrder, adjustStock, setEventStatus, computeStats,
} from '../src/lib/logic.ts';
import { seedState } from '../src/lib/seed.ts';

const lines = (s, name, qty) => {
  const p = s.products.find((x) => x.name === name);
  return [{ productId: p.id, name: p.name, unitPriceCents: p.priceCents, quantity: qty }];
};

test('parcours complet : commande en attente puis finalisée, stock décrémenté', () => {
  let s = seedState();
  const burger = s.products.find((p) => p.name === 'Burger maison');
  const created = createOrder(s, { eventId: s.currentEventId, tableNumber: '12', sellerId: 'u-vendeur1', sellerName: 'Vendeur 1', lines: lines(s, 'Burger maison', 2) });
  assert.equal(created.error, undefined);
  s = created.state;
  assert.equal(computeStats(s, s.currentEventId).grossCents, 0, 'en attente = pas une vente');
  const fin = finalizeOrder(s, created.order.id, 'Espèces', 'Vendeur 1');
  assert.equal(fin.error, undefined);
  s = fin.state;
  assert.equal(s.products.find((p) => p.id === burger.id).stock, burger.stock - 2);
  const stats = computeStats(s, s.currentEventId);
  assert.equal(stats.grossCents, 1900);
  assert.equal(stats.netCents, 1900);
  assert.equal(stats.byPayment['Espèces'], 1900);
});

test('double finalisation empêchée', () => {
  let s = seedState();
  const c = createOrder(s, { eventId: s.currentEventId, tableNumber: '1', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Café', 1) });
  s = finalizeOrder(c.state, c.order.id, 'Carte bancaire', 'V1').state;
  const again = finalizeOrder(s, c.order.id, 'Carte bancaire', 'V1');
  assert.match(again.error, /déjà finalisée/);
  assert.equal(computeStats(s, s.currentEventId).finalizedCount, 1);
});

test('stock insuffisant : deux vendeurs ne peuvent pas vendre plus que le stock', () => {
  let s = seedState(); // Glace : stock 8
  const a = createOrder(s, { eventId: s.currentEventId, tableNumber: '1', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Glace', 6) });
  s = finalizeOrder(a.state, a.order.id, 'Espèces', 'V1').state;
  const b = createOrder(s, { eventId: s.currentEventId, tableNumber: '2', sellerId: 'u-vendeur2', sellerName: 'V2', lines: lines(s, 'Glace', 6) });
  const fin = finalizeOrder(b.state, b.order.id, 'Espèces', 'V2');
  assert.match(fin.error, /Stock insuffisant/);
});

test('remboursement partiel puis plafond anti-double-remboursement', () => {
  let s = seedState();
  const c = createOrder(s, { eventId: s.currentEventId, tableNumber: '3', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Pizza margherita', 1) });
  s = finalizeOrder(c.state, c.order.id, 'Espèces', 'V1').state;
  const r1 = refundOrder(s, c.order.id, 500, 'Produit froid', false, 'Modérateur');
  assert.equal(r1.error, undefined);
  s = r1.state;
  const stats = computeStats(s, s.currentEventId);
  assert.equal(stats.grossCents, 1100);
  assert.equal(stats.refundsCents, 500);
  assert.equal(stats.netCents, 600);
  assert.equal(stats.byPayment['Espèces'], 600, 'le théorique espèces diminue');
  const r2 = refundOrder(s, c.order.id, 700, 'Encore', false, 'Modérateur');
  assert.match(r2.error, /double remboursement/);
});

test('remboursement avec réintégration du stock', () => {
  let s = seedState();
  const before = s.products.find((p) => p.name === 'Soda 33 cl').stock;
  const c = createOrder(s, { eventId: s.currentEventId, tableNumber: '4', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Soda 33 cl', 3) });
  s = finalizeOrder(c.state, c.order.id, 'Carte bancaire', 'V1').state;
  s = refundOrder(s, c.order.id, 750, 'Retour', true, 'Modérateur').state;
  assert.equal(s.products.find((p) => p.name === 'Soda 33 cl').stock, before);
});

test('annulation : pas comptée comme vente, vente finalisée non annulable', () => {
  let s = seedState();
  const c = createOrder(s, { eventId: s.currentEventId, tableNumber: '5', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Café', 2) });
  s = cancelOrder(c.state, c.order.id, 'V1').state;
  assert.equal(computeStats(s, s.currentEventId).grossCents, 0);
  const c2 = createOrder(s, { eventId: s.currentEventId, tableNumber: '5', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Café', 1) });
  s = finalizeOrder(c2.state, c2.order.id, 'Espèces', 'V1').state;
  assert.match(cancelOrder(s, c2.order.id, 'Modérateur').error, /remboursement/);
});

test('correction en attente conserve la trace avant/après', () => {
  let s = seedState();
  const c = createOrder(s, { eventId: s.currentEventId, tableNumber: '6', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Café', 1) });
  s = correctPendingOrder(c.state, c.order.id, '9', lines(s, 'Café', 3), 'Modérateur').state;
  const order = s.orders.find((o) => o.id === c.order.id);
  assert.equal(order.tableNumber, '9');
  assert.equal(order.totalCents, 600);
  assert.match(order.history.at(-1).details, /Avant/);
});

test('clôture puis réouverture : données conservées, ventes bloquées entre-temps', () => {
  let s = seedState();
  const c = createOrder(s, { eventId: s.currentEventId, tableNumber: '7', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Café', 1) });
  s = finalizeOrder(c.state, c.order.id, 'Espèces', 'V1').state;
  s = setEventStatus(s, s.currentEventId, 'closed', 'Modérateur').state;
  const blocked = createOrder(s, { eventId: s.currentEventId, tableNumber: '8', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Café', 1) });
  assert.match(blocked.error, /pas ouvert/);
  s = setEventStatus(s, s.currentEventId, 'open', 'Modérateur').state;
  assert.equal(computeStats(s, s.currentEventId).netCents, 200, 'historique intact après réouverture');
  const ok = createOrder(s, { eventId: s.currentEventId, tableNumber: '8', sellerId: 'u-vendeur1', sellerName: 'V1', lines: lines(s, 'Café', 1) });
  assert.equal(ok.error, undefined);
  assert.ok(s.audit.some((a) => /Réouverture/.test(a.action)), 'réouverture journalisée');
});

test('ajustement de stock motivé, jamais négatif', () => {
  let s = seedState();
  const p = s.products[0];
  s = adjustStock(s, p.id, 10, 'Réapprovisionnement', 'Modérateur').state;
  assert.equal(s.products[0].stock, p.stock + 10);
  assert.match(adjustStock(s, p.id, -9999, 'Erreur', 'Modérateur').error, /négatif/);
  assert.ok(s.movements.length >= 1);
});

test('statistiques par vendeur et panier moyen', () => {
  let s = seedState();
  for (const [seller, name] of [['u-vendeur1', 'V1'], ['u-vendeur2', 'V2']]) {
    const c = createOrder(s, { eventId: s.currentEventId, tableNumber: '1', sellerId: seller, sellerName: name, lines: lines(s, 'Burger maison', 1) });
    s = finalizeOrder(c.state, c.order.id, 'Espèces', name).state;
  }
  const stats = computeStats(s, s.currentEventId);
  assert.equal(stats.bySeller.length, 2);
  assert.equal(stats.averageBasketCents, 950);
  assert.equal(stats.itemsSold, 2);
});

import { claimOrder } from '../src/lib/logic.ts';

test('commande client QR : premier vendeur qui clique la verrouille', () => {
  let s = seedState();
  const c = createOrder(s, {
    eventId: s.currentEventId, tableNumber: '12', sellerId: 'client', sellerName: 'Karim',
    lines: lines(s, 'Burger maison', 1), customerName: 'Karim', source: 'client',
  });
  assert.equal(c.error, undefined);
  s = c.state;
  assert.equal(s.orders[0].claimedBy, null, 'pas encore prise en charge');
  assert.equal(computeStats(s, s.currentEventId).grossCents, 0, 'pas encore une vente');

  const claim1 = claimOrder(s, c.order.id, 'u-vendeur1', 'Vendeur 1');
  assert.equal(claim1.error, undefined);
  s = claim1.state;
  assert.equal(s.orders[0].claimedBy, 'u-vendeur1');

  const claim2 = claimOrder(s, c.order.id, 'u-vendeur2', 'Vendeur 2');
  assert.match(claim2.error, /autre vendeur/, 'le deuxième vendeur ne peut plus la prendre');

  const again = claimOrder(s, c.order.id, 'u-vendeur1', 'Vendeur 1');
  assert.equal(again.error, undefined, 're-cliquer pour soi-même ne casse rien');

  s = finalizeOrder(s, c.order.id, 'Espèces', 'Vendeur 1').state;
  assert.equal(computeStats(s, s.currentEventId).netCents, 950);
  assert.match(claimOrder(s, c.order.id, 'u-vendeur2', 'Vendeur 2').error, /déjà terminée/);
});
