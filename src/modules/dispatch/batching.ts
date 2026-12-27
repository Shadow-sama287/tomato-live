import { haversineKm } from '../../infra/location';
import { OrderRecord } from '../../types/domain';

export interface BatchEvaluation {
  eligible: boolean;
  detourKm: number;
  pickupGapKm: number;
}

/**
 * Bonus feature: Batching 2 orders on one route to one rider.
 * Checks if a candidate order can be piggybacked onto a rider's active order
 * without exceeding pickup proximity and dropoff detour thresholds.
 */
export function evaluateBatchCompatibility(
  existingOrders: OrderRecord[],
  candidateOrder: OrderRecord,
  pickupRadiusKm: number,
  maxDetourKm: number
): BatchEvaluation {
  if (existingOrders.length === 0) {
    return { eligible: false, detourKm: 0, pickupGapKm: 0 };
  }
  // Only batch up to 2 orders per route
  if (existingOrders.length >= 2) {
    return { eligible: false, detourKm: 0, pickupGapKm: 0 };
  }

  const base = existingOrders[0];
  const pickupGapKm = haversineKm(
    base.pickup_lat,
    base.pickup_lng,
    candidateOrder.pickup_lat,
    candidateOrder.pickup_lng
  );
  if (pickupGapKm > pickupRadiusKm) {
    return { eligible: false, detourKm: Number(pickupGapKm.toFixed(2)), pickupGapKm: Number(pickupGapKm.toFixed(2)) };
  }

  const dropoffGapKm = haversineKm(
    base.dropoff_lat,
    base.dropoff_lng,
    candidateOrder.dropoff_lat,
    candidateOrder.dropoff_lng
  );
  const detourKm = pickupGapKm + dropoffGapKm;

  return {
    eligible: detourKm <= maxDetourKm,
    detourKm: Number(detourKm.toFixed(2)),
    pickupGapKm: Number(pickupGapKm.toFixed(2)),
  };
}
