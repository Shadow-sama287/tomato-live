import { haversineKm, ILocationStore } from '../../infra/location';
import { IDatabaseRepository } from '../../infra/db';

export interface SurgeZoneSnapshot {
  zone_key: string;
  center_lat: number;
  center_lng: number;
  demand_orders: number;
  supply_riders: number;
  ratio: number;
  surge_multiplier: number;
  label: 'NORMAL' | 'ELEVATED' | 'HIGH' | 'PEAK';
}

const ZONE_SIZE = 0.04;

function zoneKey(lat: number, lng: number): string {
  const row = Math.floor(lat / ZONE_SIZE);
  const col = Math.floor(lng / ZONE_SIZE);
  return `${row}:${col}`;
}

function zoneCenter(key: string): { lat: number; lng: number } {
  const [r, c] = key.split(':').map(Number);
  return {
    lat: Number(((r + 0.5) * ZONE_SIZE).toFixed(4)),
    lng: Number(((c + 0.5) * ZONE_SIZE).toFixed(4)),
  };
}

export class SurgeService {
  constructor(
    private db: IDatabaseRepository,
    private locationStore: ILocationStore,
    private riderOfflineTtlMs: number
  ) {}

  private computeMultiplier(demand: number, supply: number): { multiplier: number; ratio: number; label: SurgeZoneSnapshot['label'] } {
    const ratio = supply === 0 ? (demand > 0 ? demand * 2 : 0) : demand / supply;
    let multiplier = 1.0;
    let label: SurgeZoneSnapshot['label'] = 'NORMAL';
    if (ratio >= 2.5) {
      multiplier = 2.0;
      label = 'PEAK';
    } else if (ratio >= 1.75) {
      multiplier = 1.5;
      label = 'HIGH';
    } else if (ratio >= 1.2) {
      multiplier = 1.25;
      label = 'ELEVATED';
    }
    return { multiplier, ratio: Number(ratio.toFixed(2)), label };
  }

  async getMultiplierAt(lat: number, lng: number): Promise<number> {
    const nearbyRiders = await this.locationStore.findNearestOnline(
      lat,
      lng,
      4.0,
      200,
      this.riderOfflineTtlMs
    );
    const activeOrders = await this.db.listOrders({ limit: 300 });
    const demand = activeOrders.filter(
      (o) =>
        (o.status === 'PLACED' || o.status === 'ACCEPTED' || o.status === 'READY') &&
        haversineKm(lat, lng, o.pickup_lat, o.pickup_lng) <= 4.0
    ).length;

    const { multiplier } = this.computeMultiplier(demand, nearbyRiders.length);
    return multiplier;
  }

  async getZonesSnapshot(): Promise<SurgeZoneSnapshot[]> {
    const [activeOrders, onlineRiders] = await Promise.all([
      this.db.listOrders({ limit: 400 }),
      this.locationStore.getAllOnline(this.riderOfflineTtlMs),
    ]);

    const demandByZone = new Map<string, number>();
    const supplyByZone = new Map<string, number>();
    const allZones = new Set<string>();

    for (const o of activeOrders) {
      if (o.status === 'DELIVERED' || o.status === 'CANCELLED') continue;
      const k = zoneKey(o.pickup_lat, o.pickup_lng);
      allZones.add(k);
      demandByZone.set(k, (demandByZone.get(k) ?? 0) + 1);
    }

    for (const r of onlineRiders) {
      const k = zoneKey(r.lat, r.lng);
      allZones.add(k);
      supplyByZone.set(k, (supplyByZone.get(k) ?? 0) + 1);
    }

    const snapshots: SurgeZoneSnapshot[] = [];
    for (const k of allZones) {
      const demand = demandByZone.get(k) ?? 0;
      const supply = supplyByZone.get(k) ?? 0;
      const center = zoneCenter(k);
      const { multiplier, ratio, label } = this.computeMultiplier(demand, supply);
      snapshots.push({
        zone_key: k,
        center_lat: center.lat,
        center_lng: center.lng,
        demand_orders: demand,
        supply_riders: supply,
        ratio,
        surge_multiplier: multiplier,
        label,
      });
    }

    snapshots.sort((a, b) => b.surge_multiplier - a.surge_multiplier || b.demand_orders - a.demand_orders);
    return snapshots;
  }
}
