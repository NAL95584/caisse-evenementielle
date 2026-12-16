import type { AppState } from './types.ts';

const img = (id: string) => `https://images.unsplash.com/${id}?w=800&q=80&auto=format&fit=crop`;

export function seedState(): AppState {
  const eventId = 'evt-demo';
  return {
    profiles: [
      { id: 'u-moderateur', name: 'Modérateur', email: 'moderateur@demo.fr', role: 'moderator', canViewStats: true, active: true, pin: '1234' },
      { id: 'u-vendeur1', name: 'Vendeur 1', email: 'vendeur1@demo.fr', role: 'seller', canViewStats: true, active: true },
      { id: 'u-vendeur2', name: 'Vendeur 2', email: 'vendeur2@demo.fr', role: 'seller', canViewStats: false, active: true },
    ],
    events: [
      { id: eventId, name: 'Événement de démonstration', status: 'open', createdAt: new Date().toISOString(), closedAt: null },
    ],
    categories: [
      { id: 'cat-plats', eventId, name: 'Plats' },
      { id: 'cat-boissons', eventId, name: 'Boissons' },
      { id: 'cat-desserts', eventId, name: 'Desserts' },
    ],
    products: [
      { id: 'p-burger', eventId, categoryId: 'cat-plats', name: 'Burger maison', description: 'Bœuf, cheddar, sauce secrète', priceCents: 950, imageUrl: img('photo-1568901346375-23c9450c58cd'), stock: 60, lowThreshold: 10, active: true },
      { id: 'p-pizza', eventId, categoryId: 'cat-plats', name: 'Pizza margherita', description: 'Tomate, mozzarella, basilic', priceCents: 1100, imageUrl: img('photo-1513104890138-7c749659a591'), stock: 40, lowThreshold: 8, active: true },
      { id: 'p-sandwich', eventId, categoryId: 'cat-plats', name: 'Sandwich poulet', description: 'Poulet grillé, crudités', priceCents: 700, imageUrl: img('photo-1528735602780-2552fd46c7af'), stock: 50, lowThreshold: 10, active: true },
      { id: 'p-salade', eventId, categoryId: 'cat-plats', name: 'Salade fraîche', description: 'Légumes de saison', priceCents: 650, imageUrl: img('photo-1512621776951-a57141f2eefd'), stock: 25, lowThreshold: 5, active: true },
      { id: 'p-soda', eventId, categoryId: 'cat-boissons', name: 'Soda 33 cl', description: 'Au choix : cola, citron, orange', priceCents: 250, imageUrl: img('photo-1581636625402-29b2a704ef13'), stock: 120, lowThreshold: 20, active: true },
      { id: 'p-jus', eventId, categoryId: 'cat-boissons', name: "Jus d'orange", description: 'Pressé minute', priceCents: 400, imageUrl: img('photo-1600271886742-f049cd451bba'), stock: 45, lowThreshold: 10, active: true },
      { id: 'p-cafe', eventId, categoryId: 'cat-boissons', name: 'Café', description: 'Expresso ou allongé', priceCents: 200, imageUrl: img('photo-1509042239860-f550ce710b93'), stock: 200, lowThreshold: 30, active: true },
      { id: 'p-gateau', eventId, categoryId: 'cat-desserts', name: 'Part de gâteau', description: 'Chocolat ou fruits selon le jour', priceCents: 450, imageUrl: img('photo-1578985545062-69928b1d9587'), stock: 35, lowThreshold: 8, active: true },
      { id: 'p-glace', eventId, categoryId: 'cat-desserts', name: 'Glace', description: '2 boules au choix', priceCents: 500, imageUrl: img('photo-1563805042-7684c019e1cb'), stock: 8, lowThreshold: 10, active: true },
    ],
    orders: [],
    refunds: [],
    movements: [],
    audit: [],
    closures: [],
    currentEventId: eventId,
    orderSeq: 0,
  };
}
