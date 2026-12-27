import React, { useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Cpu,
  Play,
  ShieldCheck,
  Truck,
  Zap,
} from 'lucide-react';
import { apiRequest, formatEta, shortId, statusBadgeClasses } from '../api';
import { ActivityItem, OpsOverview } from '../types';
import { CityMap } from './CityMap';

interface MissionControlProps {
  token: string;
  overview: OpsOverview;
  activity: ActivityItem[];
  selectedOrderId: string | null;
  onSelectOrder: (orderId: string) => void;
  onRefresh: () => void;
  onOpenTracking: (orderId: string) => void;
}

export const MissionControl: React.FC<MissionControlProps> = ({
  token,
  overview,
  activity,
  selectedOrderId,
  onSelectOrder,
  onRefresh,
  onOpenTracking,
}) => {
  const [simRunning, setSimRunning] = useState(false);
  const [simMsg, setSimMsg] = useState<string | null>(null);

  const runDemoBurst = async () => {
    setSimRunning(true);
    setSimMsg(null);
    try {
      const res = await apiRequest<{ ok: boolean; order_ids: string[]; message: string }>(
        '/api/ops/demo-burst',
        { method: 'POST', token }
      );
      setSimMsg(res.message);
      if (res.order_ids[0]) {
        onSelectOrder(res.order_ids[0]);
      }
      onRefresh();
    } catch (err) {
      setSimMsg(err instanceof Error ? err.message : 'Failed to start demo burst');
    } finally {
      setSimRunning(false);
    }
  };

  const { kpis } = overview;

  return (
    <div className="space-y-4">
      {/* Compact metrics ribbon */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-6">
        <MetricCell
          label="Total Orders"
          value={String(kpis.total_orders)}
          sub={`${kpis.status_counts.DELIVERED ?? 0} delivered`}
          icon={<Activity className="h-3.5 w-3.5 text-slate-400" />}
        />
        <MetricCell
          label="Online Riders"
          value={`${kpis.online_riders}/${kpis.total_riders}`}
          sub={`${kpis.busy_riders} assigned`}
          icon={<Truck className="h-3.5 w-3.5 text-emerald-400" />}
        />
        <MetricCell
          label="Queue Depth"
          value={String(kpis.queue_depth)}
          sub={overview.drivers.queue}
          icon={<Cpu className="h-3.5 w-3.5 text-sky-400" />}
        />
        <MetricCell
          label="Double Assigns"
          value={String(kpis.double_assignments)}
          sub={`${kpis.capacity_violations} cap violations`}
          highlight={kpis.double_assignments === 0 && kpis.capacity_violations === 0 ? 'ok' : 'error'}
          icon={<ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />}
        />
        <MetricCell
          label="Peak Surge"
          value={`${kpis.peak_surge.toFixed(2)}x`}
          sub={`${overview.surge_zones.length} active zones`}
          icon={<Zap className="h-3.5 w-3.5 text-amber-400" />}
        />
        <MetricCell
          label="Batched Orders"
          value={String(kpis.batched_orders)}
          sub="Route pairing active"
          icon={<CheckCircle2 className="h-3.5 w-3.5 text-indigo-400" />}
        />
      </div>

      {/* Main split: live map + action bar + activity feed */}
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <div className="space-y-3 xl:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#243248] bg-[#111827] px-4 py-3">
            <div>
              <h2 className="text-sm font-semibold text-white">Live Fleet &amp; Dispatch Grid</h2>
              <p className="text-xs text-slate-400">
                Real-time telemetry over SSE · Geo store:{' '}
                <span className="font-mono text-slate-300">{overview.drivers.location_store}</span> · DB:{' '}
                <span className="font-mono text-slate-300">{overview.drivers.database}</span>
              </p>
            </div>
            <button
              onClick={runDemoBurst}
              disabled={simRunning}
              className="inline-flex items-center gap-2 rounded-lg bg-[#E23744] px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-[#c92c38] disabled:opacity-50"
            >
              <Play className="h-3.5 w-3.5" />
              {simRunning ? 'Dispatching...' : 'Run 3-Order Live Burst'}
            </button>
          </div>

          {simMsg && (
            <div className="rounded-lg border border-emerald-800/60 bg-emerald-950/40 px-3.5 py-2 text-xs text-emerald-200">
              {simMsg}
            </div>
          )}

          <CityMap
            overview={overview}
            selectedOrderId={selectedOrderId}
            onSelectOrder={(id) => onSelectOrder(id)}
          />

          {/* Recent orders compact table */}
          <div className="overflow-hidden rounded-xl border border-[#243248] bg-[#111827]">
            <div className="flex items-center justify-between border-b border-[#243248] px-4 py-2.5">
              <h3 className="text-xs font-semibold text-slate-200">Active &amp; Recent Orders</h3>
              <span className="font-mono text-[11px] tabular-nums text-slate-500">
                showing {Math.min(overview.orders.length, 10)} of {overview.orders.length}
              </span>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#243248] bg-[#0e1524] text-[11px] text-slate-400">
                  <tr>
                    <th className="px-4 py-2 font-medium">Order</th>
                    <th className="px-3 py-2 font-medium">Status</th>
                    <th className="px-3 py-2 font-medium">Payment</th>
                    <th className="px-3 py-2 font-medium">Rider</th>
                    <th className="px-3 py-2 font-medium">ETA</th>
                    <th className="px-3 py-2 font-medium">Total</th>
                    <th className="px-4 py-2 text-right font-medium">Track</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1b273b]">
                  {overview.orders.slice(0, 10).map((order) => (
                    <tr
                      key={order.id}
                      onClick={() => onSelectOrder(order.id)}
                      className={`cursor-pointer transition hover:bg-[#182234] ${
                        order.id === selectedOrderId ? 'bg-[#182234]' : ''
                      }`}
                    >
                      <td className="px-4 py-2.5 font-mono text-[11px] text-slate-200">
                        {shortId(order.id)}
                        {order.batched && (
                          <span className="ml-1.5 rounded border border-indigo-700/70 bg-indigo-950/70 px-1 py-0.5 text-[10px] text-indigo-300">
                            BATCH
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <span
                          className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusBadgeClasses(order.status)}`}
                        >
                          {order.status}
                        </span>
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-300">
                        {order.payment_status}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] text-slate-400">
                        {shortId(order.rider_id)}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] tabular-nums text-slate-200">
                        {formatEta(order.eta_seconds)}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-[11px] tabular-nums text-slate-200">
                        ₹{order.total}
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            onOpenTracking(order.id);
                          }}
                          className="rounded border border-[#2d3e59] px-2 py-1 text-[11px] font-medium text-slate-200 transition hover:border-[#E23744] hover:text-white"
                        >
                          Inspect
                        </button>
                      </td>
                    </tr>
                  ))}
                  {overview.orders.length === 0 && (
                    <tr>
                      <td colSpan={7} className="px-4 py-8 text-center text-xs text-slate-500">
                        No orders yet. Click “Run 3-Order Live Burst” above or create one in Order Workbench.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Right rail: Surge zones + live activity */}
        <div className="space-y-4">
          <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
            <h3 className="text-xs font-semibold text-slate-200">Surge Zones</h3>
            <div className="mt-3 space-y-2">
              {overview.surge_zones.slice(0, 5).map((z) => (
                <div
                  key={z.zone_key}
                  className="flex items-center justify-between rounded-lg border border-[#1f2c42] bg-[#0e1524] px-3 py-2 text-xs"
                >
                  <div>
                    <div className="font-mono text-[11px] text-slate-300">Cell {z.zone_key}</div>
                    <div className="text-[11px] text-slate-500 tabular-nums">
                      {z.demand_orders} orders · {z.supply_riders} riders
                    </div>
                  </div>
                  <span
                    className={`rounded-full border px-2 py-0.5 font-mono text-[11px] font-semibold tabular-nums ${
                      z.surge_multiplier >= 1.5
                        ? 'border-rose-700/70 bg-rose-950/70 text-rose-300'
                        : z.surge_multiplier > 1
                          ? 'border-amber-700/70 bg-amber-950/70 text-amber-300'
                          : 'border-slate-700 bg-slate-800/70 text-slate-300'
                    }`}
                  >
                    {z.surge_multiplier.toFixed(2)}x
                  </span>
                </div>
              ))}
              {overview.surge_zones.length === 0 && (
                <p className="text-xs text-slate-500">No active demand cells yet.</p>
              )}
            </div>
          </div>

          <div className="flex h-[410px] flex-col rounded-xl border border-[#243248] bg-[#111827]">
            <div className="flex items-center justify-between border-b border-[#243248] px-4 py-2.5">
              <h3 className="text-xs font-semibold text-slate-200">Realtime Event Feed</h3>
              <span className="inline-flex items-center gap-1.5 text-[11px] text-emerald-400">
                <span className="animate-live-dot h-1.5 w-1.5 rounded-full bg-emerald-400" />
                Live
              </span>
            </div>
            <div className="flex-1 space-y-2 overflow-y-auto p-3">
              {activity.map((item) => (
                <div
                  key={item.id}
                  className="rounded-lg border border-[#1f2c42] bg-[#0e1524] px-3 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`font-mono text-[10px] uppercase tracking-wider ${
                        item.level === 'success'
                          ? 'text-emerald-400'
                          : item.level === 'warn'
                            ? 'text-amber-400'
                            : item.level === 'error'
                              ? 'text-rose-400'
                              : 'text-sky-400'
                      }`}
                    >
                      {item.category}
                    </span>
                    <span className="font-mono text-[10px] tabular-nums text-slate-500">
                      {new Date(item.timestamp).toLocaleTimeString()}
                    </span>
                  </div>
                  <p className="mt-1 text-[11px] leading-relaxed text-slate-300">{item.message}</p>
                </div>
              ))}
              {activity.length === 0 && (
                <div className="py-12 text-center text-xs text-slate-500">
                  Listening for dispatch, location, webhook, and status events...
                </div>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

interface MetricCellProps {
  label: string;
  value: string;
  sub: string;
  icon: React.ReactNode;
  highlight?: 'ok' | 'error';
}

const MetricCell: React.FC<MetricCellProps> = ({ label, value, sub, icon, highlight }) => (
  <div className="rounded-xl border border-[#243248] bg-[#111827] px-3.5 py-3">
    <div className="flex items-center justify-between">
      <span className="text-[11px] font-medium text-slate-400">{label}</span>
      {icon}
    </div>
    <div
      className={`mt-1.5 font-mono text-lg font-semibold tabular-nums ${
        highlight === 'ok'
          ? 'text-emerald-400'
          : highlight === 'error'
            ? 'text-rose-400'
            : 'text-white'
      }`}
    >
      {value}
    </div>
    <div className="mt-0.5 text-[11px] text-slate-500">{sub}</div>
  </div>
);
