export type Role = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export interface User {
  id: string;
  email: string;
  name: string;
  role: Role;
  capacity: number;
  active_orders: number;
  lat: number | null;
  lng: number | null;
}

export interface RiderLocation {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_kmh: number | null;
  updated_at: number;
}

export interface OrderDTO {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: 'PENDING' | 'PAID' | 'FAILED';
  total: number;
  items: Array<{ name: string; quantity: number; price: number }>;
  pickup_location: { lat: number; lng: number };
  dropoff_location: { lat: number; lng: number };
  eta_seconds: number | null;
  surge_multiplier: number;
  batched: boolean;
  batch_group_id: string | null;
  idempotency_key: string | null;
  rider_location?: RiderLocation | null;
  events?: Array<{
    id: string;
    from_status: string | null;
    to_status: string;
    actor_role: string;
    note: string | null;
    created_at: number;
  }>;
  offers?: Array<{
    id: string;
    rider_id: string;
    status: string;
    distance_km: number;
    attempt_number: number;
    batched: number;
    expires_at: number;
    created_at: number;
  }>;
  created_at: number;
  updated_at: number;
}

export interface OpsOverview {
  drivers: {
    database: string;
    location_store: string;
    queue: string;
    realtime: string;
  };
  kpis: {
    total_orders: number;
    status_counts: Record<string, number>;
    online_riders: number;
    total_riders: number;
    busy_riders: number;
    queue_depth: number;
    double_assignments: number;
    capacity_violations: number;
    peak_surge: number;
    batched_orders: number;
  };
  restaurants: Array<{ id: string; name: string; lat: number; lng: number }>;
  riders: Array<{
    id: string;
    name: string;
    online: boolean;
    capacity: number;
    active_orders: number;
    lat: number | null;
    lng: number | null;
    heading: number | null;
    speed_kmh: number | null;
    updated_at: number | null;
  }>;
  orders: OrderDTO[];
  surge_zones: Array<{
    zone_key: string;
    center_lat: number;
    center_lng: number;
    demand_orders: number;
    supply_riders: number;
    ratio: number;
    surge_multiplier: number;
    label: 'NORMAL' | 'ELEVATED' | 'HIGH' | 'PEAK';
  }>;
  timestamp: number;
}

export interface RiderOfferDTO {
  offer_id: string;
  order_id: string;
  rider_id: string;
  status: string;
  distance_km: number;
  batched: boolean;
  surge_multiplier: number;
  attempt_number: number;
  expires_at: number;
  seconds_remaining: number;
}

export interface SupportAnswerDTO {
  answer: string;
  order_id: string | null;
  verified_status: string | null;
  eta_seconds: number | null;
  delay_classification: {
    reason: string;
    severity: 'LOW' | 'MEDIUM' | 'HIGH';
    summary: string;
    evidence: Record<string, unknown>;
  } | null;
  tool_calls: Array<{ tool: string; args: Record<string, unknown>; result: unknown }>;
  grounded: boolean;
  provider: string;
}

export interface ActivityItem {
  id: string;
  level: 'info' | 'warn' | 'success' | 'error';
  category: string;
  message: string;
  order_id?: string;
  rider_id?: string;
  timestamp: number;
}
