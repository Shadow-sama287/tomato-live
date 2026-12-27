import { OrderStatus, RiderLocation } from '../../types/domain';

export type RealtimeEvent =
  | {
      type: 'snapshot';
      order_id: string;
      status: OrderStatus;
      rider_id: string | null;
      rider_location: RiderLocation | null;
      eta_seconds: number | null;
      surge_multiplier: number;
      batched: boolean;
      timestamp: number;
    }
  | {
      type: 'status';
      order_id: string;
      status: OrderStatus;
      previous_status?: OrderStatus | null;
      rider_id: string | null;
      eta_seconds: number | null;
      note?: string | null;
      timestamp: number;
    }
  | {
      type: 'location';
      order_id: string;
      rider_id: string;
      lat: number;
      lng: number;
      heading: number | null;
      speed_kmh: number | null;
      eta_seconds: number | null;
      timestamp: number;
    }
  | {
      type: 'offer';
      order_id: string;
      offer_id: string;
      rider_id: string;
      status: string;
      distance_km: number;
      expires_at: number;
      batched: boolean;
      timestamp: number;
    }
  | {
      type: 'ops_rider_location';
      rider_id: string;
      lat: number;
      lng: number;
      heading: number | null;
      speed_kmh: number | null;
      online: boolean;
      timestamp: number;
    }
  | {
      type: 'ops_rider_offline';
      rider_id: string;
      timestamp: number;
    }
  | {
      type: 'ops_activity';
      level: 'info' | 'warn' | 'success' | 'error';
      category: string;
      message: string;
      order_id?: string;
      rider_id?: string;
      timestamp: number;
    };

export type RealtimeListener = (event: RealtimeEvent) => void;
