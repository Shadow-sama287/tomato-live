import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Bike,
  BookOpen,
  ClipboardList,
  LogOut,
  Radio,
  RefreshCw,
} from 'lucide-react';
import { apiRequest } from './api';
import { MissionControl } from './components/MissionControl';
import { OrderWorkbench } from './components/OrderWorkbench';
import { RiderConsole } from './components/RiderConsole';
import { TrackingAndAi } from './components/TrackingAndAi';
import { ActivityItem, OpsOverview, User } from './types';

type Tab = 'mission' | 'orders' | 'tracking' | 'riders';

const DEMO_ACCOUNTS = [
  { label: 'Admin', email: 'admin@tomato.live' },
  { label: 'Customer', email: 'customer@tomato.live' },
  { label: 'Restaurant', email: 'restaurant@tomato.live' },
  { label: 'Rider', email: 'rider@tomato.live' },
];

export const App: React.FC = () => {
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<User | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('mission');
  const [overview, setOverview] = useState<OpsOverview | null>(null);
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [activity, setActivity] = useState<ActivityItem[]>([]);
  const [showAuth, setShowAuth] = useState(false);
  const [loginEmail, setLoginEmail] = useState('admin@tomato.live');
  const [loginPassword, setLoginPassword] = useState('password123');

  const loginAs = useCallback(async (email: string, password = 'password123') => {
    setAuthError(null);
    try {
      const res = await apiRequest<{ user: User; token: string }>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ email, password }),
      });
      setToken(res.token);
      setUser(res.user);
      setShowAuth(false);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : 'Login failed');
    }
  }, []);

  // Auto-authenticate as demo admin on first load so incognito reviewers land right in Mission Control
  useEffect(() => {
    void loginAs('admin@tomato.live', 'password123');
  }, [loginAs]);

  const fetchOverview = useCallback(async () => {
    if (!token) return;
    try {
      const data = await apiRequest<OpsOverview>('/api/ops/overview', { token });
      setOverview(data);
      setSelectedOrderId((prev) => prev ?? data.orders[0]?.id ?? null);
    } catch {
      // swallow transient polling errors
    }
  }, [token]);

  useEffect(() => {
    if (!token) return;
    void fetchOverview();
    const timer = setInterval(() => {
      void fetchOverview();
    }, 3000);
    return () => clearInterval(timer);
  }, [token, fetchOverview]);

  // Subscribe to ops SSE stream for instant live map & activity feed
  useEffect(() => {
    if (!token) return;
    const es = new EventSource(`/api/ops/stream?token=${encodeURIComponent(token)}`);

    const pushActivity = (item: Omit<ActivityItem, 'id'>) => {
      setActivity((prev) =>
        [{ ...item, id: `${item.timestamp}-${Math.random().toString(36).slice(2, 7)}` }, ...prev].slice(
          0,
          40
        )
      );
    };

    es.addEventListener('ops_activity', (ev: MessageEvent) => {
      try {
        const d = JSON.parse(ev.data) as ActivityItem;
        pushActivity({
          level: d.level,
          category: d.category,
          message: d.message,
          order_id: d.order_id,
          rider_id: d.rider_id,
          timestamp: d.timestamp || Date.now(),
        });
        void fetchOverview();
      } catch {
        // ignore
      }
    });

    es.addEventListener('ops_rider_location', (ev: MessageEvent) => {
      try {
        const d = JSON.parse(ev.data) as {
          rider_id: string;
          lat: number;
          lng: number;
          heading: number | null;
          speed_kmh: number | null;
          timestamp: number;
        };
        setOverview((prev) => {
          if (!prev) return prev;
          const riders = prev.riders.map((r) =>
            r.id === d.rider_id
              ? { ...r, lat: d.lat, lng: d.lng, heading: d.heading, speed_kmh: d.speed_kmh, online: true, updated_at: d.timestamp }
              : r
          );
          return { ...prev, riders };
        });
      } catch {
        // ignore
      }
    });

    es.addEventListener('status', () => {
      void fetchOverview();
    });

    es.addEventListener('offer', () => {
      void fetchOverview();
    });

    return () => {
      es.close();
    };
  }, [token, fetchOverview]);

  return (
    <div className="min-h-screen bg-[#0B0F17] text-[#F3F4F6]">
      {/* Top Ops Header */}
      <header className="sticky top-0 z-30 border-b border-[#243248] bg-[#0B0F17]/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-[#E23744] text-sm font-bold text-white">
              TL
            </div>
            <div>
              <h1 className="text-sm font-bold tracking-tight text-white">Tomato Live</h1>
              <p className="text-[11px] text-slate-400">Order Dispatch &amp; Live Tracking Console</p>
            </div>
          </div>

          <nav className="flex items-center gap-1 rounded-lg border border-[#243248] bg-[#111827] p-1">
            {(
              [
                { id: 'mission', label: 'Mission Control', icon: Activity },
                { id: 'orders', label: 'Order Workbench', icon: ClipboardList },
                { id: 'tracking', label: 'Tracking & AI', icon: Radio },
                { id: 'riders', label: 'Rider Console', icon: Bike },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => setTab(id)}
                className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition ${
                  tab === id
                    ? 'bg-[#E23744] text-white'
                    : 'text-slate-300 hover:bg-[#182234] hover:text-white'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{label}</span>
              </button>
            ))}
          </nav>

          <div className="flex items-center gap-2">
            <a
              href="/docs"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#243248] bg-[#111827] px-2.5 py-1.5 text-xs font-medium text-slate-300 transition hover:border-[#3c5174] hover:text-white"
            >
              <BookOpen className="h-3.5 w-3.5" />
              OpenAPI
            </a>
            <button
              onClick={() => void fetchOverview()}
              title="Refresh data"
              className="rounded-lg border border-[#243248] bg-[#111827] p-1.5 text-slate-300 hover:text-white"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            {user && (
              <button
                onClick={() => setShowAuth((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#243248] bg-[#111827] px-2.5 py-1.5 text-xs text-slate-200 hover:border-[#3c5174]"
              >
                <span className="rounded bg-[#1f2c42] px-1.5 py-0.5 font-mono text-[10px] uppercase text-sky-300">
                  {user.role}
                </span>
                <span className="hidden md:inline">{user.name}</span>
                <LogOut className="h-3 w-3 text-slate-400" />
              </button>
            )}
          </div>
        </div>

        {/* Inline role switcher panel */}
        {showAuth && (
          <div className="border-t border-[#243248] bg-[#111827] px-4 py-3 sm:px-6">
            <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="text-slate-400">Switch demo role:</span>
                {DEMO_ACCOUNTS.map((acct) => (
                  <button
                    key={acct.email}
                    onClick={() => void loginAs(acct.email, 'password123')}
                    className={`rounded-md border px-2.5 py-1 font-medium transition ${
                      user?.email === acct.email
                        ? 'border-[#E23744] bg-[#E23744]/20 text-white'
                        : 'border-[#243248] bg-[#0b0f17] text-slate-300 hover:border-[#3c5174]'
                    }`}
                  >
                    {acct.label}
                  </button>
                ))}
              </div>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void loginAs(loginEmail, loginPassword);
                }}
                className="flex flex-wrap items-center gap-2 text-xs"
              >
                <input
                  value={loginEmail}
                  onChange={(e) => setLoginEmail(e.target.value)}
                  className="rounded-md border border-[#243248] bg-[#0b0f17] px-2.5 py-1 text-slate-200"
                  placeholder="email"
                />
                <input
                  type="password"
                  value={loginPassword}
                  onChange={(e) => setLoginPassword(e.target.value)}
                  className="w-28 rounded-md border border-[#243248] bg-[#0b0f17] px-2.5 py-1 text-slate-200"
                  placeholder="password"
                />
                <button
                  type="submit"
                  className="rounded-md bg-[#E23744] px-3 py-1 font-medium text-white"
                >
                  Sign In
                </button>
              </form>
            </div>
            {authError && <p className="mt-2 text-xs text-rose-400">{authError}</p>}
          </div>
        )}
      </header>

      {/* Main Content */}
      <main className="mx-auto max-w-[1440px] px-4 py-5 sm:px-6">
        {!overview ? (
          <div className="flex h-[50vh] flex-col items-center justify-center gap-3 text-xs text-slate-400">
            <div className="h-6 w-6 animate-spin rounded-full border-2 border-[#243248] border-t-[#E23744]" />
            Connecting to Tomato Live backend...
            {authError && <span className="text-rose-400">{authError}</span>}
          </div>
        ) : tab === 'mission' ? (
          <MissionControl
            token={token!}
            overview={overview}
            activity={activity}
            selectedOrderId={selectedOrderId}
            onSelectOrder={setSelectedOrderId}
            onRefresh={() => void fetchOverview()}
            onOpenTracking={(id) => {
              setSelectedOrderId(id);
              setTab('tracking');
            }}
          />
        ) : tab === 'orders' ? (
          <OrderWorkbench
            token={token!}
            overview={overview}
            selectedOrderId={selectedOrderId}
            onSelectOrder={setSelectedOrderId}
            onRefresh={() => void fetchOverview()}
          />
        ) : tab === 'tracking' ? (
          <TrackingAndAi
            token={token!}
            overview={overview}
            selectedOrderId={selectedOrderId}
            onSelectOrder={setSelectedOrderId}
          />
        ) : (
          <RiderConsole
            token={token!}
            overview={overview}
            onRefresh={() => void fetchOverview()}
          />
        )}
      </main>
    </div>
  );
};
