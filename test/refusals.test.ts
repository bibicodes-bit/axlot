import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide } from '../src/core/decision.ts';
import { GIVE_UP_MS, HOUR, REVIEW_MS, causeOf, cleared, judge, refusedFrom } from '../src/core/refusals.ts';
import type { Seen } from '../src/core/refusals.ts';
import { DEFAULT_SETTINGS } from '../src/core/types.ts';
import { M, NOW, base, evidence, market, price, quote, usd } from './helpers.ts';

// 1,000 tokens that cost $2,000, so $1 is 50% down.
const seen = (a: string, b: string, o: { back?: bigint; raw?: bigint } = {}): Seen => {
  const e = evidence({ balanceRaw: o.raw ?? 1000n * M }), p = price(a), m = market(b);
  return { wallet: 'w', mint: 'm', symbol: 'TKN', balanceRaw: e.balanceRaw, decimals: 6, price: p.value, second: m.value, decision: decide({ ...base, evidence: e, price: p, market: m, quote: quote({ inRaw: e.balanceRaw, ...(o.back && { back: o.back }) }) }) };
};
const at = (h: number) => NOW + h * HOUR;
const run = (first: Seen, later: Seen | null, h: number) => { const c = causeOf(first.decision)!; return judge(c, refusedFrom(first, DEFAULT_SETTINGS), NOW, later, at(h)); };
const split = seen('1', '1.2'), costly = seen('1', '1', { back: 500n * M });

test('refusals: only a visible loss stopped by prices or costs is scored', () => {
  assert.equal(causeOf(split.decision), 'prices'); assert.equal(causeOf(costly.decision), 'costs');
  assert.equal(causeOf(seen('1', '1').decision), null); assert.equal(causeOf(seen('2.5', '3.5').decision), null);
  const d = decide({ ...base, evidence: evidence({ level: 'incomplete', costUsd: null }), price: price('1'), market: market('1.2'), quote: null });
  assert.equal(causeOf(d), null);
});
test('refusals: price disagreements are right only when the loss was overstated', () => {
  const r = run(split, seen('1.19', '1.2'), 1)!;
  assert.equal(r.outcome, 'right'); assert.match(r.text, /overstated by about \$195\.00/); assert.equal(r.avoidedUsd, 0n);
  assert.equal(run(split, seen('1', '1.01'), 1)!.outcome, 'cautious'); assert.equal(run(split, seen('1.1', '1.1'), 1)!.outcome, 'cautious'); // a tie counts against Axlot
  assert.equal(run(seen('1', '0.8'), seen('0.8', '0.8'), 1)!.outcome, 'cautious'); // the loss was real, and larger
  assert.equal(run(split, seen('1.6', '1.6'), 1)!.outcome, 'unclear');
  assert.equal(run(split, split, 23), null); assert.equal(run(split, split, 24)!.outcome, 'unclear');
});
test('refusals: cost refusals wait a day, and a vanished loss counts against Axlot', () => {
  assert.equal(run(costly, costly, 23), null);
  const still = run(costly, costly, 24)!; assert.equal(still.outcome, 'right'); assert.equal(still.avoidedUsd, costly.decision.costs!.worstCaseUsd);
  const gone = run(costly, seen('1.95', '1.95'), 24)!; assert.equal(gone.outcome, 'cautious');
  assert.equal(gone.missedUsd, usd('1000') - costly.decision.costs!.worstCaseUsd); assert.equal(gone.avoidedUsd, 0n);
  const now = seen('1', '1'); assert.equal(now.decision.verdict, 'eligible');
  assert.equal(run(costly, now, 24)!.avoidedUsd, costly.decision.costs!.worstCaseUsd - now.decision.costs!.worstCaseUsd);
});
test('refusals: a changed or missing holding is never scored as a win', () => {
  assert.equal(run(costly, seen('1', '1', { raw: 900n * M }), 1)!.outcome, 'unclear'); assert.equal(run(costly, null, 71), null);
  assert.equal(run(costly, null, GIVE_UP_MS / HOUR)!.outcome, 'unclear'); assert.equal(run(costly, split, REVIEW_MS / HOUR), null); assert.equal(run(costly, split, 72)!.outcome, 'unclear');
});
test('refusals: a refusal continues until a check shows the reason has gone', () => {
  assert.equal(cleared('prices', split.decision), false); assert.equal(cleared('prices', seen('1', '1').decision), true);
  assert.equal(cleared('costs', costly.decision), false); assert.equal(cleared('costs', split.decision), false); assert.equal(cleared('costs', seen('1', '1').decision), true);
});
