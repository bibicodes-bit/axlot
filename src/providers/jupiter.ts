// Jupiter Price API v3 and Swap API v2. On a Sprite, requests go through the
// Sprites connector gateway, which adds the API key outside the Sprite.
import { parseDecimal } from '../core/decimal.ts';
import { USDC } from '../core/types.ts';
import type { PriceObs, QuoteLeg, RoundTripQuote } from '../core/types.ts';
import { ProviderError, Throttle, requestJson } from './http.ts';
import type { PriceProvider, QuoteProvider } from './types.ts';

export const VIA_CONNECTOR = 'Sprites connector', VIA_DIRECT = 'Direct public API';
const SLOT_MS = 400;
export interface CallLog { ts: number; via: string; path: string; status: number | null; ms: number; error: string | null }
export interface JupiterOpts {
  requireConnector: boolean; gatewayUrl?: string | undefined; listUrl?: string | undefined;
  directUrl?: string; onCall?: (c: CallLog) => void; gapMs?: number; retries?: number;
}

/** Finds a connected gateway entry in the Sprite's connector list. */
export function findGateway(list: any, name: RegExp): string | null {
  for (const c of list?.connections ?? []) {
    const base = c.gateway_base_url;
    if (typeof base === 'string' && name.test(JSON.stringify([c.name, c.provider, c.description, c.base_api_url, c.account, c.display_name, c.usage_snippet, base]))) return base.replace(/\/$/, '');
  }
  return null;
}
export const findJupiterGateway = (list: any) => findGateway(list, /jup(iter|\.ag)/i);

export class Jupiter implements PriceProvider, QuoteProvider {
  name = 'Jupiter';
  #o: JupiterOpts; #throttle: Throttle; #route: Promise<{ base: string; via: string }> | null = null;
  constructor(o: JupiterOpts) { this.#o = o; this.#throttle = new Throttle(o.gapMs ?? 2100); }

  async route() {
    this.#route ??= this.#resolve();
    try { return await this.#route; } catch (e) { this.#route = null; throw e; }
  }
  async #resolve() {
    if (this.#o.gatewayUrl) return { base: this.#o.gatewayUrl.replace(/\/$/, ''), via: VIA_CONNECTOR };
    if (this.#o.listUrl) {
      try {
        const found = findJupiterGateway(await requestJson(this.#o.listUrl, { provider: 'Connector gateway', retries: 1, timeoutMs: 5000 }));
        if (found) return { base: found, via: VIA_CONNECTOR };
      } catch (e) { if (this.#o.requireConnector) throw e; }
    }
    // Never fall back silently where the connector is required.
    if (this.#o.requireConnector) throw new ProviderError('No Jupiter connector is available to this Sprite');
    return { base: this.#o.directUrl ?? 'https://api.jup.ag', via: VIA_DIRECT };
  }
  async #get(path: string) {
    const { base, via } = await this.route();
    const body = await requestJson(base + path, {
      provider: via === VIA_CONNECTOR ? 'Jupiter (via connector)' : 'Jupiter', throttle: this.#throttle, retries: this.#o.retries ?? 3, backoffMs: 2000,
      onCall: (c) => this.#o.onCall?.({ ts: Date.now(), via, path: path.split('?')[0]!, ...c }),
    });
    return { body, via };
  }

  async prices(mints: string[], currentSlot: number): Promise<Map<string, PriceObs>> {
    const out = new Map<string, PriceObs>();
    for (let i = 0; i < mints.length; i += 50) {
      const { body, via } = await this.#get(`/price/v3?ids=${mints.slice(i, i + 50).join(',')}`);
      for (const [mint, p] of Object.entries<any>(body)) {
        if (!p?.usdPrice) continue; // absent means unknown, never zero
        const value = parseDecimal(p.usdPrice);
        if (value <= 0n) continue;
        const age = p.blockId ? Math.max(0, (currentSlot - Number(p.blockId)) * SLOT_MS) : null;
        out.set(mint, {
          provider: 'Jupiter Price v3', via, mint, currency: 'USD', value, retrievedAt: Date.now(), marketAgeMs: age,
          liquidityUsd: p.liquidity ? parseDecimal(p.liquidity) : null, warnings: age === null ? ['Jupiter did not say how old this price is.'] : [],
        });
      }
    }
    return out;
  }

  async #leg(input: string, output: string, amount: bigint, wallet: string, slippageBps: number) {
    const q = new URLSearchParams({ inputMint: input, outputMint: output, amount: String(amount), taker: wallet, slippageBps: String(slippageBps), maxAccounts: '32' });
    const { body, via } = await this.#get(`/swap/v2/build?${q}`);
    return { leg: parseLeg(body, input, output, amount), body, via };
  }

  async roundTrip(o: { mint: string; amountRaw: bigint; wallet: string; slippageBps: number; solPrice: bigint }): Promise<RoundTripQuote> {
    const sell = await this.#leg(o.mint, USDC, o.amountRaw, o.wallet, o.slippageBps);
    // The rebuy can only spend what the sale guarantees, or the transaction could fail.
    const rebuy = await this.#leg(USDC, o.mint, sell.leg.minOutRaw, o.wallet, o.slippageBps);
    const cuPrice = clampCuPrice(cuPriceOf(sell.body), cuPriceOf(rebuy.body));
    return {
      provider: 'Jupiter Swap v2', via: sell.via, mint: o.mint, retrievedAt: Date.now(), sell: sell.leg, rebuy: rebuy.leg,
      networkFeeLamports: 5000n, priorityFeeLamports: (cuPrice * 400_000n + 999_999n) / 1_000_000n, solPrice: o.solPrice,
      legs: { sell: sell.body, rebuy: rebuy.body, cuPrice }, warnings: [],
    };
  }
}

export function parseLeg(b: any, input: string, output: string, amount: bigint): QuoteLeg {
  if (!b?.outAmount || !b?.otherAmountThreshold || !b?.swapInstruction) throw new ProviderError('Jupiter returned an incomplete quote');
  if (b.inputMint !== input || b.outputMint !== output || BigInt(b.inAmount) !== amount) throw new ProviderError('Jupiter quoted a different trade than requested');
  const out = BigInt(b.outAmount), min = BigInt(b.otherAmountThreshold);
  if (out <= 0n || min <= 0n || min > out) throw new ProviderError('Jupiter returned an invalid quote');
  if (b.priceImpactPct == null) throw new ProviderError('Jupiter did not report the price impact');
  // priceImpactPct is a fraction here: 0.001 means 0.1%. Round up to whole basis points.
  const impact = parseDecimal(b.priceImpactPct), unit = 10n ** 14n;
  return {
    inputMint: input, outputMint: output, inRaw: amount, outRaw: out, minOutRaw: min, slippageBps: Number(b.slippageBps),
    priceImpactBps: impact <= 0n ? 0n : (impact + unit - 1n) / unit,
    route: [...new Set<string>((b.routePlan ?? []).map((r: any) => r.swapInfo?.label ?? 'Unknown venue'))],
  };
}
function cuPriceOf(b: any): bigint {
  for (const ix of b.computeBudgetInstructions ?? []) {
    const d = Buffer.from(ix.data, 'base64');
    if (d[0] === 3 && d.length === 9) return d.readBigUInt64LE(1);
  }
  return 0n;
}
const MAX_CU_PRICE = 2_000_000n; // micro-lamports; at most 0.0008 SOL for 400k units
const clampCuPrice = (a: bigint, b: bigint) => { const m = a > b ? a : b; return m > MAX_CU_PRICE ? MAX_CU_PRICE : m; };
