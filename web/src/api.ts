export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string
  ) {
    super(message);
  }
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & { token?: string | null } = {}
): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) ?? {}),
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }

  const res = await fetch(path, { ...options, headers });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const errPayload = (data as { error?: { code?: string; message?: string } })?.error;
    throw new ApiError(
      res.status,
      errPayload?.code ?? 'HTTP_ERROR',
      errPayload?.message ?? `Request failed (${res.status})`
    );
  }
  return data as T;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds <= 0) return 'Arrived';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s.toString().padStart(2, '0')}s` : `${s}s`;
}

export function shortId(id: string | null | undefined): string {
  if (!id) return '—';
  return id.length > 14 ? id.slice(0, 8) : id;
}

export function statusBadgeClasses(status: string): string {
  switch (status) {
    case 'PLACED':
      return 'bg-slate-800 text-slate-200 border-slate-700';
    case 'ACCEPTED':
      return 'bg-sky-950/70 text-sky-300 border-sky-800/70';
    case 'READY':
      return 'bg-amber-950/70 text-amber-300 border-amber-800/70';
    case 'PICKED_UP':
      return 'bg-indigo-950/70 text-indigo-300 border-indigo-800/70';
    case 'DELIVERED':
      return 'bg-emerald-950/70 text-emerald-300 border-emerald-800/70';
    case 'CANCELLED':
      return 'bg-rose-950/70 text-rose-300 border-rose-800/70';
    default:
      return 'bg-slate-800 text-slate-300 border-slate-700';
  }
}
