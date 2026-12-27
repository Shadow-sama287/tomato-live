export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'PAID' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'REJECTED' | 'EXPIRED' | 'SUPERSEDED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  price: number;
}

export interface UserRecord {
  id: string;
  email: string;
  name: string;
  role: Role;
  password_hash: string;
  lat: number | null;
  lng: number | null;
  capacity: number;
  active_orders: number;
  created_at: number;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
  lat: number | null;
  lng: number | null;
  capacity: number;
  active_orders: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items_json: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  eta_seconds: number | null;
  surge_multiplier: number;
  batched: number;
  batch_group_id: string | null;
  idempotency_key: string | null;
  idempotency_hash: string | null;
  paid_at: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface OrderEventRecord {
  id: string;
  order_id: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus;
  actor_id: string | null;
  actor_role: Role | 'system';
  note: string | null;
  created_at: number;
}

export interface DispatchOfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  attempt_number: number;
  distance_km: number;
  batched: number;
  surge_multiplier: number;
  expires_at: number;
  responded_at: number | null;
  created_at: number;
}

export interface ProcessedWebhookRecord {
  event_id: string;
  order_id: string | null;
  event_type: string;
  payload_hash: string;
  processed_at: number;
}

export interface RiderLocation {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  updated_at: number;
}

export interface NearbyRider extends RiderLocation {
  distance_km: number;
}

export interface AuthPayload {
  sub: string;
  role: Role;
  email: string;
  name: string;
}

export type DelayReason =
  | 'ON_TIME'
  | 'AWAITING_PAYMENT'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'DISPATCH_TIMEOUT_CASCADE'
  | 'PICKUP_DELAY'
  | 'TRAFFIC_OR_ROUTE_DELAY'
  | 'CANCELLED'
  | 'UNKNOWN';
