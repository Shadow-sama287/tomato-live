import React, { useEffect, useState } from 'react';
import { Bot, ChevronDown, ChevronRight, Radio, Send } from 'lucide-react';
import { apiRequest, formatEta, shortId, statusBadgeClasses } from '../api';
import { OpsOverview, SupportAnswerDTO } from '../types';

interface TrackingAndAiProps {
  token: string;
  overview: OpsOverview;
  selectedOrderId: string | null;
  onSelectOrder: (id: string) => void;
}

interface StreamSnapshot {
  status: string;
  rider_id: string | null;
  eta_seconds: number | null;
  lat: number | null;
  lng: number | null;
  updated_at: number;
  connected: boolean;
}

export const TrackingAndAi: React.FC<TrackingAndAiProps> = ({
  token,
  overview,
  selectedOrderId,
  onSelectOrder,
}) => {
  const [stream, setStream] = useState<StreamSnapshot | null>(null);
  const [eventsLog, setEventsLog] = useState<Array<{ type: string; payload: string; ts: number }>>([]);
  const [question, setQuestion] = useState('Where is my order and why is it late?');
  const [asking, setAsking] = useState(false);
  const [answer, setAnswer] = useState<SupportAnswerDTO | null>(null);
  const [expandedTool, setExpandedTool] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedOrderId || !token) return;
    setEventsLog([]);
    const es = new EventSource(
      `/api/orders/${encodeURIComponent(selectedOrderId)}/track?token=${encodeURIComponent(token)}`
    );

    const handleEvent = (type: string) => (ev: MessageEvent) => {
      try {
        const data = JSON.parse(ev.data) as Record<string, unknown>;
        setEventsLog((prev) =>
          [{ type, payload: JSON.stringify(data), ts: Date.now() }, ...prev].slice(0, 20)
        );
        if (type === 'snapshot') {
          const loc = data.rider_location as { lat: number; lng: number } | null;
          setStream({
            status: String(data.status ?? ''),
            rider_id: (data.rider_id as string | null) ?? null,
            eta_seconds: (data.eta_seconds as number | null) ?? null,
            lat: loc?.lat ?? null,
            lng: loc?.lng ?? null,
            updated_at: Date.now(),
            connected: true,
          });
        } else if (type === 'status') {
          setStream((prev) => ({
            status: String(data.status ?? prev?.status ?? ''),
            rider_id: (data.rider_id as string | null) ?? prev?.rider_id ?? null,
            eta_seconds: (data.eta_seconds as number | null) ?? prev?.eta_seconds ?? null,
            lat: prev?.lat ?? null,
            lng: prev?.lng ?? null,
            updated_at: Date.now(),
            connected: true,
          }));
        } else if (type === 'location') {
          setStream((prev) => ({
            status: prev?.status ?? 'PICKED_UP',
            rider_id: String(data.rider_id ?? prev?.rider_id ?? ''),
            eta_seconds: (data.eta_seconds as number | null) ?? prev?.eta_seconds ?? null,
            lat: Number(data.lat),
            lng: Number(data.lng),
            updated_at: Date.now(),
            connected: true,
          }));
        }
      } catch {
        // ignore parse errors
      }
    };

    es.addEventListener('snapshot', handleEvent('snapshot'));
    es.addEventListener('status', handleEvent('status'));
    es.addEventListener('location', handleEvent('location'));
    es.addEventListener('offer', handleEvent('offer'));

    es.onerror = () => {
      setStream((prev) => (prev ? { ...prev, connected: false } : null));
    };

    return () => {
      es.close();
    };
  }, [selectedOrderId, token]);

  const askSupport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrderId || !question.trim()) return;
    setAsking(true);
    try {
      const res = await apiRequest<SupportAnswerDTO>('/api/support/ask', {
        method: 'POST',
        token,
        body: JSON.stringify({ order_id: selectedOrderId, question: question.trim() }),
      });
      setAnswer(res);
    } catch (err) {
      setAnswer({
        answer: err instanceof Error ? err.message : 'Support request failed',
        order_id: selectedOrderId,
        verified_status: null,
        eta_seconds: null,
        delay_classification: null,
        tool_calls: [],
        grounded: false,
        provider: 'error',
      });
    } finally {
      setAsking(false);
    }
  };

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
      {/* Live SSE Tracking pane */}
      <div className="space-y-4 lg:col-span-6">
        <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-white">Live Order SSE Stream</h2>
              <p className="text-xs text-slate-400">
                Subscribes directly to <code className="font-mono text-slate-300">GET /api/orders/:id/track</code>
              </p>
            </div>
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                stream?.connected
                  ? 'border-emerald-700/70 bg-emerald-950/60 text-emerald-300'
                  : 'border-slate-700 bg-slate-800 text-slate-400'
              }`}
            >
              <Radio className="h-3 w-3" />
              {stream?.connected ? 'SSE Connected' : 'Idle'}
            </span>
          </div>

          <label className="mt-3 block text-xs">
            <span className="mb-1 block text-slate-400">Tracked Order</span>
            <select
              value={selectedOrderId ?? ''}
              onChange={(e) => onSelectOrder(e.target.value)}
              className="w-full rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 font-mono text-[11px] text-slate-100"
            >
              <option value="">Select an order...</option>
              {overview.orders.map((o) => (
                <option key={o.id} value={o.id}>
                  {shortId(o.id)} — {o.status} (₹{o.total})
                </option>
              ))}
            </select>
          </label>

          {stream && (
            <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-lg border border-[#1f2c42] bg-[#0e1524] p-3">
                <div className="text-[10px] uppercase tracking-wider text-slate-500">Status</div>
                <span
                  className={`mt-1 inline-flex rounded-full border px-2 py-0.5 text-[10px] font-medium ${statusBadgeClasses(stream.status)}`}
                >
                  {stream.status}
                </span>
              </div>
              <div className="rounded-lg border border-[#1f2c42] bg-[#0e1524] p-3">
                <div className="text-[10px] uppercase tracking-wider text-slate-500">Live ETA</div>
                <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-white">
                  {formatEta(stream.eta_seconds)}
                </div>
              </div>
              <div className="rounded-lg border border-[#1f2c42] bg-[#0e1524] p-3">
                <div className="text-[10px] uppercase tracking-wider text-slate-500">Rider</div>
                <div className="mt-1 font-mono text-xs text-slate-200">
                  {shortId(stream.rider_id)}
                </div>
              </div>
              <div className="rounded-lg border border-[#1f2c42] bg-[#0e1524] p-3">
                <div className="text-[10px] uppercase tracking-wider text-slate-500">GPS</div>
                <div className="mt-1 font-mono text-[10px] tabular-nums text-slate-300">
                  {stream.lat !== null && stream.lng !== null
                    ? `${stream.lat.toFixed(4)}, ${stream.lng.toFixed(4)}`
                    : 'Awaiting ping'}
                </div>
              </div>
            </div>
          )}
        </div>

        <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
          <h3 className="mb-2 text-xs font-semibold text-slate-200">Raw SSE Frames</h3>
          <div className="max-h-[300px] space-y-1.5 overflow-y-auto font-mono text-[11px]">
            {eventsLog.map((e, i) => (
              <div
                key={`${e.ts}-${i}`}
                className="rounded-lg border border-[#1f2c42] bg-[#0b0f17] px-3 py-2"
              >
                <div className="flex items-center justify-between text-[10px] text-sky-400">
                  <span>event: {e.type}</span>
                  <span className="text-slate-500">{new Date(e.ts).toLocaleTimeString()}</span>
                </div>
                <div className="mt-1 break-all text-slate-300">{e.payload}</div>
              </div>
            ))}
            {eventsLog.length === 0 && (
              <p className="py-8 text-center font-sans text-xs text-slate-500">
                Select an order to open a live SSE tracking stream.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* AI Support pane */}
      <div className="space-y-4 lg:col-span-6">
        <div className="rounded-xl border border-[#243248] bg-[#111827] p-4">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="flex items-center gap-2 text-sm font-semibold text-white">
                <Bot className="h-4 w-4 text-[#E23744]" />
                Grounded AI Support
              </h2>
              <p className="text-xs text-slate-400">
                Calls live DB &amp; geo tools via <code className="font-mono text-slate-300">POST /api/support/ask</code> — never invents a status
              </p>
            </div>
          </div>

          <form onSubmit={askSupport} className="mt-3 flex gap-2">
            <input
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              placeholder="Ask about order status or delay reason..."
              className="flex-1 rounded-lg border border-[#243248] bg-[#0b0f17] px-3 py-2 text-xs text-slate-100 placeholder:text-slate-500"
            />
            <button
              type="submit"
              disabled={asking || !selectedOrderId}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#E23744] px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-[#c92c38] disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {asking ? 'Querying...' : 'Ask'}
            </button>
          </form>

          <div className="mt-2.5 flex flex-wrap gap-1.5">
            {[
              'Where is my order?',
              'Why is my order late?',
              'Was a rider assigned or timed out?',
            ].map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => setQuestion(prompt)}
                className="rounded-full border border-[#243248] bg-[#0e1524] px-2.5 py-1 text-[11px] text-slate-300 hover:border-[#3c5174]"
              >
                {prompt}
              </button>
            ))}
          </div>

          {answer && (
            <div className="mt-4 space-y-3 border-t border-[#1f2c42] pt-4">
              <div className="rounded-lg border border-[#243248] bg-[#0e1524] p-3 text-xs leading-relaxed text-slate-200">
                {answer.answer}
              </div>

              <div className="flex flex-wrap items-center gap-2 text-[11px]">
                <span className="rounded-full border border-emerald-700/70 bg-emerald-950/60 px-2 py-0.5 font-mono text-emerald-300">
                  provider: {answer.provider}
                </span>
                {answer.verified_status && (
                  <span className="rounded-full border border-sky-700/70 bg-sky-950/60 px-2 py-0.5 font-mono text-sky-300">
                    verified: {answer.verified_status}
                  </span>
                )}
                {answer.delay_classification && (
                  <span
                    className={`rounded-full border px-2 py-0.5 font-mono ${
                      answer.delay_classification.severity === 'HIGH'
                        ? 'border-rose-700/70 bg-rose-950/60 text-rose-300'
                        : answer.delay_classification.severity === 'MEDIUM'
                          ? 'border-amber-700/70 bg-amber-950/60 text-amber-300'
                          : 'border-slate-700 bg-slate-800 text-slate-300'
                    }`}
                  >
                    delay: {answer.delay_classification.reason}
                  </span>
                )}
              </div>

              <div className="space-y-1.5">
                <div className="text-[11px] font-medium text-slate-400">
                  Verified Tool Calls ({answer.tool_calls.length})
                </div>
                {answer.tool_calls.map((tc, idx) => {
                  const key = `${tc.tool}-${idx}`;
                  const open = expandedTool === key;
                  return (
                    <div
                      key={key}
                      className="rounded-lg border border-[#1f2c42] bg-[#0b0f17] text-xs"
                    >
                      <button
                        type="button"
                        onClick={() => setExpandedTool(open ? null : key)}
                        className="flex w-full items-center justify-between px-3 py-2 text-left font-mono text-[11px] text-slate-300"
                      >
                        <span>{tc.tool}()</span>
                        {open ? (
                          <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-slate-500" />
                        )}
                      </button>
                      {open && (
                        <pre className="max-h-40 overflow-auto border-t border-[#1f2c42] p-3 font-mono text-[10px] text-slate-400">
                          {JSON.stringify(tc.result, null, 2)}
                        </pre>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
