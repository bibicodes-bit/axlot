import { parseJsonExact } from '../core/decimal.ts';

export class ProviderError extends Error {
  status: number | null;
  constructor(message: string, status: number | null = null) { super(message); this.name = 'ProviderError'; this.status = status; }
}
export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Spaces requests at least `gapMs` apart. */
export class Throttle {
  #next = 0; #gap: number;
  constructor(gapMs: number) { this.#gap = gapMs; }
  async wait() {
    const now = Date.now(), at = Math.max(now, this.#next);
    this.#next = at + this.#gap;
    if (at > now) await sleep(at - now);
  }
}

export interface RequestOpts {
  provider: string; throttle?: Throttle; retries?: number; timeoutMs?: number; backoffMs?: number;
  init?: RequestInit; onCall?: (c: { status: number | null; ms: number; error: string | null }) => void;
}

/** GET/POST JSON with numbers kept exact. Retries 429, 5xx and network errors only. */
export async function requestJson(url: string, o: RequestOpts): Promise<any> {
  const retries = o.retries ?? 3;
  for (let attempt = 0; ; attempt++) {
    await o.throttle?.wait();
    const t0 = Date.now();
    let status: number | null = null, retryAfter = 0, message: string;
    try {
      const r = await fetch(url, { ...o.init, headers: { accept: 'application/json', ...o.init?.headers }, signal: AbortSignal.timeout(o.timeoutMs ?? 15_000), redirect: 'error' });
      status = r.status;
      const text = await r.text();
      if (r.ok) {
        const body = parseJsonExact(text);
        o.onCall?.({ status, ms: Date.now() - t0, error: null });
        return body;
      }
      retryAfter = Math.min(Number(r.headers.get('retry-after')) || 0, 20) * 1000;
      let detail = '';
      try { const b = JSON.parse(text); detail = typeof b.error === 'string' ? b.error : b.error?.message ?? b.message ?? ''; } catch { /* not JSON */ }
      message = `${o.provider} answered ${status}${detail ? `: ${String(detail).slice(0, 140)}` : ''}`;
    } catch (e) {
      message = status !== null ? `${o.provider} sent a response that could not be read`
        : (e as Error).name === 'TimeoutError' ? `${o.provider} timed out` : `${o.provider} could not be reached`;
    }
    o.onCall?.({ status, ms: Date.now() - t0, error: message });
    const retryable = status === null || status === 429 || status >= 500;
    if (!retryable || attempt >= retries) throw new ProviderError(message, status);
    await sleep(Math.max(retryAfter, (o.backoffMs ?? 700) * 2 ** attempt + Math.random() * 250));
  }
}
