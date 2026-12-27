// Reads Axlot's note aloud with Deepgram, only ever through the Sprites
// connector. The Deepgram key never reaches the Sprite, so there is no direct mode.
import { requestJson, ProviderError } from './http.ts';
import { VIA_CONNECTOR, findGateway } from './jupiter.ts';
import type { CallLog } from './jupiter.ts';

export interface DeepgramOpts { gatewayUrl?: string | undefined; listUrl?: string | undefined; onCall?: (c: CallLog) => void }
const PATH = '/v1/speak', MAX_CHARS = 1900, MAX_BYTES = 8_000_000;

/** Spells out what a voice would otherwise read badly. */
export const speakable = (note: string) => note.replace(/\n/g, ' ').replace(/\$([\d,]+)\.(\d\d)/g, (_m, d: string, c: string) => `${d} dollars${c === '00' ? '' : ` and ${Number(c)} cents`}`).slice(0, MAX_CHARS);

export class Deepgram {
  #o: DeepgramOpts;
  constructor(o: DeepgramOpts) { this.#o = o; }
  async speak(note: string): Promise<Buffer> {
    let base = this.#o.gatewayUrl?.replace(/\/$/, '') ?? null;
    if (!base && this.#o.listUrl) base = findGateway(await requestJson(this.#o.listUrl, { provider: 'Connector gateway', retries: 1, timeoutMs: 5000 }), /deepgram/i);
    if (!base) throw new ProviderError('Spoken notes need the Deepgram connector, which only works on a Fly.io Sprite');
    const t0 = Date.now();
    const log = (status: number | null, error: string | null) => this.#o.onCall?.({ ts: Date.now(), via: VIA_CONNECTOR, path: PATH, status, ms: Date.now() - t0, error });
    let r: Response, audio: Buffer;
    try {
      r = await fetch(`${base}${PATH}?model=aura-2-thalia-en`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: speakable(note) }), signal: AbortSignal.timeout(30_000), redirect: 'error' });
      audio = Buffer.from(await r.arrayBuffer());
    } catch { log(null, 'No reply'); throw new ProviderError('Deepgram could not be reached'); }
    const ok = r.ok && /^audio\//.test(r.headers.get('content-type') ?? '') && audio.length > 0 && audio.length <= MAX_BYTES;
    log(r.status, ok ? null : 'No audio returned');
    if (!ok) throw new ProviderError(`Deepgram answered ${r.status} without audio`, r.status);
    return audio;
  }
}
