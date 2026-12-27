import { NearbyRider, RiderLocation } from '../../types/domain';

export interface ILocationStore {
  readonly driver: 'memory-geo' | 'redis-geo';
  init(): Promise<void>;
  close(): Promise<void>;
  upsertLocation(
    riderId: string,
    lat: number,
    lng: number,
    heading?: number | null,
    speedKmh?: number | null,
    timestamp?: number
  ): Promise<RiderLocation>;
  getLocation(riderId: string): Promise<RiderLocation | null>;
  isOnline(riderId: string, ttlMs: number, now?: number): Promise<boolean>;
  findNearestOnline(
    lat: number,
    lng: number,
    radiusKm: number,
    limit: number,
    ttlMs: number,
    now?: number
  ): Promise<NearbyRider[]>;
  pruneStale(ttlMs: number, now?: number): Promise<string[]>;
  getAllOnline(ttlMs: number, now?: number): Promise<RiderLocation[]>;
  getAllTracked(): Promise<RiderLocation[]>;
}

const EARTH_RADIUS_KM = 6371;

export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return EARTH_RADIUS_KM * c;
}
