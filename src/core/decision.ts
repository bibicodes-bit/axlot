// Deterministic decision engine. No I/O, no model, no floats.
import { abs, bps, parseDecimal, rawToDecimal, toDecimal, usdValue } from './decimal.ts';
import type { HoldingEvidence, MarketObs, PriceObs, RoundTripQuote, Settings } from './types.ts';

export type RuleStatus = 'pass' | 'fail' | 'unknown' | 'skipped';
export interface Rule { id: string; group: 'evidence' | 'economics'; label: string; status: RuleStatus; actual: string; limit: string }
export type Verdict = 'eligible' | 'not_eligible' | 'insufficient_evidence';

export interface Costs {
  priceImpactUsd: bigint; spreadUsd: bigint; networkUsd: bigint; priorityUsd: bigint;
  expectedUsd: bigint; slippageAllowanceUsd: bigint; worstCaseUsd: bigint;
  tokensBackRaw: bigint; minTokensBackRaw: bigint; leftoverUsdcRaw: bigint;
}
export interface Decision {
  verdict: Verdict; headline: string; explanation: string; rules: Rule[]; warnings: string[];
  valueUsd: bigint | null; costUsd: bigint | null; lossUsd: bigint | null; lossBps: bigint | null;
  costs: Costs | null; netLossUsd: bigint | null; decidedAt: number;
}
export interface DecisionInput {
  symbol: string; evidence: HoldingEvidence; price: PriceObs | null; market: MarketObs | null;
  quote: RoundTripQuote | null; quoteError?: string | null; walletLamports: bigint | null;
  settings: Settings; now: number;
}

export const LIMITS = { priceRetrievalMs: 180_000, marketAgeMs: 900_000, priceGapBps: 300n, solReserveLamports: 5_000_000n };

export const money = (v: bigint) => {
  const s = toDecimal(abs(v), 2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${v < 0n && s !== '0.00' ? '-' : ''}$${s}`;
};
export const pct = (b: bigint | number) => `${toDecimal(BigInt(b), 2, 2)}%`;

export function costsOf(e: HoldingEvidence, price: bigint, q: RoundTripQuote): Costs {
  const value = usdValue(q.sell.inRaw, e.decimals, price);
  const usdc = 10n ** 12n; // USDC raw (6 dp) to 18 dp
  const leftover = q.sell.outRaw - q.rebuy.inRaw;
  const swapExpected = value - usdValue(q.rebuy.outRaw, e.decimals, price) - leftover * usdc;
  const swapWorst = value - usdValue(q.rebuy.minOutRaw, e.decimals, price) - (q.sell.minOutRaw - q.rebuy.inRaw) * usdc;
  const impact = (value * (q.sell.priceImpactBps + q.rebuy.priceImpactBps)) / 10_000n;
  const networkUsd = usdValue(q.networkFeeLamports, 9, q.solPrice);
  const priorityUsd = usdValue(q.priorityFeeLamports, 9, q.solPrice);
  const expectedUsd = swapExpected + networkUsd + priorityUsd;
  const worstCaseUsd = swapWorst + networkUsd + priorityUsd;
  return {
    priceImpactUsd: impact, spreadUsd: swapExpected - impact, networkUsd, priorityUsd, expectedUsd,
    slippageAllowanceUsd: worstCaseUsd - expectedUsd, worstCaseUsd,
    tokensBackRaw: q.rebuy.outRaw, minTokensBackRaw: q.rebuy.minOutRaw, leftoverUsdcRaw: leftover,
  };
}

/** True when a quote could change the outcome, so a request is worth spending. */
export function worthQuoting(i: Omit<DecisionInput, 'quote'>): boolean {
  // decide() marks the quote "skipped" as soon as any cheaper rule has not passed.
  return decide({ ...i, quote: null }).rules.find((r) => r.id === 'quote')!.status === 'unknown';
}

export function decide(i: DecisionInput): Decision {
  const { evidence: e, price, market, quote, settings: s, now } = i;
  const rules: Rule[] = [];
  const add = (id: string, group: Rule['group'], label: string, status: RuleStatus | boolean, actual: string, limit: string) =>
    rules.push({ id, group, label, status: typeof status === 'boolean' ? (status ? 'pass' : 'fail') : status, actual, limit });

  const historyOk = e.level === 'verified' || e.level === 'estimated';
  const blocking = e.issues.filter((x) => x.blocking);
  add('history', 'evidence', 'Acquisition history', historyOk, historyOk ? `${e.lots.length} ${e.lots.length === 1 ? 'purchase explains' : 'purchases explain'} the full balance` : blocking[0]?.message ?? 'Incomplete', 'Every token accounted for');

  if (!price) add('price', 'evidence', 'Price available and fresh', 'unknown', 'No price returned', `Under ${LIMITS.marketAgeMs / 60_000} min old`);
  else {
    const fresh = now - price.retrievedAt <= LIMITS.priceRetrievalMs && price.marketAgeMs !== null && price.marketAgeMs <= LIMITS.marketAgeMs;
    add('price', 'evidence', 'Price available and fresh', fresh, price.marketAgeMs === null ? 'Age unknown' : `${Math.max(0, Math.round(price.marketAgeMs / 1000))}s old`, `Under ${LIMITS.marketAgeMs / 60_000} min old`);
  }
  if (!price || !market) add('agreement', 'evidence', 'Two sources agree on price', 'unknown', market ? 'No primary price' : 'No second source', `Within ${pct(LIMITS.priceGapBps)}`);
  else {
    const gap = bps(abs(price.value - market.value), price.value);
    add('agreement', 'evidence', 'Two sources agree on price', price.value > 0n && gap <= LIMITS.priceGapBps, `${pct(gap)} apart`, `Within ${pct(LIMITS.priceGapBps)}`);
  }

  const valueUsd = price ? usdValue(e.balanceRaw, e.decimals, price.value) : null;
  const lossUsd = valueUsd !== null && e.costUsd !== null ? e.costUsd - valueUsd : null;
  const lossBps = lossUsd !== null && e.costUsd! > 0n ? bps(lossUsd, e.costUsd!) : null;
  const lossText = lossUsd === null ? 'Cannot be calculated' : lossUsd >= 0n ? money(lossUsd) : `${money(-lossUsd)} gain`;
  add('loss_pct', 'economics', 'Price loss is large enough', lossBps === null ? 'unknown' : lossBps >= BigInt(s.minLossBps), lossBps === null ? 'Cannot be calculated' : lossBps >= 0n ? `${pct(lossBps)} down` : `${pct(-lossBps)} up`, `At least ${pct(s.minLossBps)}`);
  add('loss_usd', 'economics', 'Loss amount is large enough', lossUsd === null ? 'unknown' : lossUsd >= parseDecimal(s.minLossUsd), lossText, `At least ${money(parseDecimal(s.minLossUsd))}`);
  const minLiq = parseDecimal(s.minLiquidityUsd);
  add('liquidity', 'economics', 'Enough liquidity', market ? market.liquidityUsd >= minLiq : 'unknown', market ? money(market.liquidityUsd) : 'Not known', `At least ${money(minLiq)}`);

  // Quotes are only requested once everything cheaper has passed.
  const soFar = rules.every((r) => r.status === 'pass');
  let costs: Costs | null = null, netLossUsd: bigint | null = null;
  const pending: RuleStatus = soFar ? 'unknown' : 'skipped';
  const na = soFar ? 'No quote' : 'Not needed';
  if (!quote || !price) {
    add('quote', 'evidence', 'Executable quote is fresh', pending, soFar ? i.quoteError ?? 'No route returned' : na, `Under ${s.maxQuoteAgeSec}s old`);
    add('impact', 'economics', 'Price impact', pending, na, `At most ${pct(s.maxPriceImpactBps)}`);
    add('slippage', 'economics', 'Slippage allowance', pending, na, `At most ${pct(s.maxSlippageBps)} per swap`);
    add('cost_share', 'economics', 'Costs are small beside the loss', pending, na, `At most ${pct(s.maxCostShareBps)}`);
    add('net', 'economics', 'Loss left after costs', pending, na, `At least ${money(parseDecimal(s.minNetLossUsd))}`);
    add('sol', 'economics', 'SOL for network fees', pending, na, 'Fees plus a 0.005 SOL reserve');
  } else {
    const age = Math.max(0, Math.round((now - quote.retrievedAt) / 1000));
    add('quote', 'evidence', 'Executable quote is fresh', age <= s.maxQuoteAgeSec && quote.sell.inRaw === e.balanceRaw && quote.rebuy.inRaw <= quote.sell.minOutRaw, `${age}s old`, `Under ${s.maxQuoteAgeSec}s old`);
    const impact = quote.sell.priceImpactBps > quote.rebuy.priceImpactBps ? quote.sell.priceImpactBps : quote.rebuy.priceImpactBps;
    add('impact', 'economics', 'Price impact', impact <= BigInt(s.maxPriceImpactBps), pct(impact), `At most ${pct(s.maxPriceImpactBps)}`);
    const slip = Math.max(quote.sell.slippageBps, quote.rebuy.slippageBps);
    add('slippage', 'economics', 'Slippage allowance', slip <= s.maxSlippageBps, `${pct(slip)} per swap`, `At most ${pct(s.maxSlippageBps)} per swap`);
    costs = costsOf(e, price.value, quote);
    if (lossUsd !== null) {
      netLossUsd = lossUsd - costs.worstCaseUsd;
      const share = lossUsd > 0n ? bps(costs.worstCaseUsd, lossUsd) : null;
      add('cost_share', 'economics', 'Costs are small beside the loss', share !== null && share <= BigInt(s.maxCostShareBps), share === null ? 'No loss' : `${pct(share)} of the loss`, `At most ${pct(s.maxCostShareBps)}`);
      add('net', 'economics', 'Loss left after costs', netLossUsd >= parseDecimal(s.minNetLossUsd), money(netLossUsd), `At least ${money(parseDecimal(s.minNetLossUsd))}`);
    } else {
      add('cost_share', 'economics', 'Costs are small beside the loss', 'unknown', 'No loss figure', `At most ${pct(s.maxCostShareBps)}`);
      add('net', 'economics', 'Loss left after costs', 'unknown', 'No loss figure', `At least ${money(parseDecimal(s.minNetLossUsd))}`);
    }
    const need = quote.networkFeeLamports + quote.priorityFeeLamports + LIMITS.solReserveLamports;
    add('sol', 'economics', 'SOL for network fees', i.walletLamports === null ? 'unknown' : i.walletLamports >= need, i.walletLamports === null ? 'Not known' : `${rawToDecimal(i.walletLamports, 9)} SOL`, 'Fees plus a 0.005 SOL reserve');
  }

  // A holding shown to be in profit needs no further evidence.
  const lossRules = rules.filter((r) => r.id === 'loss_pct' || r.id === 'loss_usd');
  const evidenceBad = rules.some((r) => (r.group === 'evidence' && (r.status === 'fail' || r.status === 'unknown')) || r.status === 'unknown');
  const economicsBad = rules.some((r) => r.group === 'economics' && r.status === 'fail');
  const verdict: Verdict = evidenceBad ? 'insufficient_evidence' : economicsBad ? 'not_eligible' : 'eligible';
  const { headline, explanation } = explain(i, verdict, rules, { lossUsd, lossBps, costs, netLossUsd, lossFailed: lossRules.some((r) => r.status === 'fail') });
  return {
    verdict, headline, explanation, rules, valueUsd, costUsd: e.costUsd, lossUsd, lossBps, costs, netLossUsd, decidedAt: now,
    warnings: [...e.issues.filter((x) => !x.blocking).map((x) => x.message), ...(price?.warnings ?? []), ...(market?.warnings ?? []), ...(quote?.warnings ?? [])],
  };
}

function explain(i: DecisionInput, v: Verdict, rules: Rule[], x: { lossUsd: bigint | null; lossBps: bigint | null; costs: Costs | null; netLossUsd: bigint | null; lossFailed: boolean }) {
  const sym = i.symbol;
  const bad = (id: string) => rules.some((r) => r.id === id && (r.status === 'fail' || r.status === 'unknown'));
  const actual = (id: string) => rules.find((r) => r.id === id)!.actual;
  if (v === 'eligible') return {
    headline: 'Worth reviewing',
    explanation: `${sym} is ${pct(x.lossBps!)} below what you paid, a potential loss of ${money(x.lossUsd!)} before applicable tax rules. Selling and rebuying would cost ${money(x.costs!.worstCaseUsd)} at most. The purchase history is complete and every check passed. Nothing happens unless you approve it in your wallet.`,
  };
  if (v === 'insufficient_evidence') {
    if (i.evidence.level === 'unsupported') return { headline: 'Token rules not supported', explanation: `${actual('history')} Axlot can't be sure how a harvest would behave, so it won't suggest one.` };
    if (bad('history')) return { headline: 'Purchase history is incomplete', explanation: `${actual('history')} Without a cost Axlot can stand behind, any loss figure for ${sym} would be a guess, so it won't suggest a harvest.` };
    if (bad('price')) return { headline: 'No reliable price', explanation: `Axlot has no fresh price for ${sym} (${actual('price').toLowerCase()}), so it can't tell whether there is a loss.` };
    if (bad('agreement')) return { headline: 'Price sources disagree', explanation: i.market && i.price ? `Jupiter prices ${sym} at $${toDecimal(i.price.value, 6)} and DexScreener at $${toDecimal(i.market.value, 6)}, ${actual('agreement')}. Axlot can't tell which is right, so the loss may not be real.` : `Only one source has a price for ${sym}, so Axlot can't cross-check it.` };
    return { headline: 'No executable quote', explanation: `${sym} looks like a loss of ${x.lossUsd === null ? 'unknown size' : money(x.lossUsd)}, but Axlot couldn't get a fresh, complete sell-and-rebuy quote${i.quoteError ? ` (${i.quoteError})` : ''}. It won't estimate one.` };
  }
  if (x.lossFailed) return (x.lossUsd ?? 0n) < 0n
    ? { headline: 'No loss to harvest', explanation: `${sym} is worth ${money(-x.lossUsd!)} more than you paid.` }
    : { headline: 'Loss is too small', explanation: `${sym} is down ${money(x.lossUsd!)} (${pct(x.lossBps!)}), below the minimum you set.` };
  if (bad('liquidity')) return { headline: 'Not enough liquidity', explanation: `${sym} is down ${money(x.lossUsd!)}, but only ${actual('liquidity')} of liquidity is available. Selling and rebuying could move the price against you.` };
  if (bad('cost_share') || bad('net') || bad('impact')) return { headline: 'Costs outweigh the benefit', explanation: `${sym} is down ${money(x.lossUsd!)}, but selling and rebuying could cost ${money(x.costs!.worstCaseUsd)}, ${actual('cost_share')}${bad('impact') ? `, and would move the price ${actual('impact')}` : ''}. Holding is the better choice.` };
  if (bad('sol')) return { headline: 'Not enough SOL for fees', explanation: `The wallet holds ${actual('sol')}, too little to pay network fees safely.` };
  return { headline: 'Slippage is above your limit', explanation: `The quote for ${sym} needs more slippage than you allow.` };
}
