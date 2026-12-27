import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ONE, parseDecimal, parseJsonExact, rawToDecimal, toDecimal, usdValue } from '../src/core/decimal.ts';
import { decide, worthQuoting } from '../src/core/decision.ts';
import { reason } from '../src/core/briefing.ts';
import { classify } from '../src/core/ledger.ts';
import { DEFAULT_SETTINGS } from '../src/core/types.ts';
import { Chain, M, NOW, SOL, TKN, USDC, W, W2, base, evidence, market, price, quote, usd } from './helpers.ts';

test('decimals: parsing, rounding and JSON numbers are exact', () => {
  assert.equal(parseDecimal('0.1') + parseDecimal('0.2'), parseDecimal('0.3'));
  assert.equal(parseDecimal('1.5e-7'), 150_000_000_000n);
  assert.equal(toDecimal(parseDecimal('1.005'), 2), '1.01');
  assert.equal(toDecimal(parseDecimal('-0.001'), 2), '0.00');
  assert.equal(parseJsonExact('{"p":0.10000000000000000555}').p, '0.10000000000000000555');
  assert.throws(() => parseDecimal('abc')); assert.throws(() => parseDecimal(''));
});
test('decimals: token precision from 0 to 18 places', () => {
  assert.equal(usdValue(3n, 0, usd('2.5')), usd('7.5'));
  assert.equal(usdValue(1n, 9, ONE), 10n ** 9n);
  assert.equal(usdValue(123456789012345678901234567890n, 18, ONE), 123456789012345678901234567890n);
  assert.equal(rawToDecimal(1_500_000n, 6), '1.5'); assert.equal(rawToDecimal(7n, 0), '7');
});

test('lots: several purchases at different prices, then a partial sale (FIFO)', () => {
  const c = new Chain();
  c.buy(100n * M, 200n * M); c.buy(50n * M, 50n * M); c.sell(120n * M, 60n * M);
  const [h] = c.ledger();
  assert.equal(h!.level, 'verified');
  assert.deepEqual(h!.lots.map((l) => l.remainingRaw), [30n * M]);
  assert.equal(h!.costUsd, usd('30'));
  assert.equal(h!.disposals[0]!.costUsd, usd('220')); assert.equal(h!.disposals[0]!.proceedsUsd, usd('60'));
});
test('lots: duplicate ingestion changes nothing', () => {
  const c = new Chain(); c.buy(100n * M, 200n * M);
  assert.deepEqual(c.ledger({ txs: [...c.txs, ...c.txs] }), c.ledger());
});
test('lots: failed transactions move nothing', () => {
  const c = new Chain(); c.buy(100n * M, 200n * M);
  c.add([{ account: `${W}:${TKN}`, mint: TKN, decimals: 6, pre: 0n, post: 9n }], { ok: false });
  assert.equal(c.ledger()[0]!.costUsd, usd('200')); assert.equal(c.ledger()[0]!.level, 'verified');
});
test('lots: fees are recorded on the lot, not added to its cost', () => {
  const c = new Chain(); c.buy(M, 2n * M);
  const l = c.ledger()[0]!.lots[0]!;
  assert.equal(l.feeLamports, 5000n); assert.equal(l.costUsd, usd('2'));
});
test('transfers: received tokens have no known cost, and sending is not a sale', () => {
  const c = new Chain();
  c.add([c.delta(TKN, 10n * M)], { swapProgram: null });
  assert.equal(c.ledger()[0]!.level, 'incomplete'); assert.equal(c.ledger()[0]!.costUsd, null);
  const d = new Chain(); d.buy(10n * M, 10n * M); d.add([d.delta(TKN, -4n * M)], { swapProgram: null });
  assert.equal(d.ledger()[0]!.disposals.length, 0); assert.equal(d.ledger()[0]!.costUsd, usd('6'));
});
test('transfers: cost follows tokens between two monitored wallets', () => {
  const c = new Chain(); c.buy(10n * M, 30n * M);
  const out = c.add([c.delta(TKN, -10n * M)], { swapProgram: null });
  c.txs.unshift({ ...out, wallet: W2, changes: [c.delta(TKN, 10n * M, 6, W2)] }); // arrival listed first on purpose
  const h = c.ledger({ wallets: [W, W2] }).find((x) => x.wallet === W2)!;
  assert.equal(h.level, 'verified'); assert.equal(h.costUsd, usd('30')); assert.equal(h.lots[0]!.origin, 'linked_transfer');
});
test('swaps: paying in SOL gives an estimated cost, or none without a price', () => {
  const c = new Chain(); c.add([c.delta(TKN, 10n * M)], { solDelta: -2_000_000_000n });
  const h = c.ledger({ usdAt: (m) => (m === SOL ? { usd: usd('50'), source: 's', confidence: 'estimated' } : null) })[0]!;
  assert.equal(h.level, 'estimated'); assert.equal(h.costUsd, usd('100'));
  assert.equal(c.ledger()[0]!.level, 'incomplete');
});
test('swaps: a gasless swap keeps its cost, but larger or unsponsored SOL does not pass as a deposit', () => {
  const run = (o: object) => { const c = new Chain(); c.add([c.delta(USDC, -50_000_000n), c.delta(TKN, 1_000_000n)], o); return c.ledger()[0]!.lots[0]!; };
  assert.equal(run({ feeLamports: 0n, solDelta: 1_488_440n }).costUsd, usd('50'));
  assert.equal(run({ feeLamports: 0n, solDelta: 4_400_001n }).costUsd, null);
  assert.equal(run({ feeLamports: 5000n, solDelta: 1_488_440n }).costUsd, null);
});
test('transfers: a sponsored deposit does not give a received token a cost', () => {
  const c = new Chain(); c.add([c.delta(TKN, 1_000_000n)], { feeLamports: 0n, solDelta: 767_350n, swapProgram: null });
  assert.equal(c.ledger()[0]!.lots[0]!.costUsd, null);
});
test('swaps: a small SOL tip beside a token swap is not a third asset', () => {
  const c = new Chain(); const t = c.buy(M, M); t.solDelta = -1_000_000n;
  assert.equal(classify(t), 'swap'); t.solDelta = -900_000_000n; assert.equal(classify(t), 'unsupported');
});
test('history: a missing transaction is detected from the balance chain', () => {
  const c = new Chain(); c.buy(10n * M, 10n * M); c.buy(10n * M, 5n * M); c.buy(10n * M, 5n * M);
  c.txs.splice(1, 1);
  const h = c.ledger()[0]!;
  assert.equal(h.level, 'incomplete'); assert.ok(h.issues.some((i) => i.code === 'history_gap')); assert.equal(h.costUsd, null);
});
test('history: missing newest transaction and unknown opening balance both block', () => {
  const c = new Chain(); c.buy(10n * M, 10n * M);
  assert.ok(c.ledger({ balance: 11n * M })[0]!.issues.some((i) => i.code === 'balance_mismatch'));
  const d = new Chain(); d.bal.set(`${W}:${TKN}`, 5n * M); d.buy(M, M);
  assert.equal(d.ledger()[0]!.level, 'incomplete');
});
test('unsupported: unknown program, multi-asset and restricted tokens are not trusted', () => {
  const c = new Chain(); c.buy(M, M).swapProgram = null;
  assert.equal(classify(c.txs[0]!), 'unsupported'); assert.equal(c.ledger()[0]!.level, 'incomplete');
  const d = new Chain(); d.buy(M, M);
  assert.equal(d.ledger({ restriction: 'has a transfer fee' })[0]!.level, 'unsupported');
});
test('harvest: Axlot\'s own round trip closes old lots and opens a new one', () => {
  const c = new Chain(); c.buy(100n * M, 200n * M);
  c.add([c.delta(TKN, -M), c.delta(USDC, M / 2n)], { harvest: { mint: TKN, soldRaw: 100n * M, rebuySpendUsdcRaw: 50n * M } });
  const h = c.ledger()[0]!;
  assert.equal(h.level, 'verified'); assert.equal(h.costUsd, usd('50')); assert.equal(h.lots.length, 1); assert.equal(h.balanceRaw, 99n * M);
  assert.equal(h.disposals[0]!.costUsd, usd('200')); assert.equal(h.disposals[0]!.proceedsUsd, usd('50.5'));
});
test('same-slot transactions are ordered by their balances', () => {
  const c = new Chain(); c.buy(10n * M, 10n * M); c.buy(5n * M, 10n * M);
  for (const t of c.txs) t.slot = 7; c.txs.reverse();
  assert.equal(c.ledger()[0]!.level, 'verified');
});

const rule = (d: ReturnType<typeof decide>, id: string) => d.rules.find((r) => r.id === id)!.status;
test('decision: eligible, with exact worst-case costs', () => {
  const d = decide({ ...base, evidence: evidence(), price: price(), market: market(), quote: quote() });
  assert.equal(d.verdict, 'eligible'); assert.equal(d.lossUsd, usd('1000')); assert.equal(d.lossBps, 5000n);
  // 1000 - 991*0.995 returned at worst, with nothing left over, plus 10,000 lamports at $100.
  assert.equal(d.costs!.worstCaseUsd, usd('1000') - usd('986.045') + usd('0.001'));
  assert.equal(d.costs!.expectedUsd, usd('1000') - usd('991') - usd('4.99') + usd('0.001'));
  assert.equal(d.netLossUsd, d.lossUsd! - d.costs!.worstCaseUsd);
});
test('decision: abstains when evidence is missing', () => {
  const ok = { ...base, evidence: evidence(), price: price(), market: market(), quote: quote() };
  const v = (o: object) => decide({ ...ok, ...o }).verdict;
  assert.equal(v({ price: null }), 'insufficient_evidence');
  assert.equal(v({ market: null }), 'insufficient_evidence');
  assert.equal(v({ quote: null, quoteError: 'down' }), 'insufficient_evidence');
  assert.equal(v({ price: price('1', { marketAgeMs: 3_600_000 }) }), 'insufficient_evidence');
  assert.equal(v({ price: price('1', { marketAgeMs: null }) }), 'insufficient_evidence');
  assert.equal(v({ price: price('1', { retrievedAt: NOW - 600_000 }) }), 'insufficient_evidence');
  assert.equal(v({ market: market('1.05') }), 'insufficient_evidence');
  assert.equal(v({ quote: quote({ at: NOW - 60_000 }) }), 'insufficient_evidence');
  assert.equal(v({ quote: quote({ inRaw: 1n }) }), 'insufficient_evidence');
  assert.equal(v({ walletLamports: null }), 'insufficient_evidence');
  assert.equal(v({ evidence: evidence({ level: 'incomplete', costUsd: null, issues: [{ code: 'x', blocking: true, message: 'm' }] }) }), 'insufficient_evidence');
});
test('decision: a restricted token is refused for its rules, not its history', () => {
  const e = evidence({ level: 'unsupported', costUsd: null, issues: [{ code: 'token_2022', blocking: true, message: 'This token has a transfer hook.' }] });
  const d = decide({ ...base, evidence: e, price: price(), market: market(), quote: null });
  assert.equal(d.verdict, 'insufficient_evidence'); assert.equal(d.headline, 'Token rules not supported');
  assert.match(reason({ symbol: 'X', decision: d, evidence: e }), /token rules/);
});
test('decision: each threshold can block on its own, and exact limits pass', () => {
  const run = (s: object, o: object = {}) => decide({ ...base, evidence: evidence(), price: price(), market: market(), quote: quote(), ...o, settings: { ...DEFAULT_SETTINGS, ...s } });
  assert.equal(rule(run({ minLossBps: 5000 }), 'loss_pct'), 'pass'); assert.equal(rule(run({ minLossBps: 5001 }), 'loss_pct'), 'fail');
  assert.equal(rule(run({ minLossUsd: '1000' }), 'loss_usd'), 'pass'); assert.equal(rule(run({ minLossUsd: '1000.01' }), 'loss_usd'), 'fail');
  assert.equal(rule(run({ minLiquidityUsd: '1000001' }), 'liquidity'), 'fail');
  assert.equal(rule(run({ maxPriceImpactBps: 9 }), 'impact'), 'fail'); assert.equal(rule(run({ maxSlippageBps: 49 }), 'slippage'), 'fail');
  assert.equal(rule(run({ maxCostShareBps: 100 }), 'cost_share'), 'fail'); assert.equal(rule(run({ minNetLossUsd: '990' }), 'net'), 'fail');
  assert.equal(rule(run({}, { walletLamports: 1000n }), 'sol'), 'fail');
  assert.equal(run({ maxCostShareBps: 100 }).verdict, 'not_eligible');
});
test('decision: a gain is never a harvest, and no quote is spent on it', () => {
  const i = { ...base, evidence: evidence({ costUsd: usd('900') }), price: price(), market: market() };
  assert.equal(decide({ ...i, quote: quote() }).verdict, 'not_eligible'); assert.equal(worthQuoting(i), false);
  assert.equal(worthQuoting({ ...i, evidence: evidence() }), true);
});
test('wording: no decision text claims a tax benefit', () => {
  const texts = [quote(), null].map((q) => decide({ ...base, evidence: evidence(), price: price(), market: market(), quote: q }).explanation).join(' ');
  assert.doesNotMatch(texts, /tax sav|deductib|tax benefit/i);
});
