/**
 * Read-only Clio Manage API v4 client.
 *
 * SAFETY: this client can only issue GET requests to /api/v4. There is no code path
 * that writes to Clio. Write-back is deliberately not implemented (Section 16).
 */
export interface ClioTokens {
  access_token: string;
  refresh_token: string;
  /** epoch ms */
  expires_at: number;
  token_type?: string;
}

export interface ClioClientOptions {
  baseUrl: string;
  getAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  /** Max retries for 429/5xx. */
  maxRetries?: number;
  onRequest?: (url: string) => void;
}

export class ClioApiError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ClioClient {
  private fetch: typeof fetch;
  constructor(private opts: ClioClientOptions) {
    this.fetch = opts.fetchImpl ?? fetch;
  }

  private async get(url: string): Promise<any> {
    const u = new URL(url, this.opts.baseUrl);
    if (!u.pathname.startsWith('/api/v4/')) throw new Error(`Refusing non-API URL ${u.pathname}`);
    if (u.origin !== new URL(this.opts.baseUrl).origin) throw new Error('Refusing cross-origin Clio URL');
    const max = this.opts.maxRetries ?? 5;
    for (let attempt = 0; ; attempt++) {
      this.opts.onRequest?.(u.pathname);
      const res = await this.fetch(u, { method: 'GET', headers: { Authorization: `Bearer ${await this.opts.getAccessToken()}`, Accept: 'application/json' } });
      if (res.ok) return res.json();
      if ((res.status === 429 || res.status >= 500) && attempt < max) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 1000 * 2 ** attempt);
        continue;
      }
      // Never include response bodies (which may contain client data) in logs; status + path only.
      throw new ClioApiError(res.status, `Clio API ${res.status} for ${u.pathname}`);
    }
  }

  /**
   * Iterate all records of a resource using Clio's cursor pagination (meta.paging.next).
   * `params.updated_since` enables incremental sync.
   */
  async *list(resource: string, fields: string, params: Record<string, string> = {}): AsyncGenerator<any[]> {
    const qs = new URLSearchParams({ fields, limit: '200', order: 'id(asc)', ...params });
    let next: string | null = `/api/v4/${resource}.json?${qs}`;
    while (next) {
      const body: any = await this.get(next);
      yield Array.isArray(body?.data) ? body.data : [];
      next = body?.meta?.paging?.next ?? null;
    }
  }

  async whoAmI(): Promise<{ id: number; name: string; email?: string }> {
    const body = await this.get('/api/v4/users/who_am_i.json?fields=id,name,email');
    return body.data;
  }
}

/** OAuth 2.0 authorization-code flow for Clio. */
export class ClioOAuth {
  constructor(private cfg: { baseUrl: string; clientId?: string; clientSecret?: string; redirectUri: string }, private fetchImpl: typeof fetch = fetch) {}

  get configured(): boolean {
    return !!this.cfg.clientId && !!this.cfg.clientSecret;
  }

  authorizeUrl(state: string): string {
    if (!this.cfg.clientId) throw new Error('CLIO_CLIENT_ID is not configured');
    const qs = new URLSearchParams({ response_type: 'code', client_id: this.cfg.clientId, redirect_uri: this.cfg.redirectUri, state });
    return `${this.cfg.baseUrl}/oauth/authorize?${qs}`;
  }

  private async token(body: Record<string, string>): Promise<ClioTokens> {
    const res = await this.fetchImpl(`${this.cfg.baseUrl}/oauth/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams({ client_id: this.cfg.clientId!, client_secret: this.cfg.clientSecret!, ...body }),
    });
    if (!res.ok) throw new ClioApiError(res.status, `Clio token endpoint returned ${res.status}`);
    const j: any = await res.json();
    return { access_token: j.access_token, refresh_token: j.refresh_token ?? body.refresh_token, expires_at: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60_000, token_type: j.token_type };
  }

  exchangeCode(code: string) {
    return this.token({ grant_type: 'authorization_code', code, redirect_uri: this.cfg.redirectUri });
  }

  refresh(refreshToken: string) {
    return this.token({ grant_type: 'refresh_token', refresh_token: refreshToken });
  }
}
