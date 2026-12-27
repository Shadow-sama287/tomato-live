import { NearbyRider, RiderLocation } from '../../types/domain';
import { haversineKm, ILocationStore } from './types';

// Spatial grid bucket size: ~0.05 degrees (~5.5 km at equator)
const CELL_SIZE_DEG = 0.05;

function cellKey(lat: number, lng: number): string {
  const row = Math.floor(lat / CELL_SIZE_DEG);
  const col = Math.floor(lng / CELL_SIZE_DEG);
  return `${row}:${col}`;
}

export class MemoryGeoStore implements ILocationStore {
  public readonly driver = 'memory-geo' as const;
  private locations = new Map<string, RiderLocation>();
  private riderCells = new Map<string, string>();
  private cells = new Map<string, Set<string>>();

  async init(): Promise<void> {}
  async close(): Promise<void> {
    this.locations.clear();
    this.riderCells.clear();
    this.cells.clear();
  }

  async upsertLocation(
    riderId: string,
    lat: number,
    lng: number,
    heading: number | null = null,
    speedKmh: number | null = null,
    timestamp = Date.now()
  ): Promise<RiderLocation> {
    const loc: RiderLocation = {
      rider_id: riderId,
      lat,
      lng,
      heading,
      speed_kmh: speedKmh,
      updated_at: timestamp,
    };

    const nextCell = cellKey(lat, lng);
    const prevCell = this.riderCells.get(riderId);
    if (prevCell && prevCell !== nextCell) {
      const oldSet = this.cells.get(prevCell);
      if (oldSet) {
        oldSet.delete(riderId);
        if (oldSet.size === 0) this.cells.delete(prevCell);
      }
    }

    let bucket = this.cells.get(nextCell);
    if (!bucket) {
      bucket = new Set();
      this.cells.set(nextCell, bucket);
    }
    bucket.add(riderId);
    this.riderCells.set(riderId, nextCell);
    this.locations.set(riderId, loc);
    return loc;
  }

  async getLocation(riderId: string): Promise<RiderLocation | null> {
    return this.locations.get(riderId) ?? null;
  }

  async isOnline(riderId: string, ttlMs: number, now = Date.now()): Promise<boolean> {
    const loc = this.locations.get(riderId);
    if (!loc) return false;
    return now - loc.updated_at <= ttlMs;
  }

  async findNearestOnline(
    lat: number,
    lng: number,
    radiusKm: number,
    limit: number,
    ttlMs: number,
    now = Date.now()
  ): Promise<NearbyRider[]> {
    // Compute grid cell ring covering radiusKm (1 deg lat ~ 111 km)
    const degLat = radiusKm / 111;
    const degLng = radiusKm / Math.max(20, 111 * Math.cos((lat * Math.PI) / 180));
    const minRow = Math.floor((lat - degLat) / CELL_SIZE_DEG);
    const maxRow = Math.floor((lat + degLat) / CELL_SIZE_DEG);
    const minCol = Math.floor((lng - degLng) / CELL_SIZE_DEG);
    const maxCol = Math.floor((lng + degLng) / CELL_SIZE_DEG);

    const results: NearbyRider[] = [];
    for (let r = minRow; r <= maxRow; r++) {
      for (let c = minCol; c <= maxCol; c++) {
        const bucket = this.cells.get(`${r}:${c}`);
        if (!bucket) continue;
        for (const riderId of bucket) {
          const loc = this.locations.get(riderId);
          if (!loc) continue;
          if (now - loc.updated_at > ttlMs) continue;
          const dist = haversineKm(lat, lng, loc.lat, loc.lng);
          if (dist <= radiusKm) {
            results.push({ ...loc, distance_km: Number(dist.toFixed(4)) });
          }
        }
      }
    }

    results.sort((a, b) => a.distance_km - b.distance_km);
    return results.slice(0, limit);
  }

  async pruneStale(ttlMs: number, now = Date.now()): Promise<string[]> {
    const pruned: string[] = [];
    for (const [riderId, loc] of this.locations.entries()) {
      if (now - loc.updated_at > ttlMs) {
        pruned.push(riderId);
        const cell = this.riderCells.get(riderId);
        if (cell) {
          const bucket = this.cells.get(cell);
          if (bucket) {
            bucket.delete(riderId);
            if (bucket.size === 0) this.cells.delete(cell);
          }
          this.riderCells.delete(riderId);
        }
        this.locations.delete(riderId);
      }
    }
    return pruned;
  }

  async getAllOnline(ttlMs: number, now = Date.now()): Promise<RiderLocation[]> {
    const online: RiderLocation[] = [];
    for (const loc of this.locations.values()) {
      if (now - loc.updated_at <= ttlMs) {
        online.push(loc);
      }
    }
    return online;
  }

  async getAllTracked(): Promise<RiderLocation[]> {
    return Array.from(this.locations.values());
  }
}
