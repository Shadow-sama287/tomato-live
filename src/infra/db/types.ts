import {
  DispatchOfferRecord,
  OrderEventRecord,
  OrderRecord,
  OrderStatus,
  PaymentStatus,
  ProcessedWebhookRecord,
  Role,
  UserRecord,
} from '../../types/domain';

export interface CreateUserInput {
  id: string;
  email: string;
  name: string;
  role: Role;
  password_hash: string;
  lat?: number | null;
  lng?: number | null;
  capacity?: number;
  active_orders?: number;
  created_at: number;
}

export interface CreateOrderInput {
  id: string;
  customer_id: string;
  restaurant_id: string;
  total: number;
  items_json: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  surge_multiplier: number;
  idempotency_key?: string | null;
  idempotency_hash?: string | null;
  created_at: number;
}

export interface CreateOrderResult {
  order: OrderRecord;
  created: boolean;
  conflict?: boolean;
}

export interface TransitionOrderInput {
  order_id: string;
  expected_from: OrderStatus;
  to_status: OrderStatus;
  actor_id: string | null;
  actor_role: Role | 'system';
  note?: string | null;
  eta_seconds?: number | null;
  cancel_reason?: string | null;
  release_rider?: boolean;
  now: number;
}

export interface CreatePendingOfferInput {
  id: string;
  order_id: string;
  rider_id: string;
  attempt_number: number;
  distance_km: number;
  batched: boolean;
  surge_multiplier: number;
  expires_at: number;
  now: number;
}

export interface CreatePendingOfferResult {
  offer: DispatchOfferRecord | null;
  reason?: 'ORDER_NOT_FOUND' | 'ORDER_NOT_READY' | 'ORDER_ALREADY_ASSIGNED' | 'ACTIVE_OFFER_EXISTS' | 'RIDER_AT_CAPACITY';
}

export type AcceptOfferResult =
  | { ok: true; offer: DispatchOfferRecord; order: OrderRecord; rider: UserRecord }
  | {
      ok: false;
      code:
        | 'OFFER_NOT_FOUND'
        | 'WRONG_RIDER'
        | 'OFFER_EXPIRED'
        | 'OFFER_NOT_PENDING'
        | 'ORDER_ALREADY_ASSIGNED'
        | 'ORDER_NOT_READY'
        | 'RIDER_AT_CAPACITY';
      message: string;
    };

export type RejectOfferResult =
  | { ok: true; offer: DispatchOfferRecord }
  | { ok: false; code: 'OFFER_NOT_FOUND' | 'WRONG_RIDER' | 'OFFER_NOT_PENDING'; message: string };

export interface PaymentWebhookInput {
  event_id: string;
  order_id: string;
  event_type: string;
  payment_status: PaymentStatus;
  payload_hash: string;
  now: number;
}

export interface PaymentWebhookResult {
  duplicate: boolean;
  order_found: boolean;
  order: OrderRecord | null;
  webhook: ProcessedWebhookRecord;
}

export interface OrderFilter {
  customer_id?: string;
  restaurant_id?: string;
  rider_id?: string;
  status?: OrderStatus;
  limit?: number;
}

export interface IDatabaseRepository {
  readonly driver: 'sqlite' | 'postgres';
  init(): Promise<void>;
  close(): Promise<void>;

  // Users
  createUser(input: CreateUserInput): Promise<UserRecord>;
  getUserById(id: string): Promise<UserRecord | null>;
  getUserByEmail(email: string): Promise<UserRecord | null>;
  listUsersByRole(role: Role): Promise<UserRecord[]>;
  updateUserLocation(id: string, lat: number, lng: number): Promise<void>;
  countUsers(): Promise<number>;

  // Orders
  createOrderIdempotent(input: CreateOrderInput): Promise<CreateOrderResult>;
  getOrderById(id: string): Promise<OrderRecord | null>;
  listOrders(filter?: OrderFilter): Promise<OrderRecord[]>;
  listActiveOrdersForRider(riderId: string): Promise<OrderRecord[]>;
  listUnassignedReadyOrders(): Promise<OrderRecord[]>;
  updateOrderEta(orderId: string, etaSeconds: number, now: number): Promise<void>;
  transitionOrderStatus(input: TransitionOrderInput): Promise<OrderRecord | null>;
  getOrderEvents(orderId: string): Promise<OrderEventRecord[]>;

  // Dispatch offers
  createPendingOffer(input: CreatePendingOfferInput): Promise<CreatePendingOfferResult>;
  getOfferById(offerId: string): Promise<DispatchOfferRecord | null>;
  listOffersForOrder(orderId: string): Promise<DispatchOfferRecord[]>;
  listPendingOffersForRider(riderId: string, now: number): Promise<DispatchOfferRecord[]>;
  acceptOffer(offerId: string, riderId: string, now: number): Promise<AcceptOfferResult>;
  rejectOffer(offerId: string, riderId: string, now: number): Promise<RejectOfferResult>;
  expireStaleOffers(now: number): Promise<DispatchOfferRecord[]>;

  // Webhooks
  recordPaymentWebhook(input: PaymentWebhookInput): Promise<PaymentWebhookResult>;
  getProcessedWebhook(eventId: string): Promise<ProcessedWebhookRecord | null>;

  // Ops & Verification
  countDoubleAssignments(): Promise<number>;
  countCapacityViolations(): Promise<number>;
  getOrderStatusCounts(): Promise<Record<string, number>>;
}
