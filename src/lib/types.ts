export type Role = 'moderator' | 'seller';
export type EventStatus = 'open' | 'paused' | 'closed';
export type OrderStatus = 'pending' | 'finalized' | 'cancelled';

export interface Profile {
  id: string;
  name: string;
  email: string;
  role: Role;
  canViewStats: boolean;
  active: boolean;
  pin?: string;
}

export interface EventItem {
  id: string;
  name: string;
  status: EventStatus;
  createdAt: string;
  closedAt?: string | null;
}

export interface Category {
  id: string;
  eventId: string;
  name: string;
}

export interface Product {
  id: string;
  eventId: string;
  categoryId: string;
  name: string;
  description: string;
  priceCents: number;
  imageUrl: string;
  stock: number;
  lowThreshold: number;
  active: boolean;
}

export interface OrderLine {
  productId: string;
  name: string;
  unitPriceCents: number;
  quantity: number;
}

export interface OrderHistoryEntry {
  at: string;
  actor: string;
  action: string;
  details: string;
}

export interface Order {
  id: string;
  number: string;
  eventId: string;
  tableNumber: string;
  sellerId: string;
  status: OrderStatus;
  lines: OrderLine[];
  totalCents: number;
  paymentMethod?: string | null;
  customerName?: string;
  source?: 'seller' | 'client';
  claimedBy?: string | null;
  claimedAt?: string | null;
  createdAt: string;
  finalizedAt?: string | null;
  cancelledAt?: string | null;
  history: OrderHistoryEntry[];
}

export interface Refund {
  id: string;
  orderId: string;
  eventId: string;
  amountCents: number;
  reason: string;
  createdBy: string;
  createdAt: string;
  restocked: boolean;
}

export interface StockMovement {
  id: string;
  eventId: string;
  productId: string;
  productName: string;
  delta: number;
  reason: string;
  createdBy: string;
  createdAt: string;
  orderId?: string;
}

export interface AuditEntry {
  id: string;
  eventId: string;
  actor: string;
  action: string;
  details: string;
  createdAt: string;
}

export interface CashClosure {
  id: string;
  eventId: string;
  expectedCashCents: number;
  countedCashCents: number;
  differenceCents: number;
  netCents: number;
  createdBy: string;
  createdAt: string;
}

export interface AppState {
  profiles: Profile[];
  events: EventItem[];
  categories: Category[];
  products: Product[];
  orders: Order[];
  refunds: Refund[];
  movements: StockMovement[];
  audit: AuditEntry[];
  closures: CashClosure[];
  currentEventId: string;
  orderSeq: number;
}

export const PAYMENT_METHODS = ['Espèces', 'Carte bancaire', 'Virement', 'Autre'] as const;
