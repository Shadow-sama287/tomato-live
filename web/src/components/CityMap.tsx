import React, { useMemo } from 'react';
import { OpsOverview } from '../types';

interface CityMapProps {
  overview: OpsOverview;
  selectedOrderId: string | null;
  onSelectOrder: (orderId: string) => void;
}

const WIDTH = 820;
const HEIGHT = 430;
const PAD = 38;

export const CityMap: React.FC<CityMapProps> = ({ overview, selectedOrderId, onSelectOrder }) => {
  const bounds = useMemo(() => {
    const lats: number[] = [];
    const lngs: number[] = [];

    for (const r of overview.restaurants) {
      if (r.lat != null && r.lng != null) {
        lats.push(r.lat);
        lngs.push(r.lng);
      }
    }
    for (const r of overview.riders) {
      if (r.lat != null && r.lng != null) {
        lats.push(r.lat);
        lngs.push(r.lng);
      }
    }
    for (const o of overview.orders) {
      lats.push(o.pickup_location.lat, o.dropoff_location.lat);
      lngs.push(o.pickup_location.lng, o.dropoff_location.lng);
    }

    if (lats.length === 0) {
      return { minLat: 12.92, maxLat: 13.0, minLng: 77.59, maxLng: 77.66 };
    }

    let minLat = Math.min(...lats);
    let maxLat = Math.max(...lats);
    let minLng = Math.min(...lngs);
    let maxLng = Math.max(...lngs);

    const latSpan = Math.max(0.025, maxLat - minLat);
    const lngSpan = Math.max(0.025, maxLng - minLng);

    return {
      minLat: minLat - latSpan * 0.14,
      maxLat: maxLat + latSpan * 0.14,
      minLng: minLng - lngSpan * 0.14,
      maxLng: maxLng + lngSpan * 0.14,
    };
  }, [overview]);

  const project = (lat: number, lng: number) => {
    const x =
      PAD + ((lng - bounds.minLng) / (bounds.maxLng - bounds.minLng)) * (WIDTH - PAD * 2);
    const y =
      HEIGHT -
      PAD -
      ((lat - bounds.minLat) / (bounds.maxLat - bounds.minLat)) * (HEIGHT - PAD * 2);
    return { x, y };
  };

  const activeOrders = overview.orders.filter(
    (o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED'
  );

  return (
    <div className="relative w-full overflow-hidden rounded-xl border border-[#243248] bg-[#0d131f]">
      <div className="flex items-center justify-between border-b border-[#243248] px-4 py-2.5 text-xs text-slate-400">
        <div className="flex items-center gap-4">
          <span className="font-medium text-slate-200">Bengaluru Dispatch Grid</span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-sm bg-amber-400" />
            Restaurant
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-emerald-400" />
            Rider (free)
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2.5 w-2.5 rounded-full bg-[#E23744]" />
            Rider (busy)
          </span>
          <span className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rotate-45 bg-sky-400" />
            Drop-off
          </span>
        </div>
        <span className="font-mono text-[11px] tabular-nums text-slate-500">
          {overview.kpis.online_riders} online · {activeOrders.length} active routes
        </span>
      </div>

      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        className="block h-[360px] w-full sm:h-[400px]"
        role="img"
        aria-label="Live dispatch coordinate map showing restaurants, riders, and active delivery routes"
      >
        <defs>
          <pattern id="grid" width="48" height="48" patternUnits="userSpaceOnUse">
            <path
              d="M 48 0 L 0 0 0 48"
              fill="none"
              stroke="#1a2436"
              strokeWidth="1"
            />
          </pattern>
        </defs>
        <rect width={WIDTH} height={HEIGHT} fill="url(#grid)" />

        {/* Subtle surge heat circles */}
        {overview.surge_zones
          .filter((z) => z.surge_multiplier > 1.0)
          .map((z) => {
            const p = project(z.center_lat, z.center_lng);
            return (
              <circle
                key={z.zone_key}
                cx={p.x}
                cy={p.y}
                r={56}
                fill={z.surge_multiplier >= 1.5 ? 'rgba(226,55,68,0.12)' : 'rgba(245,158,11,0.10)'}
                stroke={z.surge_multiplier >= 1.5 ? 'rgba(226,55,68,0.3)' : 'rgba(245,158,11,0.25)'}
                strokeDasharray="4 4"
              />
            );
          })}

        {/* Active order route lines */}
        {activeOrders.map((order) => {
          const pickup = project(order.pickup_location.lat, order.pickup_location.lng);
          const drop = project(order.dropoff_location.lat, order.dropoff_location.lng);
          const isSelected = order.id === selectedOrderId;
          const stroke = isSelected
            ? '#E23744'
            : order.batched
              ? '#818cf8'
              : order.status === 'PICKED_UP'
                ? '#38bdf8'
                : '#475569';

          return (
            <g
              key={order.id}
              onClick={() => onSelectOrder(order.id)}
              className="cursor-pointer"
            >
              <line
                x1={pickup.x}
                y1={pickup.y}
                x2={drop.x}
                y2={drop.y}
                stroke={stroke}
                strokeWidth={isSelected ? 2.5 : 1.5}
                strokeDasharray={order.status === 'PICKED_UP' ? 'none' : '5 4'}
                opacity={isSelected ? 1 : 0.65}
              />
              {order.rider_location && (
                <line
                  x1={project(order.rider_location.lat, order.rider_location.lng).x}
                  y1={project(order.rider_location.lat, order.rider_location.lng).y}
                  x2={order.status === 'PICKED_UP' ? drop.x : pickup.x}
                  y2={order.status === 'PICKED_UP' ? drop.y : pickup.y}
                  stroke="#E23744"
                  strokeWidth={isSelected ? 2.2 : 1.3}
                  opacity={0.8}
                />
              )}
              <rect
                x={drop.x - 4}
                y={drop.y - 4}
                width={8}
                height={8}
                transform={`rotate(45 ${drop.x} ${drop.y})`}
                fill={isSelected ? '#E23744' : '#38bdf8'}
              />
            </g>
          );
        })}

        {/* Restaurants */}
        {overview.restaurants.map((rest) => {
          if (rest.lat == null || rest.lng == null) return null;
          const p = project(rest.lat, rest.lng);
          return (
            <g key={rest.id}>
              <rect
                x={p.x - 6}
                y={p.y - 6}
                width={12}
                height={12}
                rx={2.5}
                fill="#f59e0b"
                stroke="#0b0f17"
                strokeWidth={2}
              />
              <text
                x={p.x}
                y={p.y - 11}
                textAnchor="middle"
                fill="#cbd5e1"
                fontSize="10"
                fontWeight="500"
              >
                {rest.name.split(' ')[0]}
              </text>
            </g>
          );
        })}

        {/* Riders */}
        {overview.riders.slice(0, 120).map((rider) => {
          if (rider.lat == null || rider.lng == null) return null;
          const p = project(rider.lat, rider.lng);
          const color = !rider.online
            ? '#475569'
            : rider.active_orders > 0
              ? '#E23744'
              : '#10b981';

          return (
            <g
              key={rider.id}
              style={{ transition: 'transform 600ms cubic-bezier(0.22, 1, 0.36, 1)' }}
              transform={`translate(${p.x}, ${p.y})`}
            >
              <circle
                r={rider.active_orders > 0 ? 7.5 : 5.5}
                fill={color}
                stroke="#0b0f17"
                strokeWidth={2}
              />
              {rider.online && rider.capacity > 0 && (
                <text
                  y={17}
                  textAnchor="middle"
                  fill="#94a3b8"
                  fontSize="9"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {rider.active_orders}/{rider.capacity}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
};
