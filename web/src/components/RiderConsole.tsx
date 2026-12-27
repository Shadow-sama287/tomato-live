import React, { useEffect, useState } from 'react';
import { Check, MapPin, RefreshCw, X } from 'lucide-react';
import { apiRequest, shortId } from '../api';
import { OpsOverview, RiderOfferDTO } from '../types';

interface RiderConsoleProps {
  token: string;
  overview: OpsOverview;
  onRefresh: () => void;
}

export const RiderConsole: React.FC<RiderConsoleProps> = ({ token, overview, onRefresh }) => {
  const [riderId, setRiderId] = useState(overview.riders[0]?.id ?? '');
  const [offers, setOffers] = useState<RiderOfferDTO[]>([]);
  const [lat, setLat] = useState('12.9716');
  const [lng, setLng] = useState('77.6380');
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const selectedRider = overview.riders.find((r) => r.id === riderId) ?? overview.riders[0];

  useEffect(() => {
    if (!riderId && overview.riders[0]?.id) {
      setRiderId(overview.riders[0].id);
    }
  }, [overview.riders, riderId]);

  useEffect(() => {
    if (selectedRider?.lat != null && selectedRider?.lng != null) {
      setLat(selectedRider.lat.toFixed(6));
      setLng(selectedRider.lng.toFixed(6));
    }
  }, [riderId]);

  const loadOffers = async (id: string) => {
    if (!id) return;
    try {
      const res = await apiRequest<{ offers: RiderOfferDTO[] }>(`/api/riders/${id}/offers`, {
        token,
      });
      setOffers(res.offers);
    } catch {
      setOffers([]);
    }
  };

  useEffect(() => {
    if (riderId) void loadOffers(riderId);
  }, [riderId, overview.timestamp]);

  const sendPing = async (deltaLat = 0, deltaLng = 0) => {
    if (!riderId) return;
    setBusy(true);
    const nextLat = Number((Number(lat) + deltaLat).toFixed(6));
    const nextLng = Number((Number(lng) + deltaLng).toFixed(6));
    setLat(String(nextLat));
    setLng(String(nextLng));
    try {
      const res = await apiRequest<{ active_orders_updated: Array<{ order_id: string }> }>(
        `/api/riders/${riderId}/location`,
        {
          method: 'POST',
          token,
          body: JSON.stringify({ lat: nextLat, lng: nextLng, speed_kmh: 24, heading: 90 }),
        }
      );
      setStatusMsg(
        `GPS ping ingested (${nextLat}, ${nextLng}). Updated ${res.active_orders_updated.length} active order ETA(s).`
      );
      onRefresh();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : 'Ping failed');
    } finally {
      setBusy(false);
    }
  };

  const respondOffer = async (offerId: string, action: 'accept' | 'reject') => {
    if (!riderId) return;
    setBusy(true);
    try {
      await apiRequest(`/api/riders/${riderId}/offers/${offerId}/${action}`, {
        method: 'POST',
        token,
      });
      setStatusMsg(
        action === 'accept'
          ? `Offer ${shortId(offerId)} accepted atomically!`
          : `Offer ${shortId(offerId)} rejected — cascaded to next rider.`
      );
      await loadOffers(riderId);
      onRefresh();
    } catch (err) {
      setStatusMsg(err instanceof Error ? err.message : `Offer ${action} failed`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      <div className="rounded-xl border border-[#243248] bg-[#111827] p-4 lg:col-span-5">
        <h2 className="text-sm font-semibold text-white">Rider Fleet</h2>
        <div className="mt-3 max-h-[420px] space-y-2 overflow-y-auto pr-1">
          {overview.riders.slice(0, 40).map((r) => (
            <button
              key={r.id}
              onClick={() => setRiderId(r.id)}
              className={`flex w-full items-center justify-between rounded-lg border px-3 py-2.5 text-left text-xs transition ${
                r.id === riderId
                  ? 'border-[#E23744] bg-[#182234]'
                  : 'border-[#1f2c42] bg-[#0e1524] hover:border-[#324563]'
              }`}
            >
              <div>
                <div className="font-medium text-slate-100">{r.name}</div>
                <div className="font-mono text-[10px] text-slate-500">{r.id}</div>
              </div>
              <div className="text-right">
                <div
                  className={`inline-flex items-center gap-1 text-[10px] font-medium ${
                    r.online ? 'text-emerald-400' : 'text-slate-500'
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${r.online ? 'bg-emerald-400' : 'bg-slate-600'}`}
                  />
                  {r.online ? 'Online' : 'Offline'}
                </div>
                <div className="font-mono text-[11px] tabular-nums text-slate-300">
                  {r.active_orders}/{r.capacity} load
                </div>
              </div>
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-4 lg:col-span-7">
        {statusMsg && (
          <div className="rounded-lg border border-sky-800/70 bg-sky-950/40 px-3.5 py-2 text-xs text-sky-200">
            {statusMsg}
          </div>
        )}

        <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
          <h3 className="text-sm font-semibold text-white">
            GPS Telemetry — {selectedRider?.name ?? 'Select Rider'}
          </h3>
          <p className="mt-0.5 text-xs text-slate-400">
            High-frequency writes to <code className="font-mono text-slate-300">POST /api/riders/:id/location</code>. Riders silent &gt;60s go offline.
          </p>

          <div className="mt-3 grid grid-cols-2 gap-3 text-xs">
            <label className="block">
              <span className="mb-1 block text-slate-400">Latitude</span>
              <input
                value={lat}
                onChange={(e) => setLat(e.target.value)}
                className="w-full rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 font-mono text-slate-100"
              />
            </label>
            <label className="block">
              <span className="mb-1 block text-slate-400">Longitude</span>
              <input
                value={lng}
                onChange={(e) => setLng(e.target.value)}
                className="w-full rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 font-mono text-slate-100"
              />
            </label>
          </div>

          <div className="mt-3 flex flex-wrap gap-2">
            <button
              onClick={() => sendPing(0, 0)}
              disabled={busy || !riderId}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#E23744] px-3.5 py-2 text-xs font-semibold text-white hover:bg-[#c92c38] disabled:opacity-50"
            >
              <MapPin className="h-3.5 w-3.5" />
              Send Heartbeat Ping
            </button>
            <button
              onClick={() => sendPing(0.0015, 0.0012)}
              disabled={busy || !riderId}
              className="rounded-lg border border-[#324563] bg-[#182234] px-3 py-2 text-xs font-medium text-slate-200 hover:border-[#E23744]"
            >
              Nudge NE (+180m)
            </button>
            <button
              onClick={() => sendPing(-0.0015, -0.0012)}
              disabled={busy || !riderId}
              className="rounded-lg border border-[#324563] bg-[#182234] px-3 py-2 text-xs font-medium text-slate-200 hover:border-[#E23744]"
            >
              Nudge SW (-180m)
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold text-white">Pending Dispatch Offers</h3>
            <button
              onClick={() => loadOffers(riderId)}
              className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
            >
              <RefreshCw className="h-3 w-3" />
              Refresh
            </button>
          </div>

          <div className="mt-3 space-y-2">
            {offers.map((off) => (
              <div
                key={off.offer_id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-800/60 bg-amber-950/20 px-3.5 py-3 text-xs"
              >
                <div>
                  <div className="font-mono text-slate-100">
                    Order {shortId(off.order_id)}
                    {off.batched && (
                      <span className="ml-2 rounded border border-indigo-700/70 bg-indigo-950/70 px-1.5 py-0.5 text-[10px] text-indigo-300">
                        BATCH
                      </span>
                    )}
                  </div>
                  <div className="mt-0.5 text-[11px] text-slate-400 tabular-nums">
                    {off.distance_km.toFixed(2)} km away · expires in{' '}
                    <span className="font-mono font-semibold text-amber-300">
                      {off.seconds_remaining}s
                    </span>
                  </div>
                </div>
                <div className="flex gap-2">
                  <button
                    onClick={() => respondOffer(off.offer_id, 'accept')}
                    disabled={busy}
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    <Check className="h-3.5 w-3.5" />
                    Accept
                  </button>
                  <button
                    onClick={() => respondOffer(off.offer_id, 'reject')}
                    disabled={busy}
                    className="inline-flex items-center gap-1 rounded-lg border border-rose-700/70 bg-rose-950/60 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-900/60 disabled:opacity-50"
                  >
                    <X className="h-3.5 w-3.5" />
                    Reject
                  </button>
                </div>
              </div>
            ))}
            {offers.length === 0 && (
              <p className="py-8 text-center text-xs text-slate-500">
                No pending offers for this rider right now.
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
