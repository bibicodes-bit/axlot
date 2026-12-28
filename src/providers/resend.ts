// Emails the owner through Resend, only ever through the Sprites connector.
// The Resend key never reaches the Sprite, so there is no direct mode.
import { requestJson, ProviderError } from './http.ts';
import { VIA_CONNECTOR, findGateway } from './jupiter.ts';
import type { CallLog } from './jupiter.ts';

export interface Mail { key: string; to: string; subject: string; text: string }
export interface ResendOpts { gatewayUrl?: string | undefined; listUrl?: string | undefined; from?: string | undefined; onCall?: (c: CallLog) => void }
export const MAIL_PATH = '/emails';

export class Resend {
  #o: ResendOpts;
  constructor(o: ResendOpts) { this.#o = o; }
  async #base(): Promise<string | null> {
    if (this.#o.gatewayUrl) return this.#o.gatewayUrl.replace(/\/$/, '');
    return this.#o.listUrl ? findGateway(await requestJson(this.#o.listUrl, { provider: 'Connector gateway', retries: 1, timeoutMs: 5000 }), /\bresend\b/i) : null;
  }
  async ready(): Promise<boolean> { try { return !!(await this.#base()); } catch { return false; } }
  async send(m: Mail): Promise<void> {
    const base = await this.#base();
    if (!base) throw new ProviderError('Messages need the Resend connector, which only works on a Fly.io Sprite');
    await requestJson(`${base}${MAIL_PATH}`, {
      provider: 'Resend', retries: 1, timeoutMs: 15_000,
      onCall: (c) => this.#o.onCall?.({ ts: Date.now(), via: VIA_CONNECTOR, path: MAIL_PATH, ...c }),
      // Resend drops a repeat with the same key, so a retry can't arrive twice.
      init: { method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': m.key }, body: JSON.stringify({ from: this.#o.from ?? 'Axlot <onboarding@resend.dev>', to: [m.to], subject: m.subject, text: m.text }) },
    });
  }
}
