/** API client. Session cookie is httpOnly; the CSRF token is held in memory only. */
let csrfToken = '';
export const setCsrf = (t: string) => { csrfToken = t; };

export class ApiError extends Error {
  constructor(public status: number, message: string, public details?: unknown) { super(message); }
}

async function handle<T>(res: Response): Promise<T> {
  if (res.status === 401 && !location.pathname.startsWith('/login')) {
    location.href = `/login?next=${encodeURIComponent(location.pathname + location.search)}`;
  }
  const ct = res.headers.get('content-type') ?? '';
  const body = ct.includes('application/json') ? await res.json() : await res.text();
  if (!res.ok) {
    const details = typeof body === 'object' ? body.details : undefined;
    const detailText = Array.isArray(details) ? ' — ' + details.map((d: any) => d.message ?? d.error ?? JSON.stringify(d)).slice(0, 5).join('; ') : '';
    throw new ApiError(res.status, (typeof body === 'object' ? body.error : body) + detailText, details);
  }
  return body as T;
}

export const api = {
  get: <T = any>(path: string) => fetch(path, { credentials: 'same-origin' }).then((r) => handle<T>(r)),
  post: <T = any>(path: string, body?: unknown) =>
    fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body ?? {}) }).then((r) => handle<T>(r)),
  put: <T = any>(path: string, body?: unknown) =>
    fetch(path, { method: 'PUT', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body ?? {}) }).then((r) => handle<T>(r)),
  patch: <T = any>(path: string, body?: unknown) =>
    fetch(path, { method: 'PATCH', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrfToken }, body: JSON.stringify(body ?? {}) }).then((r) => handle<T>(r)),
  upload: <T = any>(path: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    return fetch(path, { method: 'POST', credentials: 'same-origin', headers: { 'X-CSRF-Token': csrfToken }, body: fd }).then((r) => handle<T>(r));
  },
};

export function qs(params: Record<string, string | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
}
