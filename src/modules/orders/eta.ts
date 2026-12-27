import { haversineKm } from '../../infra/location';
import { OrderRecord, RiderLocation } from '../../types/domain';

const ROAD_DETOUR_FACTOR = 1.35;
const DEFAULT_SPEED_KMH = 22;
const PICKUP_HANDOVER_BUFFER_SEC = 120;
const BATCHED_EXTRA_STOP_SEC = 240;

export function calculateEtaSeconds(
  order: Pick<
    OrderRecord,
    'status' | 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng' | 'surge_multiplier' | 'batched'
  >,
  riderLocation: RiderLocation | null
): number | null {
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return 0;
  }

  const speedKmh =
    riderLocation?.speed_kmh && riderLocation.speed_kmh > 5
      ? Math.min(riderLocation.speed_kmh, 55)
      : DEFAULT_SPEED_KMH;

  const toSeconds = (km: number) => ((km * ROAD_DETOUR_FACTOR) / speedKmh) * 3600;
  const tripKm = haversineKm(
    order.pickup_lat,
    order.pickup_lng,
    order.dropoff_lat,
    order.dropoff_lng
  );
  const surgeFactor = Math.max(1, Math.min(order.surge_multiplier || 1, 1.6));
  const batchedBuffer = order.batched ? BATCHED_EXTRA_STOP_SEC : 0;

  if (order.status === 'PLACED') {
    return Math.round((900 + toSeconds(tripKm)) * surgeFactor);
  }
  if (order.status === 'ACCEPTED') {
    return Math.round((660 + toSeconds(tripKm)) * surgeFactor);
  }
  if (order.status === 'READY') {
    const riderToPickupKm = riderLocation
      ? haversineKm(riderLocation.lat, riderLocation.lng, order.pickup_lat, order.pickup_lng)
      : 1.2;
    const raw = toSeconds(riderToPickupKm) + PICKUP_HANDOVER_BUFFER_SEC + toSeconds(tripKm) + batchedBuffer;
    return Math.max(120, Math.round(raw * (1 + (surgeFactor - 1) * 0.4)));
  }
  if (order.status === 'PICKED_UP') {
    const riderToDropKm = riderLocation
      ? haversineKm(riderLocation.lat, riderLocation.lng, order.dropoff_lat, order.dropoff_lng)
      : tripKm;
    const raw = toSeconds(riderToDropKm) + batchedBuffer * 0.5;
    return Math.max(45, Math.round(raw));
  }

  return null;
}
