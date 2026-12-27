import { v4 as uuidv4 } from 'uuid';
import { AppConfig } from '../../config';
import { IDatabaseRepository } from '../../infra/db';
import { ILocationStore } from '../../infra/location';
import { DispatchJob, IDispatchQueue } from '../../infra/queue';
import { RealtimeBroker } from '../../infra/realtime/broker';
import { evaluateBatchCompatibility } from './batching';
import { SurgeService } from './surge';

const EXPANDING_RADII_KM = [5, 10, 25];

export class DispatchWorker {
  private sweeperTimer: NodeJS.Timeout | null = null;
  private reaperTimer: NodeJS.Timeout | null = null;
  private running = false;

  // In-memory retry tracking for orders waiting for riders to come online
  private retryTimers = new Set<NodeJS.Timeout>();

  constructor(
    private db: IDatabaseRepository,
    private locationStore: ILocationStore,
    private queue: IDispatchQueue,
    private broker: RealtimeBroker,
    private surgeService: SurgeService,
    private cfg: AppConfig
  ) {}

  async start(): Promise<void> {
    this.running = true;
    await this.queue.start(async (job) => {
      await this.handleJob(job);
    });

    // 1-second timeout sweeper guarantees stale offers expire even across restarts
    this.sweeperTimer = setInterval(() => {
      void this.sweepExpiredOffers();
    }, 1000);
    this.sweeperTimer.unref?.();

    // 5-second reaper evicts riders silent > riderOfflineSeconds (default 60s)
    this.reaperTimer = setInterval(() => {
      void this.reapOfflineRiders();
    }, 5000);
    this.reaperTimer.unref?.();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.sweeperTimer) {
      clearInterval(this.sweeperTimer);
      this.sweeperTimer = null;
    }
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    for (const t of this.retryTimers) {
      clearTimeout(t);
    }
    this.retryTimers.clear();
    await this.queue.stop();
  }

  async enqueueOrderDispatch(
    orderId: string,
    options: { attempt?: number; excludedRiderIds?: string[]; reason?: string; delayMs?: number } = {}
  ): Promise<void> {
    await this.queue.enqueue(
      {
        type: 'DISPATCH_ORDER',
        order_id: orderId,
        attempt: options.attempt ?? 1,
        excluded_rider_ids: options.excludedRiderIds ?? [],
        reason: options.reason ?? 'order_ready',
        enqueued_at: Date.now(),
      },
      options.delayMs ?? 0
    );
  }

  private async handleJob(job: DispatchJob): Promise<void> {
    if (!this.running) return;
    if (job.type === 'DISPATCH_ORDER') {
      await this.processDispatchOrder(
        job.order_id,
        job.attempt ?? 1,
        job.excluded_rider_ids ?? [],
        job.reason
      );
    } else if (job.type === 'CHECK_OFFER_TIMEOUT') {
      await this.sweepExpiredOffers();
    }
  }

  private async processDispatchOrder(
    orderId: string,
    attempt: number,
    excludedRiderIds: string[],
    reason?: string
  ): Promise<void> {
    const order = await this.db.getOrderById(orderId);
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return;
    }

    const now = Date.now();
    const ttlMs = this.cfg.riderOfflineSeconds * 1000;
    const previousOffers = await this.db.listOffersForOrder(orderId);

    // Avoid duplicate offer if one is already pending or accepted
    if (previousOffers.some((o) => o.status === 'ACCEPTED' || (o.status === 'PENDING' && o.expires_at > now))) {
      return;
    }

    const excluded = new Set(excludedRiderIds);
    for (const prev of previousOffers) {
      if (prev.status === 'REJECTED' || prev.status === 'EXPIRED') {
        excluded.add(prev.rider_id);
      }
    }

    const surgeMultiplier = await this.surgeService.getMultiplierAt(
      order.pickup_lat,
      order.pickup_lng
    );

    // Search expanding radii for the nearest eligible online rider with spare capacity
    let chosen: { rider_id: string; distance_km: number; batched: boolean; score: number } | null = null;
    const allRiderRecords = new Map(
      (await this.db.listUsersByRole('rider')).map((r) => [r.id, r])
    );

    for (const radiusKm of EXPANDING_RADII_KM) {
      const nearby = await this.locationStore.findNearestOnline(
        order.pickup_lat,
        order.pickup_lng,
        radiusKm,
        40,
        ttlMs,
        now
      );

      const candidates: Array<{ rider_id: string; distance_km: number; batched: boolean; score: number }> = [];

      for (const n of nearby) {
        if (excluded.has(n.rider_id)) continue;
        const rider = allRiderRecords.get(n.rider_id);
        if (!rider || rider.active_orders >= rider.capacity) continue;

        let batched = false;
        let score = n.distance_km;

        // Surge-aware & batching score adjustment
        if (rider.active_orders > 0 && this.cfg.batchingEnabled) {
          const activeOrders = await this.db.listActiveOrdersForRider(rider.id);
          const batchEval = evaluateBatchCompatibility(
            activeOrders,
            order,
            this.cfg.batchPickupRadiusKm,
            this.cfg.batchMaxDetourKm
          );
          if (!batchEval.eligible) {
            // Do not overload rider with incompatible detour route
            continue;
          }
          batched = true;
          // Slight bonus for efficient route batching during surge
          score = Math.max(0.05, n.distance_km - (surgeMultiplier >= 1.25 ? 0.45 : 0.15));
        }

        // During surge, slightly prioritize riders with more free capacity
        const freeSlots = rider.capacity - rider.active_orders;
        if (surgeMultiplier > 1.0 && freeSlots > 1) {
          score -= 0.1;
        }

        candidates.push({ rider_id: n.rider_id, distance_km: n.distance_km, batched, score });
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => a.score - b.score || a.distance_km - b.distance_km);
        chosen = candidates[0];
        break;
      }
    }

    if (!chosen) {
      // If we excluded everyone, allow a second wave retry after delay (in case riders freed up)
      if (attempt <= 10) {
        this.broker.publishOps({
          type: 'ops_activity',
          level: 'warn',
          category: 'dispatch',
          message: `No eligible rider for order ${order.id.slice(0, 8)} (attempt ${attempt}, ${reason ?? 'retry'}). Scheduling retry.`,
          order_id: order.id,
          timestamp: now,
        });
        await this.enqueueOrderDispatch(order.id, {
          attempt: attempt + 1,
          // Reset exclusions only after exhaustive pass so rejected riders get a fresh chance later
          excludedRiderIds: attempt >= 3 ? [] : Array.from(excluded),
          reason: 'no_rider_available',
          delayMs: 2500,
        });
      }
      return;
    }

    const offerId = uuidv4();
    const expiresAt = now + this.cfg.offerTimeoutSeconds * 1000;
    const result = await this.db.createPendingOffer({
      id: offerId,
      order_id: order.id,
      rider_id: chosen.rider_id,
      attempt_number: attempt,
      distance_km: chosen.distance_km,
      batched: chosen.batched,
      surge_multiplier: surgeMultiplier,
      expires_at: expiresAt,
      now,
    });

    if (!result.offer) {
      if (result.reason === 'RIDER_AT_CAPACITY') {
        await this.enqueueOrderDispatch(order.id, {
          attempt: attempt + 1,
          excludedRiderIds: [...excluded, chosen.rider_id],
          reason: 'rider_capacity_race',
        });
      }
      return;
    }

    this.broker.publishOrder(order.id, {
      type: 'offer',
      order_id: order.id,
      offer_id: result.offer.id,
      rider_id: chosen.rider_id,
      status: 'PENDING',
      distance_km: chosen.distance_km,
      expires_at: expiresAt,
      batched: chosen.batched,
      timestamp: now,
    });

    this.broker.publishOps({
      type: 'ops_activity',
      level: 'info',
      category: 'dispatch',
      message: `Offered order ${order.id.slice(0, 8)} to ${chosen.rider_id} (${chosen.distance_km.toFixed(2)} km${chosen.batched ? ', BATCH' : ''}${surgeMultiplier > 1 ? `, ${surgeMultiplier}x` : ''})`,
      order_id: order.id,
      rider_id: chosen.rider_id,
      timestamp: now,
    });

    // Schedule delayed timeout check slightly after expires_at
    await this.queue.enqueue(
      {
        type: 'CHECK_OFFER_TIMEOUT',
        offer_id: result.offer.id,
        order_id: order.id,
        enqueued_at: now,
      },
      this.cfg.offerTimeoutSeconds * 1000 + 80
    );
  }

  async sweepExpiredOffers(): Promise<number> {
    if (!this.running) return 0;
    const now = Date.now();
    const expired = await this.db.expireStaleOffers(now);
    for (const offer of expired) {
      this.broker.publishOrder(offer.order_id, {
        type: 'offer',
        order_id: offer.order_id,
        offer_id: offer.id,
        rider_id: offer.rider_id,
        status: 'EXPIRED',
        distance_km: offer.distance_km,
        expires_at: offer.expires_at,
        batched: Boolean(offer.batched),
        timestamp: now,
      });

      this.broker.publishOps({
        type: 'ops_activity',
        level: 'warn',
        category: 'timeout',
        message: `Offer ${offer.id.slice(0, 8)} to ${offer.rider_id} timed out — cascading order ${offer.order_id.slice(0, 8)} to next rider`,
        order_id: offer.order_id,
        rider_id: offer.rider_id,
        timestamp: now,
      });

      await this.enqueueOrderDispatch(offer.order_id, {
        attempt: offer.attempt_number + 1,
        excludedRiderIds: [offer.rider_id],
        reason: 'offer_timeout',
      });
    }
    return expired.length;
  }

  async reapOfflineRiders(): Promise<string[]> {
    if (!this.running) return [];
    const now = Date.now();
    const ttlMs = this.cfg.riderOfflineSeconds * 1000;
    const pruned = await this.locationStore.pruneStale(ttlMs, now);
    for (const riderId of pruned) {
      this.broker.publishOps({
        type: 'ops_rider_offline',
        rider_id: riderId,
        timestamp: now,
      });
      this.broker.publishOps({
        type: 'ops_activity',
        level: 'warn',
        category: 'location',
        message: `Rider ${riderId} silent >${this.cfg.riderOfflineSeconds}s — marked offline`,
        rider_id: riderId,
        timestamp: now,
      });
    }
    return pruned;
  }
}
