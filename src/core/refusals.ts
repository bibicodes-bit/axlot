// Goes back to each refusal and asks whether it was right. Fixed rules, no I/O.
// Only two kinds can be judged fairly: prices that disagreed, and costs that were
// too high. When the evidence doesn't settle it, the answer is "can't tell".
import { abs, parseDecimal, usdValue } from './decimal.ts';
import { LIMITS, money } from './decision.ts';
import type { Decision } from './decision.ts';
import type { Settings } from './types.ts';

export type Cause = 'prices' | 'costs';
export type Outcome = 'right' | 'cautious' | 'unclear';
export const HOUR = 3_600_000;
export const REVIEW_MS = 24 * HOUR, GIVE_UP_MS = 72 * HOUR;

export interface Seen { wallet: string; mint: string; symbol: string; balanceRaw: bigint; decimals: number; decision: Decision; price: bigint | null; second: bigint | null }
export interface Refused {
  symbol: string; balanceRaw: bigint; decimals: number; price: bigint; second: bigint | null; lossUsd: bigint;
  worstCaseUsd: bigint | null; minLossBps: number; minLossUsd: string;
}
export interface Judgement { outcome: Outcome; text: string; avoidedUsd: bigint; missedUsd: bigint }

const st = (d: Decision, id: string) => d.rules.find((r) => r.id === id)?.status;
const lossPasses = (d: Decision) => st(d, 'loss_pct') === 'pass' && st(d, 'loss_usd') === 'pass';
const pricesAgree = (d: Decision) => st(d, 'price') === 'pass' && st(d, 'agreement') === 'pass';

/** The kind of refusal, when a loss was visible and one judgeable thing stopped it. */
export function causeOf(d: Decision): Cause | null {
  if (st(d, 'history') !== 'pass' || st(d, 'price') !== 'pass' || !lossPasses(d)) return null;
  if (st(d, 'agreement') === 'fail') return 'prices';
  return d.verdict === 'not_eligible' && d.costs && ['cost_share', 'net', 'impact'].some((r) => st(d, r) === 'fail') ? 'costs' : null;
}
/** True once a check shows the reason has gone. Until then it is the same refusal, counted once. */
export const cleared = (c: Cause, d: Decision) =>
  c === 'prices' ? pricesAgree(d) : pricesAgree(d) && (d.verdict === 'eligible' || [st(d, 'loss_pct'), st(d, 'loss_usd')].includes('fail'));

export const refusedFrom = (s: Seen, set: Settings): Refused => ({
  symbol: s.symbol, balanceRaw: s.balanceRaw, decimals: s.decimals, price: s.price!, second: s.second, lossUsd: s.decision.lossUsd!,
  worstCaseUsd: s.decision.costs?.worstCaseUsd ?? null, minLossBps: set.minLossBps, minLossUsd: set.minLossUsd,
});

/** Returns null while it is too early to judge. */
export function judge(c: Cause, r: Refused, openedAt: number, s: Seen | null, now: number): Judgement | null {
  const age = now - openedAt, out = (outcome: Outcome, text: string, avoidedUsd = 0n, missedUsd = 0n): Judgement => ({ outcome, text, avoidedUsd, missedUsd });
  if (!s) return age >= GIVE_UP_MS ? out('unclear', `${r.symbol} is no longer among the holdings I check.`) : null;
  if (s.balanceRaw !== r.balanceRaw) return out('unclear', `The amount of ${r.symbol} you hold changed, so the two checks can't be compared.`);
  const d = s.decision;

  if (c === 'prices') {
    if (!pricesAgree(d) || s.price === null || s.second === null || r.second === null)
      return age >= REVIEW_MS ? out('unclear', `The two prices for ${r.symbol} did not come back together within a day.`) : null;
    const agreed = (s.price + s.second) / 2n, lo = r.price < r.second ? r.price : r.second, hi = r.price < r.second ? r.second : r.price;
    const slack = (v: bigint) => (v * LIMITS.priceGapBps) / 10_000n;
    if (agreed < lo - slack(lo) || agreed > hi + slack(hi)) return out('unclear', `The market moved too far to tell which ${r.symbol} price was right.`);
    if (r.second > r.price && abs(agreed - r.second) < abs(agreed - r.price))
      return out('right', `The two prices came back together near the higher one. The ${money(r.lossUsd)} loss I saw was overstated by about ${money(usdValue(r.balanceRaw, r.decimals, agreed - r.price))}.`);
    return out('cautious', `The two prices came back together, and the ${money(r.lossUsd)} loss I saw was not overstated.`);
  }

  if (age < REVIEW_MS) return null;
  if (!pricesAgree(d) || d.lossUsd === null || d.lossBps === null) return age >= GIVE_UP_MS ? out('unclear', `I couldn't get reliable prices for ${r.symbol} to check this.`) : null;
  const cost = r.worstCaseUsd!, pos = (v: bigint) => (v > 0n ? v : 0n);
  if (d.lossBps < BigInt(r.minLossBps) || d.lossUsd < parseDecimal(r.minLossUsd)) {
    const missed = pos(r.lossUsd - cost);
    return out('cautious', `The price recovered, so the loss is gone. Acting would have cost up to ${money(cost)} and left a potential loss of ${money(missed)}.`, 0n, missed);
  }
  if (d.verdict === 'eligible' && d.costs) return out('right', `Waiting helped. The most it could cost went from ${money(cost)} to ${money(d.costs.worstCaseUsd)}, and the loss is still there.`, pos(cost - d.costs.worstCaseUsd));
  return out('right', `A day later the loss is still there, so waiting gave nothing up. Acting could have cost ${money(cost)}.`, cost);
}
