import React, { useEffect, useState } from 'react';
import {
  ArrowRight,
  CreditCard,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
} from 'lucide-react';
import { apiRequest, formatEta, shortId, statusBadgeClasses } from '../api';
import { OpsOverview, OrderDTO, OrderStatus } from '../types';

interface OrderWorkbenchProps {
  token: string;
  overview: OpsOverview;
  selectedOrderId: string | null;
  onSelectOrder: (id: string) => void;
  onRefresh: () => void;
}

const NEXT_STEPS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export const OrderWorkbench: React.FC<OrderWorkbenchProps> = ({
  token,
  overview,
  selectedOrderId,
  onSelectOrder,
  onRefresh,
}) => {
  const [restaurantId, setRestaurantId] = useState(overview.restaurants[0]?.id ?? '');
  const [itemName, setItemName] = useState('Masala Dosa Combo');
  const [itemPrice, setItemPrice] = useState('320');
  const [idemKey, setIdemKey] = useState(`idem-${Date.now().toString(36)}`);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [detail, setDetail] = useState<OrderDTO | null>(null);

  useEffect(() => {
    if (!restaurantId && overview.restaurants[0]?.id) {
      setRestaurantId(overview.restaurants[0].id);
    }
  }, [overview.restaurants, restaurantId]);

  const loadOrderDetail = async (orderId: string) => {
    try {
      const data = await apiRequest<OrderDTO>(`/api/orders/${orderId}`, { token });
      setDetail(data);
    } catch {
      setDetail(null);
    }
  };

  useEffect(() => {
    if (selectedOrderId) {
      void loadOrderDetail(selectedOrderId);
    }
  }, [selectedOrderId, overview.timestamp]);

  const createOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setFeedback(null);
    try {
      const price = Math.max(1, Number(itemPrice) || 250);
      const order = await apiRequest<OrderDTO>('/api/orders', {
        method: 'POST',
        token,
        headers: idemKey.trim() ? { 'Idempotency-Key': idemKey.trim() } : {},
        body: JSON.stringify({
          restaurant_id: restaurantId || undefined,
          items: [{ name: itemName || 'Chef Special', quantity: 1, price }],
          total: price,
        }),
      });
      setFeedback({
        kind: 'ok',
        text: `Order ${shortId(order.id)} returned (status=${order.status}, total=₹${order.total}). Re-submit with same Idempotency-Key to confirm replay protection.`,
      });
      onSelectOrder(order.id);
      onRefresh();
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Order creation failed' });
    } finally {
      setBusy(false);
    }
  };

  const simulatePayment = async (forged: boolean) => {
    if (!detail) return;
    setBusy(true);
    setFeedback(null);
    try {
      const res = await apiRequest<{ event_id: string; payment_status: string }>(
        '/api/payments/simulate',
        {
          method: 'POST',
          token,
          body: JSON.stringify({ order_id: detail.id, forged, type: 'payment.succeeded' }),
        }
      );
      setFeedback({
        kind: 'ok',
        text: `Signed webhook ${res.event_id} verified! payment_status=${res.payment_status}.`,
      });
      await loadOrderDetail(detail.id);
      onRefresh();
    } catch (err) {
      setFeedback({
        kind: 'err',
        text: forged
          ? `Expected block: ${err instanceof Error ? err.message : 'Forged signature rejected'}`
          : err instanceof Error
            ? err.message
            : 'Webhook failed',
      });
    } finally {
      setBusy(false);
    }
  };

  const transition = async (target: OrderStatus) => {
    if (!detail) return;
    setBusy(true);
    setFeedback(null);
    try {
      const updated = await apiRequest<OrderDTO>(`/api/orders/${detail.id}/status`, {
        method: 'POST',
        token,
        body: JSON.stringify({ status: target }),
      });
      setFeedback({
        kind: 'ok',
        text: `Transitioned to ${updated.status}.${target === 'READY' ? ' Async dispatch job enqueued.' : ''}`,
      });
      await loadOrderDetail(detail.id);
      onRefresh();
    } catch (err) {
      setFeedback({ kind: 'err', text: err instanceof Error ? err.message : 'Transition rejected' });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Left: Create order + order list */}
      <div className="space-y-4 lg:col-span-5">
        <form
          onSubmit={createOrder}
          className="space-y-3 rounded-xl border border-[#243248] bg-[#111827] p-4"
        >
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Create Order</h2>
            <button
              type="button"
              onClick={() => setIdemKey(`idem-${Date.now().toString(36)}`)}
              className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-white"
            >
              <RefreshCw className="h-3 w-3" />
              New key
            </button>
          </div>

          <div className="space-y-2.5 text-xs">
            <label className="block">
              <span className="mb-1 block text-slate-400">Restaurant</span>
              <select
                value={restaurantId}
                onChange={(e) => setRestaurantId(e.target.value)}
                className="w-full rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 text-slate-100"
              >
                {overview.restaurants.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>

            <div className="grid grid-cols-3 gap-2">
              <label className="col-span-2 block">
                <span className="mb-1 block text-slate-400">Item</span>
                <input
                  value={itemName}
                  onChange={(e) => setItemName(e.target.value)}
                  className="w-full rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 text-slate-100"
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-slate-400">Total (₹)</span>
                <input
                  type="number"
                  min={1}
                  value={itemPrice}
                  onChange={(e) => setItemPrice(e.target.value)}
                  className="w-full rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 font-mono text-slate-100"
                />
              </label>
            </div>

            <label className="block">
              <span className="mb-1 block text-slate-400">Idempotency-Key header</span>
              <input
                value={idemKey}
                onChange={(e) => setIdemKey(e.target.value)}
                className="w-full rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 font-mono text-[11px] text-slate-200"
              />
            </label>
          </div>

          <button
            type="submit"
            disabled={busy}
            className="inline-flex w-full items-center justify-center gap-2 rounded-lg bg-[#E23744] px-4 py-2 text-xs font-semibold text-white transition hover:bg-[#c92c38] disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5" />
            Place Order (POST /api/orders)
          </button>
        </form>

        <div className="rounded-xl border border-[#243248] bg-[#111827] p-3">
          <div className="mb-2 px-1 text-xs font-semibold text-slate-200">Orders</div>
          <div className="max-h-[340px] space-y-1.5 overflow-y-auto pr-1">
            {overview.orders.map((o) => (
              <button
                key={o.id}
                onClick={() => onSelectOrder(o.id)}
                className={`flex w-full items-center justify-between rounded-lg border px-3 py-2 text-left text-xs transition ${
                  o.id === selectedOrderId
                    ? 'border-[#E23744] bg-[#182234]'
                    : 'border-[#1f2c42] bg-[#0e1524] hover:border-[#324563]'
                }`}
              >
                <div>
                  <div className="font-mono text-[11px] text-slate-200">{shortId(o.id)}</div>
                  <div className="text-[11px] text-slate-500">
                    ₹{o.total} · {o.payment_status}
                  </div>
                </div>
                <span
                  className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusBadgeClasses(o.status)}`}
                >
                  {o.status}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Right: State machine controls + Webhook tester + Audit log */}
      <div className="space-y-4 lg:col-span-7">
        {feedback && (
          <div
            className={`rounded-lg border px-3.5 py-2.5 text-xs ${
              feedback.kind === 'ok'
                ? 'border-emerald-800/70 bg-emerald-950/40 text-emerald-200'
                : 'border-rose-800/70 bg-rose-950/40 text-rose-200'
            }`}
          >
            {feedback.text}
          </div>
        )}

        {detail ? (
          <>
            <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="font-mono text-sm font-semibold text-white">{detail.id}</h2>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusBadgeClasses(detail.status)}`}
                    >
                      {detail.status}
                    </span>
                  </div>
                  <p className="mt-1 text-xs text-slate-400">
                    Payment: <span className="font-mono text-slate-200">{detail.payment_status}</span> ·
                    Rider: <span className="font-mono text-slate-200">{shortId(detail.rider_id)}</span> ·
                    ETA: <span className="font-mono text-slate-200">{formatEta(detail.eta_seconds)}</span> ·
                    Surge: <span className="font-mono text-slate-200">{detail.surge_multiplier.toFixed(2)}x</span>
                  </p>
                </div>
                <div className="font-mono text-base font-semibold tabular-nums text-white">
                  ₹{detail.total}
                </div>
              </div>

              {/* Payment webhook controls */}
              <div className="mt-4 flex flex-wrap gap-2 border-t border-[#1f2c42] pt-4">
                <button
                  onClick={() => simulatePayment(false)}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-700/70 bg-emerald-950/60 px-3 py-1.5 text-xs font-medium text-emerald-200 hover:bg-emerald-900/60 disabled:opacity-50"
                >
                  <CreditCard className="h-3.5 w-3.5" />
                  <ShieldCheck className="h-3.5 w-3.5" />
                  Fire Signed Payment Webhook
                </button>
                <button
                  onClick={() => simulatePayment(true)}
                  disabled={busy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-rose-700/70 bg-rose-950/50 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-900/50 disabled:opacity-50"
                >
                  <ShieldAlert className="h-3.5 w-3.5" />
                  Test Forged Webhook (401)
                </button>
              </div>

              {/* State machine transitions */}
              <div className="mt-4 border-t border-[#1f2c42] pt-4">
                <div className="mb-2 text-[11px] font-medium text-slate-400">
                  State Machine Transitions (POST /api/orders/:id/status)
                </div>
                <div className="flex flex-wrap gap-2">
                  {NEXT_STEPS[detail.status].map((next) => (
                    <button
                      key={next}
                      onClick={() => transition(next)}
                      disabled={busy}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition disabled:opacity-50 ${
                        next === 'CANCELLED'
                          ? 'border-rose-800/70 bg-rose-950/40 text-rose-300 hover:bg-rose-900/50'
                          : 'border-[#324563] bg-[#182234] text-white hover:border-[#E23744]'
                      }`}
                    >
                      <ArrowRight className="h-3.5 w-3.5" />
                      Move to {next}
                    </button>
                  ))}
                  {NEXT_STEPS[detail.status].length === 0 && (
                    <span className="text-xs text-slate-500">Terminal state reached.</span>
                  )}
                  {/* Intentional illegal transition button to prove guard */}
                  {detail.status === 'PLACED' && (
                    <button
                      onClick={() => transition('DELIVERED')}
                      disabled={busy}
                      className="rounded-lg border border-dashed border-slate-700 px-3 py-1.5 text-xs text-slate-400 hover:border-amber-600 hover:text-amber-300"
                    >
                      Try Illegal Jump → DELIVERED
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Dispatch offers & timeline */}
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
                <h3 className="mb-3 text-xs font-semibold text-slate-200">Order Audit Timeline</h3>
                <div className="space-y-2">
                  {(detail.events ?? []).map((ev) => (
                    <div
                      key={ev.id}
                      className="rounded-lg border border-[#1f2c42] bg-[#0e1524] px-3 py-2 text-xs"
                    >
                      <div className="flex items-center justify-between font-mono text-[10px] text-slate-400">
                        <span>
                          {ev.from_status ?? 'NEW'} → {ev.to_status}
                        </span>
                        <span>{new Date(ev.created_at).toLocaleTimeString()}</span>
                      </div>
                      {ev.note && <p className="mt-1 text-[11px] text-slate-300">{ev.note}</p>}
                    </div>
                  ))}
                </div>
              </div>

              <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
                <h3 className="mb-3 text-xs font-semibold text-slate-200">Dispatch Offer History</h3>
                <div className="space-y-2">
                  {(detail.offers ?? []).map((off) => (
                    <div
                      key={off.id}
                      className="rounded-lg border border-[#1f2c42] bg-[#0e1524] px-3 py-2 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-mono text-[11px] text-slate-200">
                          {shortId(off.rider_id)}
                        </span>
                        <span className="font-mono text-[10px] text-amber-300">{off.status}</span>
                      </div>
                      <div className="mt-1 text-[11px] text-slate-500 tabular-nums">
                        Attempt #{off.attempt_number} · {off.distance_km.toFixed(2)} km
                        {off.batched ? ' · BATCHED' : ''}
                      </div>
                    </div>
                  ))}
                  {(detail.offers ?? []).length === 0 && (
                    <p className="text-xs text-slate-500">
                      No dispatch offers yet. Move order to READY to trigger async dispatch.
                    </p>
                  )}
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="rounded-xl border border-[#243248] bg-[#111827] p-12 text-center text-xs text-slate-500">
            Select or create an order to inspect payments, state transitions, and dispatch offers.
          </div>
        )}
      </div>
    </div>
  );
};
