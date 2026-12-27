import { IDatabaseRepository } from '../../infra/db';
import { haversineKm, ILocationStore } from '../../infra/location';
import { DelayReason, OrderRecord } from '../../types/domain';

export interface DelayClassification {
  reason: DelayReason;
  severity: 'LOW' | 'MEDIUM' | 'HIGH';
  summary: string;
  evidence: Record<string, unknown>;
}

export interface ToolCallTrace {
  tool: string;
  args: Record<string, unknown>;
  result: unknown;
}

export class SupportTools {
  constructor(
    private db: IDatabaseRepository,
    private locationStore: ILocationStore,
    private riderOfflineTtlMs: number
  ) {}

  async getOrderSnapshot(orderId: string) {
    const order = await this.db.getOrderById(orderId);
    if (!order) return { found: false, order_id: orderId };
    return {
      found: true,
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      total: order.total,
      rider_id: order.rider_id,
      eta_seconds: order.eta_seconds,
      surge_multiplier: order.surge_multiplier,
      batched: Boolean(order.batched),
      created_at: order.created_at,
      paid_at: order.paid_at,
      accepted_at: order.accepted_at,
      ready_at: order.ready_at,
      assigned_at: order.assigned_at,
      picked_up_at: order.picked_up_at,
      delivered_at: order.delivered_at,
      cancelled_at: order.cancelled_at,
      cancel_reason: order.cancel_reason,
    };
  }

  async getOrderTimeline(orderId: string) {
    const events = await this.db.getOrderEvents(orderId);
    return {
      order_id: orderId,
      event_count: events.length,
      events: events.map((e) => ({
        from_status: e.from_status,
        to_status: e.to_status,
        actor_role: e.actor_role,
        note: e.note,
        created_at: e.created_at,
      })),
    };
  }

  async getRiderLiveTelemetry(orderId: string) {
    const order = await this.db.getOrderById(orderId);
    if (!order || !order.rider_id) {
      return { assigned: false, rider_id: null, online: false, location: null };
    }
    const loc = await this.locationStore.getLocation(order.rider_id);
    const now = Date.now();
    const online = loc ? now - loc.updated_at <= this.riderOfflineTtlMs : false;
    const distanceToTargetKm = loc
      ? Number(
          haversineKm(
            loc.lat,
            loc.lng,
            order.status === 'PICKED_UP' ? order.dropoff_lat : order.pickup_lat,
            order.status === 'PICKED_UP' ? order.dropoff_lng : order.pickup_lng
          ).toFixed(2)
        )
      : null;

    return {
      assigned: true,
      rider_id: order.rider_id,
      online,
      location: loc
        ? {
            lat: loc.lat,
            lng: loc.lng,
            speed_kmh: loc.speed_kmh,
            heading: loc.heading,
            last_ping_seconds_ago: Math.max(0, Math.round((now - loc.updated_at) / 1000)),
          }
        : null,
      distance_to_next_stop_km: distanceToTargetKm,
    };
  }

  async getDispatchDiagnostics(orderId: string) {
    const offers = await this.db.listOffersForOrder(orderId);
    const expiredCount = offers.filter((o) => o.status === 'EXPIRED').length;
    const rejectedCount = offers.filter((o) => o.status === 'REJECTED').length;
    const pendingOffer = offers.find((o) => o.status === 'PENDING') ?? null;
    const acceptedOffer = offers.find((o) => o.status === 'ACCEPTED') ?? null;

    return {
      order_id: orderId,
      total_attempts: offers.length,
      expired_offers: expiredCount,
      rejected_offers: rejectedCount,
      pending_offer: pendingOffer
        ? {
            offer_id: pendingOffer.id,
            rider_id: pendingOffer.rider_id,
            distance_km: pendingOffer.distance_km,
            expires_at: pendingOffer.expires_at,
          }
        : null,
      accepted_offer: acceptedOffer
        ? {
            offer_id: acceptedOffer.id,
            rider_id: acceptedOffer.rider_id,
            distance_km: acceptedOffer.distance_km,
            batched: Boolean(acceptedOffer.batched),
          }
        : null,
    };
  }

  async classifyDelay(orderId: string): Promise<DelayClassification> {
    const order = await this.db.getOrderById(orderId);
    if (!order) {
      return {
        reason: 'UNKNOWN',
        severity: 'LOW',
        summary: `Order ${orderId} was not found.`,
        evidence: {},
      };
    }

    return this.classifyOrderObject(order, await this.getDispatchDiagnostics(orderId));
  }

  private async classifyOrderObject(
    order: OrderRecord,
    dispatch: Awaited<ReturnType<SupportTools['getDispatchDiagnostics']>>
  ): Promise<DelayClassification> {
    const now = Date.now();

    if (order.status === 'CANCELLED') {
      return {
        reason: 'CANCELLED',
        severity: 'LOW',
        summary: order.cancel_reason
          ? `Order was cancelled: ${order.cancel_reason}`
          : 'Order was cancelled before completion.',
        evidence: { status: order.status, cancel_reason: order.cancel_reason },
      };
    }

    if (order.status === 'DELIVERED') {
      const totalMin = order.delivered_at
        ? Math.round((order.delivered_at - order.created_at) / 60000)
        : 0;
      return {
        reason: 'ON_TIME',
        severity: 'LOW',
        summary: `Order has been delivered (total elapsed time: ${totalMin} min).`,
        evidence: { status: order.status, total_minutes: totalMin },
      };
    }

    if (order.status === 'PLACED' && order.payment_status !== 'PAID') {
      const waitMin = Math.round((now - order.created_at) / 60000);
      return {
        reason: 'AWAITING_PAYMENT',
        severity: waitMin > 5 ? 'MEDIUM' : 'LOW',
        summary: `Order is waiting for payment confirmation (payment_status: ${order.payment_status}).`,
        evidence: { payment_status: order.payment_status, waiting_minutes: waitMin },
      };
    }

    if (order.status === 'ACCEPTED') {
      const prepMin = Math.round((now - (order.accepted_at ?? order.created_at)) / 60000);
      if (prepMin >= 15) {
        return {
          reason: 'KITCHEN_PREP_DELAY',
          severity: prepMin >= 25 ? 'HIGH' : 'MEDIUM',
          summary: `Restaurant has been preparing this order for ${prepMin} min (above normal SLA).`,
          evidence: { prep_minutes: prepMin },
        };
      }
      return {
        reason: 'ON_TIME',
        severity: 'LOW',
        summary: `Restaurant is preparing the order (${prepMin} min elapsed).`,
        evidence: { prep_minutes: prepMin },
      };
    }

    if (order.status === 'READY' && !order.rider_id) {
      const expiredOrRejected = dispatch.expired_offers + dispatch.rejected_offers;
      if (expiredOrRejected > 0) {
        return {
          reason: 'DISPATCH_TIMEOUT_CASCADE',
          severity: expiredOrRejected >= 2 ? 'HIGH' : 'MEDIUM',
          summary: `Dispatch cascaded through ${expiredOrRejected} expired/rejected rider offer(s).`,
          evidence: {
            expired_offers: dispatch.expired_offers,
            rejected_offers: dispatch.rejected_offers,
            pending_offer: dispatch.pending_offer,
          },
        };
      }
      const waitMin = Math.round((now - (order.ready_at ?? order.created_at)) / 60000);
      if (waitMin >= 3) {
        return {
          reason: 'NO_RIDER_AVAILABLE',
          severity: waitMin >= 7 ? 'HIGH' : 'MEDIUM',
          summary: `Food has been READY for ${waitMin} min with no rider assigned yet.`,
          evidence: { waiting_for_rider_minutes: waitMin, total_attempts: dispatch.total_attempts },
        };
      }
      return {
        reason: 'ON_TIME',
        severity: 'LOW',
        summary: `Food is READY and dispatch is actively offering it to the nearest rider.`,
        evidence: { total_attempts: dispatch.total_attempts, pending_offer: dispatch.pending_offer },
      };
    }

    if (order.status === 'READY' && order.rider_id) {
      const waitMin = Math.round((now - (order.assigned_at ?? order.ready_at ?? now)) / 60000);
      if (waitMin >= 6) {
        return {
          reason: 'PICKUP_DELAY',
          severity: 'MEDIUM',
          summary: `Rider ${order.rider_id} was assigned ${waitMin} min ago and has not picked up yet.`,
          evidence: { minutes_since_assignment: waitMin, rider_id: order.rider_id },
        };
      }
      return {
        reason: 'ON_TIME',
        severity: 'LOW',
        summary: `Rider ${order.rider_id} is heading to the restaurant for pickup.`,
        evidence: { rider_id: order.rider_id, minutes_since_assignment: waitMin },
      };
    }

    if (order.status === 'PICKED_UP') {
      const transitMin = Math.round((now - (order.picked_up_at ?? now)) / 60000);
      if (order.surge_multiplier > 1.25 || transitMin >= 20 || order.batched) {
        return {
          reason: 'TRAFFIC_OR_ROUTE_DELAY',
          severity: transitMin >= 30 ? 'HIGH' : 'MEDIUM',
          summary: `Order is en route (${transitMin} min in transit${order.surge_multiplier > 1 ? `, ${order.surge_multiplier}x surge` : ''}${order.batched ? ', batched route' : ''}).`,
          evidence: {
            transit_minutes: transitMin,
            surge_multiplier: order.surge_multiplier,
            batched: Boolean(order.batched),
          },
        };
      }
      return {
        reason: 'ON_TIME',
        severity: 'LOW',
        summary: `Rider ${order.rider_id} is on the way to drop-off (${transitMin} min elapsed).`,
        evidence: { transit_minutes: transitMin, eta_seconds: order.eta_seconds },
      };
    }

    return {
      reason: 'UNKNOWN',
      severity: 'LOW',
      summary: `Order status is ${order.status}.`,
      evidence: { status: order.status },
    };
  }
}
