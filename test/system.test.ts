import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction } from '@solana/web3.js';
import { SOL, USDC } from '../src/core/types.ts';
import { briefing } from '../src/core/briefing.ts';
import { Store, pack, unpack } from '../src/db.ts';
import { TICK_MS, claimJob, heartbeat, scheduledKey } from '../src/jobs.ts';
import { contact, isEmail, queueMessages, sendWaiting, setContact, week, weekText } from '../src/messages.ts';
import { Refusal, buildAtomic, checkSigned, prepare, settle, submit } from '../src/proposals.ts';
import { Deepgram } from '../src/providers/deepgram.ts';
import { DEMO_WALLET, demoProviders, seedDemo } from '../src/providers/demo.ts';
import { Resend } from '../src/providers/resend.ts';
import { requestJson } from '../src/providers/http.ts';
import { Jupiter, VIA_CONNECTOR, findJupiterGateway, parseLeg } from '../src/providers/jupiter.ts';
import { GeckoHistory, parseCandle, parseDexScreener, parsePools } from '../src/providers/market.ts';
import { SolanaRpc, VIA_HELIUS, VIA_PUBLIC, normalizeTransaction, restrictionOf } from '../src/providers/solana.ts';
import { publicCheck, publicRecord, scoreboard, setPublic, trackRefusals } from '../src/record.ts';
import { runScan, whatIf } from '../src/scan.ts';
import { quote, usd } from './helpers.ts';

const demo = () => { const s = new Store(':memory:'); seedDemo(s); return s; };
const verdicts = (s: Store, job: string) => Object.fromEntries(s.all('SELECT body FROM decisions WHERE job_id = ?', job).map((r) => { const b = unpack(r.body); return [b.symbol, b.decision.verdict]; }));

test('demo: every scenario reaches its verdict through the real engine', async () => {
  const s = demo();
  await runScan(s, demoProviders(), { id: 'j1', trigger: 'demo' });
  assert.deepEqual(verdicts(s, 'j1'), { FJORD: 'eligible', PIPIT: 'not_eligible', TALLOW: 'not_eligible', KELP: 'insufficient_evidence', MOTH: 'insufficient_evidence' });
  assert.match(s.get('SELECT body FROM notes').body, /^Checked 5 holdings\. Touched none\. Here's why\.\nKELP looks 40% down, but my two price sources are 14\.10% apart/);
});
test('scan: repeating a scheduled job does no work twice', async () => {
  const s = demo(), p = demoProviders(), now = Date.now(), id = scheduledKey(now);
  assert.ok((await runScan(s, p, { id, trigger: 'automation', now })).summary);
  const again = await runScan(s, p, { id, trigger: 'automation', now: now + 1000 });
  assert.equal(again.claim.run, false);
  assert.equal(s.get('SELECT COUNT(*) n FROM decisions').n, 5); assert.equal(s.get('SELECT COUNT(*) n FROM signatures').n, 7);
});
test('scan: a provider failure abstains or fails cleanly, never invents data', async () => {
  const s = demo(), p = demoProviders();
  p.quote.roundTrip = async () => { throw new Error('gateway down'); };
  await runScan(s, p, { id: 'a', trigger: 'demo' });
  assert.equal(verdicts(s, 'a').FJORD, 'insufficient_evidence');
  p.price.prices = async () => { throw new Error('No Jupiter connector is available to this Sprite'); };
  const r = await runScan(s, p, { id: 'b', trigger: 'demo' });
  assert.match(r.error!, /connector/); assert.equal(s.get("SELECT status FROM jobs WHERE id = 'b'").status, 'failed');
  assert.equal(s.get("SELECT COUNT(*) n FROM decisions WHERE job_id = 'b'").n, 0);
});
test('scan: an interrupted history read resumes from saved progress', async () => {
  const s = demo(), p = demoProviders(), real = p.wallet.transaction;
  let calls = 0;
  p.wallet.transaction = async (a, b) => { if (++calls > 3) throw new Error('rate limited'); return real(a, b); };
  await runScan(s, p, { id: 'a', trigger: 'demo' });
  assert.equal(s.get('SELECT COUNT(*) n FROM signatures WHERE tx IS NULL').n, 4);
  assert.notEqual(verdicts(s, 'a').FJORD, 'eligible');
  p.wallet.transaction = async (a, b) => { calls = -1; return real(a, b); };
  await runScan(s, p, { id: 'b', trigger: 'demo' });
  assert.equal(verdicts(s, 'b').FJORD, 'eligible');
});

test('scan: when time runs out it abstains, then continues at the next check', async () => {
  const s = demo(), p = demoProviders();
  await runScan(s, p, { id: 'a', trigger: 'demo', budgetMs: -1 });
  assert.equal(s.get("SELECT status FROM jobs WHERE id = 'a'").status, 'completed'); assert.notEqual(verdicts(s, 'a').FJORD, 'eligible');
  await runScan(s, p, { id: 'b', trigger: 'demo' }); assert.equal(verdicts(s, 'b').FJORD, 'eligible');
});
test('jobs: one per half-hour, stale jobs recovered, missed runs become one', () => {
  const s = new Store(':memory:'), t0 = Date.parse('2026-12-27T10:00:05Z');
  const claim = (now: number, interval = 30) => claimJob(s, { id: scheduledKey(now), trigger: 'automation', now, intervalMinutes: interval });
  const done = (id: string, now: number) => s.run("UPDATE jobs SET status = 'completed', finished_at = ? WHERE id = ?", now, id);
  assert.equal(scheduledKey(t0), 'auto:2026-12-27T10:00Z'); assert.equal(scheduledKey(t0), scheduledKey(t0 + TICK_MS - 6000));
  const a = claim(t0); assert.equal(a.run, true);
  assert.equal(claim(t0 + 1000).run, false); // still running
  heartbeat(s, a.id, t0 + 170_000); assert.equal(claim(t0 + 200_000).run, false); // alive
  const b = claim(t0 + 600_000); assert.ok(b.run && b.attempt === 2); // Sprite slept mid-job
  done(b.id, t0 + 610_000); assert.equal(claim(t0 + 620_000).run, false);
  const c = claim(t0 + 5 * TICK_MS); assert.ok(c.run && c.missed === 4); done(c.id, t0 + 5 * TICK_MS);
  assert.equal(claim(t0 + 6 * TICK_MS, 60).run, false); assert.equal(claim(t0 + 7 * TICK_MS, 60).run, true);
});
test('jobs: a job that keeps failing stops after three attempts', () => {
  const s = new Store(':memory:'), now = Date.now();
  for (let i = 0; i < 3; i++) { assert.equal(claimJob(s, { id: 'x', trigger: 'manual', now, intervalMinutes: 30 }).run, true); s.run("UPDATE jobs SET status = 'failed'"); }
  assert.equal(claimJob(s, { id: 'x', trigger: 'manual', now, intervalMinutes: 30 }).run, false);
});

test('storage: state survives reopening, and a backup restores', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'axlot-'));
  try {
    const s = new Store(join(dir, 'a.db')); seedDemo(s);
    await runScan(s, demoProviders(), { id: 'j', trigger: 'demo' });
    s.saveSettings({ ...s.settings(), minLossBps: 777 });
    const file = s.backup(); s.close();
    for (const p of [join(dir, 'a.db'), file]) {
      const r = new Store(p);
      assert.equal(r.settings().minLossBps, 777); assert.equal(r.get('SELECT COUNT(*) n FROM decisions').n, 5); assert.ok(r.get('SELECT COUNT(*) n FROM lots').n >= 5);
      assert.equal(r.get('PRAGMA integrity_check').integrity_check, 'ok'); r.close();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('storage: amounts round-trip exactly and failed writes roll back', () => {
  assert.deepEqual(unpack(pack({ a: 2n ** 80n, b: '5' })), { a: 2n ** 80n, b: '5' });
  const s = new Store(':memory:');
  assert.throws(() => s.tx(() => { s.log('x', 'y', 'z'); throw new Error('boom'); }));
  assert.equal(s.get('SELECT COUNT(*) n FROM activity').n, 0);
});

test('note: every holding gets its own reason', async () => {
  const s = demo();
  await runScan(s, demoProviders(), { id: 'j', trigger: 'demo' });
  const lines = s.get('SELECT body FROM notes').body.split('\n').slice(1);
  assert.deepEqual(lines.map((l: string) => /[A-Z]{4,}/.exec(l)![0]), ['KELP', 'PIPIT', 'FJORD', 'MOTH', 'TALLOW']);
  assert.equal(lines.length, 5); assert.match(briefing([], 0), /no tokens/); assert.match(briefing([{ symbol: 'X', evidence: { level: 'verified' }, decision: unpack(s.get('SELECT body FROM decisions').body).decision }], 2), /missed 2 earlier checks/);
});
test('deepgram: speaks through the connector only, and rejects anything but audio', async () => {
  let got: any = null, type = 'audio/mpeg';
  const srv = createServer(async (q, r) => {
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    if (q.url === '/list') { r.end(JSON.stringify({ connections: [{ provider: 'deepgram', gateway_base_url: `${base}/gw` }] })); return; }
    let b = ''; for await (const c of q) b += c;
    got = { url: q.url, auth: q.headers.authorization, body: JSON.parse(b) }; r.setHeader('content-type', type); r.end('mp3');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const calls: any[] = [], d = new Deepgram({ listUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/list`, onCall: (c) => calls.push(c) });
    assert.equal(String(await d.speak('A.\nCosts $1,021.43 or $5.00')), 'mp3');
    assert.equal(got.url, '/gw/v1/speak?model=aura-2-thalia-en'); assert.equal(got.auth, undefined);
    assert.equal(got.body.text, 'A. Costs 1,021 dollars and 43 cents or 5 dollars'); assert.equal(calls[0].status, 200);
    type = 'application/json'; await assert.rejects(d.speak('x'), /without audio/);
  } finally { srv.close(); }
  await assert.rejects(new Deepgram({}).speak('x'), /only works on a Fly.io Sprite/);
});

const build = (o: object = {}) => ({ inputMint: 'A', outputMint: 'B', inAmount: '100', outAmount: '99', otherAmountThreshold: '98', slippageBps: 50, priceImpactPct: '0.00109', routePlan: [{ swapInfo: { label: 'Orca' } }], swapInstruction: {}, ...o });
test('jupiter: quotes are parsed strictly', () => {
  const l = parseLeg(build(), 'A', 'B', 100n);
  assert.equal(l.priceImpactBps, 11n); assert.equal(l.minOutRaw, 98n);
  for (const o of [{ outAmount: undefined }, { inAmount: '101' }, { outputMint: 'C' }, { otherAmountThreshold: '100' }, { priceImpactPct: null }, { outAmount: '0' }]) assert.throws(() => parseLeg(build(o), 'A', 'B', 100n));
});
test('jupiter: requests go through the connector, and there is no silent fallback', async () => {
  const hits: string[] = [];
  const srv = createServer((q, r) => { hits.push(q.url!); r.setHeader('content-type', 'application/json'); r.end(q.url === '/list' ? JSON.stringify({ connections: [{ name: 'other', gateway_base_url: 'http://no' }, { name: 'Jupiter', gateway_base_url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/gw` }] }) : `{"${SOL}":{"usdPrice":59.230235744094001,"blockId":100,"decimals":9}}`); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const log: any[] = [], listUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/list`;
    const p = (await new Jupiter({ requireConnector: true, listUrl, gapMs: 0, onCall: (c) => log.push(c) }).prices([SOL, 'missing'], 110)).get(SOL)!;
    assert.equal(p.value, usd('59.230235744094001')); assert.equal(p.marketAgeMs, 4000); assert.equal(p.via, VIA_CONNECTOR);
    assert.equal(hits[1], `/gw/price/v3?ids=${SOL},missing`); assert.equal(log[0].path, '/price/v3'); assert.equal(log[0].status, 200);
  } finally { srv.close(); }
  await assert.rejects(new Jupiter({ requireConnector: true, directUrl: 'http://127.0.0.1:1' }).prices([SOL], 0), /No Jupiter connector/);
  assert.equal(findJupiterGateway({ connections: [] }), null);
});
test('helius: used through its connector, with an open switch to the public RPC', async () => {
  let mode = 200; const hits: string[] = [];
  const srv = createServer((q, r) => {
    hits.push(q.url!); r.setHeader('content-type', 'application/json');
    if (q.url === '/list') { r.end(JSON.stringify({ connections: [{ display_name: 'jupiter', gateway_base_url: 'http://no' }, { display_name: 'helius', base_api_url: 'https://mainnet.helius-rpc.com', gateway_base_url: `${base}/gw` }] })); return; }
    const helius = q.url === '/gw/'; assert.equal(q.headers['x-api-key'], undefined);
    if (helius) r.statusCode = mode;
    r.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: helius ? 7 : 5 }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, log: any[] = [];
  const make = (listUrl?: string) => new SolanaRpc(`${base}/public`, { listUrl, gapMs: 0, heliusGapMs: 0, backoffMs: 1, onCall: (c) => log.push(c) });
  try {
    const rpc = make(`${base}/list`);
    assert.equal(await rpc.parallel(), 8); assert.equal(await rpc.slot(), 7); await rpc.slot();
    assert.deepEqual(log.map((c) => [c.via, c.path, c.status]), [[VIA_HELIUS, 'solana/getSlot', 200]]); // noted once, not per call
    mode = 401; assert.equal(await rpc.slot(), 5); assert.equal(await rpc.parallel(), 1);
    assert.deepEqual(log.slice(1).map((c) => [c.via, c.status]), [[VIA_HELIUS, 401], [VIA_PUBLIC, 200]]);
    const n = hits.length; await rpc.slot(); assert.deepEqual(hits.slice(n), ['/public']); // does not keep trying a broken connector
    const sender = make(`${base}/list`), m = hits.length; await assert.rejects(sender.send('AA=='), /Helius answered 401/); assert.ok(!hits.slice(m).includes('/public'));
    assert.equal(await make().slot(), 5); assert.equal(await make(`${base}/nothing-here`).slot(), 5);
  } finally { srv.close(); }
});
test('scan: reading in parallel gives the same decisions, and stays within its limits', async () => {
  const s = demo(), p = demoProviders(), real = p.wallet.transaction; let now = 0, most = 0;
  p.wallet.parallel = async () => 4;
  p.wallet.transaction = async (a, b) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, 5)); now--; return real(a, b); };
  await runScan(s, p, { id: 'a', trigger: 'demo' });
  assert.deepEqual(verdicts(s, 'a'), { FJORD: 'eligible', PIPIT: 'not_eligible', TALLOW: 'not_eligible', KELP: 'insufficient_evidence', MOTH: 'insufficient_evidence' });
  assert.equal(most, 4); assert.equal(s.get('SELECT COUNT(*) n FROM signatures WHERE tx IS NULL').n, 0);
});
test('http: retries rate limits, but not client errors', async () => {
  let n = 0; const codes = [429, 503, 200, 400];
  const srv = createServer((_q, r) => { r.statusCode = codes[n++]!; r.end('{}'); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  try {
    await requestJson(url, { provider: 'x', backoffMs: 1 }); assert.equal(n, 3);
    await assert.rejects(requestJson(url, { provider: 'x', backoffMs: 1 }), /400/); assert.equal(n, 4);
  } finally { srv.close(); }
});
test('dexscreener: uses the deepest pair where the token is the base', () => {
  const pair = (price: string, usdLiq: string, addr = 'T') => ({ chainId: 'solana', dexId: 'orca', baseToken: { address: addr, symbol: 'T' }, quoteToken: { symbol: 'USDC' }, priceUsd: price, liquidity: { usd: usdLiq } });
  const m = parseDexScreener([pair('1', '10'), pair('2', '500'), pair('9', '9999', 'X')], 'T', 1)!;
  assert.equal(m.value, usd('2')); assert.equal(m.liquidityUsd, usd('510')); assert.equal(parseDexScreener([], 'T', 1), null);
});

const JUP = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4';
const rpcTx = (o: any = {}) => ({
  slot: '5', blockTime: '1700000000', transaction: { message: { accountKeys: [{ pubkey: 'me' }, { pubkey: 'ata' }, { pubkey: 'usdc' }], instructions: [{ programId: o.program ?? JUP }] } },
  meta: { err: o.err ?? null, fee: '5000', preBalances: ['10000000', '0', '2039280'], postBalances: ['7955720', '2039280', '2039280'], innerInstructions: [],
    preTokenBalances: [{ accountIndex: '2', mint: USDC, owner: 'me', uiTokenAmount: { amount: '100', decimals: '6' } }],
    postTokenBalances: [{ accountIndex: '1', mint: 'T', owner: 'me', uiTokenAmount: { amount: '7', decimals: '0' } }, { accountIndex: '2', mint: USDC, owner: 'me', uiTokenAmount: { amount: '40', decimals: '6' } }] },
});
test('solana: rent for a new token account is not mistaken for a payment', () => {
  const t = normalizeTransaction(rpcTx(), 's', 'me');
  assert.equal(t.solDelta, 0n); assert.equal(t.feeLamports, 5000n); assert.equal(t.swapProgram, 'Jupiter'); assert.equal(t.changes.length, 2);
  assert.equal(normalizeTransaction(rpcTx({ program: 'x' }), 's', 'me').swapProgram, null);
  const f = normalizeTransaction(rpcTx({ err: { x: 1 } }), 's', 'me'); assert.equal(f.ok, false); assert.equal(f.changes.length, 0); assert.equal(f.feeLamports, 5000n);
});

test('token-2022: descriptive extensions are fine, anything else or unreadable is refused', async () => {
  const mint = (...e: string[]) => ({ data: { parsed: { info: { extensions: e.map((extension) => ({ extension, state: {} })) } } } });
  assert.equal(restrictionOf(mint('metadataPointer', 'tokenMetadata')), null); assert.equal(restrictionOf(mint()), null);
  for (const e of ['transferFeeConfig', 'transferHook', 'permanentDelegate', 'scaledUiAmountConfig', 'somethingNew']) assert.match(restrictionOf(mint('tokenMetadata', e))!, new RegExp(e));
  assert.match(restrictionOf(null)!, /could not be read/);
  const rpc = new SolanaRpc('http://unused'), acct = (mintAddr: string) => ({ pubkey: `a-${mintAddr}`, account: { data: { parsed: { info: { mint: mintAddr, tokenAmount: { decimals: '6', amount: '5' } } } } } });
  let n = 0;
  rpc.call = async (m: string) => (m === 'getMultipleAccounts' ? { value: [mint('tokenMetadata'), mint('transferHook')] } : { value: n++ ? [acct('ok'), acct('bad')] : [acct('old')] });
  assert.deepEqual((await rpc.tokenAccounts('w')).map((a) => !!a.restriction), [false, false, true]);
});

test('quick check: a huge wallet or a slow one is stopped, with the reason', async () => {
  const p = demoProviders(), s = new Store(':memory:'); seedDemo(s);
  const many = await runScan(s, p, { id: 'big', trigger: 'manual', maxAccounts: 2 });
  assert.match(many.error!, /holds \d+ tokens, too many/); assert.equal(s.all('SELECT 1 FROM decisions WHERE job_id = ?', 'big').length, 0);
  assert.match((await runScan(s, p, { id: 'slow', trigger: 'manual', stopMs: -1 })).error!, /took too long/);
  assert.ok((await runScan(s, p, { id: 'fine', trigger: 'manual', maxAccounts: 200, stopMs: 60_000 })).summary);
});
test('unread history: a removed wallet no longer counts', () => {
  const s = new Store(':memory:');
  for (const w of ['w1', 'w2']) { s.run("INSERT INTO wallets (address, label, added_at) VALUES (?, 'Wallet', 5)", w); s.run('INSERT INTO signatures (wallet, signature, slot) VALUES (?, ?, 1)', w, 'sig' + w); }
  assert.equal(s.unread(), 2); s.run("UPDATE wallets SET active = 0 WHERE address = 'w1'"); assert.equal(s.unread(), 1);
});
test('profile: a wallet can be named, and the name stays private', () => {
  const s = new Store(':memory:'); s.run("INSERT INTO wallets (address, label, added_at) VALUES ('w1', 'Wallet', 5)");
  assert.equal(s.renameWallet('w1', '  Long\n  term\u202e '), true); assert.deepEqual(s.wallets().map((w) => ({ ...w })), [{ address: 'w1', label: 'Long term', addedAt: 5 }]);
  for (const bad of ['', '   ', 'x'.repeat(31), 7, null, {}]) assert.equal(s.renameWallet('w1', bad), false);
  assert.equal(s.renameWallet('nobody', 'Name'), false); assert.equal(s.wallets()[0]!.label, 'Long term');
  setPublic(s, 'w1', true); assert.doesNotMatch(pack(publicRecord(s)), /Long term/);
});
test('record: nothing is public until chosen, and only listed fields of one wallet are', async () => {
  const s = demo(), other = 'PrivateWa11et';
  s.run('INSERT INTO wallets (address, label, added_at) VALUES (?, ?, ?)', other, 'Other', 1);
  await runScan(s, demoProviders(), { id: 'before', trigger: 'demo' });
  assert.equal(publicRecord(s), null); assert.equal(publicCheck(s, 'before'), null); assert.equal(setPublic(s, 'nobody', true), false);
  assert.equal(setPublic(s, DEMO_WALLET, true, Date.now() + 1), true); await new Promise((r) => setTimeout(r, 5));
  await runScan(s, demoProviders(), { id: 'after', trigger: 'automation' });
  s.run("INSERT INTO jobs (id, trigger, status, attempt, started_at, heartbeat_at, error) VALUES ('bad', 'automation', 'failed', 1, ?, 0, 'secret detail')", Date.now() + 5);
  const r = publicRecord(s)!, text = pack(r);
  assert.deepEqual([r.completed, r.failed, r.checks.length], [1, 1, 2]); assert.equal(publicCheck(s, 'before'), null);
  assert.equal(r.latest!.holdings.length, 5); assert.match(r.latest!.note, /^Checked 5 holdings/);
  for (const hidden of [other, 'secret detail', 'lots', 'SimulatedTx', 'signature', 'dryRun']) assert.ok(!text.includes(hidden), hidden);
  setPublic(s, other, true); assert.equal(publicRecord(s)!.wallet, other); // one at a time
  setPublic(s, other, false); assert.equal(publicRecord(s), null);
});
test('refusals: repeats count once, and a later check scores them', async () => {
  const s = demo(); s.run('DELETE FROM refusals');
  for (const id of ['a', 'b']) await runScan(s, demoProviders(), { id, trigger: 'demo' });
  assert.deepEqual(scoreboard(s, [DEMO_WALLET]).items.map((i) => [i.symbol, i.outcome]).sort(), [['KELP', 'waiting'], ['PIPIT', 'waiting']]);
  s.run('UPDATE refusals SET opened_at = opened_at - 90000000');
  await runScan(s, demoProviders(), { id: 'c', trigger: 'demo' });
  const b = scoreboard(s, [DEMO_WALLET]);
  assert.deepEqual([b.right, b.unclear, b.waiting], [1, 1, 0]); assert.equal(b.items.length, 2);
  s.run('UPDATE refusals SET opened_at = opened_at - 90000000');
  await runScan(s, demoProviders(), { id: 'd', trigger: 'demo' });
  assert.equal(scoreboard(s, [DEMO_WALLET]).items.length, 2); // still the same refusals
  assert.equal(s.get("SELECT COUNT(*) n FROM activity WHERE kind = 'score'").n, 2);
  assert.deepEqual(trackRefusals(s, [], 'e', Date.now()), []); assert.equal(scoreboard(s, ['someone else']).items.length, 0);
});
test('storage: a database from before the record upgrades and stays private', () => {
  const dir = mkdtempSync(join(tmpdir(), 'axlot-')), file = join(dir, 'a.db');
  try {
    const s = new Store(file); seedDemo(s); s.db.exec('DROP TABLE stated_costs; DROP TABLE contact; DROP TABLE outbox; DROP TABLE refusals; ALTER TABLE wallets DROP COLUMN public_since; PRAGMA user_version = 1'); s.close();
    const t = new Store(file); assert.equal(t.wallets().length, 1); assert.equal(publicRecord(t), null); assert.equal(scoreboard(t, [DEMO_WALLET]).items.length, 0); t.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function wallet() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519'); // throwaway key, in memory only
  const address = new PublicKey(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)).toBase58();
  const make = (units: number) => new VersionedTransaction(new TransactionMessage({ payerKey: new PublicKey(address), recentBlockhash: SOL, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units })] }).compileToV0Message());
  const signed = (t: VersionedTransaction) => { t.signatures[0] = new Uint8Array(sign(null, Buffer.from(t.message.serialize()), privateKey)); return Buffer.from(t.serialize()).toString('base64'); };
  return { address, make, signed };
}
const msg = (t: VersionedTransaction) => Buffer.from(t.message.serialize()).toString('base64');
test('signing: only the exact reviewed message, signed by its wallet, is accepted', () => {
  const a = wallet(), b = wallet(), t = a.make(1);
  assert.ok(checkSigned(a.signed(t), msg(t), a.address).signature.length > 80);
  assert.throws(() => checkSigned(a.signed(a.make(2)), msg(t), a.address), /changed the transaction/);
  assert.throws(() => checkSigned(b.signed(a.make(1)), msg(t), a.address), /does not belong/);
  assert.throws(() => checkSigned(Buffer.from(a.make(1).serialize()).toString('base64'), msg(t), a.address), /does not belong/);
  assert.throws(() => checkSigned('zzz', msg(t), a.address), Refusal);
});
test('transactions: dry-run blocks sending, and a signed one is sent exactly once', async () => {
  const s = new Store(':memory:'), a = wallet(), t = a.make(1); let sent = 0;
  const rpc = { send: async () => { sent++; throw new Error('timeout'); } } as any;
  const d = { name: 'live' as const, store: s, providers: {} as any, rpc };
  const q = { ...quote(), retrievedAt: Date.now() };
  s.run("INSERT INTO proposals (id, wallet, mint, status, message, body, last_valid_height, created_at, updated_at) VALUES ('p', ?, 'm', 'prepared', ?, ?, 100, 0, 0)", a.address, msg(t), pack({ symbol: 'T', mint: 'm', quote: q }));
  await assert.rejects(submit(d, 'p', a.signed(t)), /Dry-run/);
  s.saveSettings({ ...s.settings(), dryRun: false });
  await submit(d, 'p', a.signed(t)); assert.equal(sent, 1);
  assert.equal(s.get("SELECT status FROM proposals WHERE id = 'p'").status, 'submitted'); // send error is not proof of failure
  await assert.rejects(submit(d, 'p', a.signed(t)), /already used/); assert.equal(sent, 1);
  const at = (height: number, st: any) => settle({ store: s, rpc: { blockHeight: async () => height, status: async () => st } });
  const now = () => s.get("SELECT status FROM proposals WHERE id = 'p'").status;
  await at(200, null); assert.equal(now(), 'submitted');
  await at(200, { confirmation: 'confirmed', err: null }); assert.equal(now(), 'submitted');
  await at(200, { confirmation: 'finalized', err: null }); assert.equal(now(), 'confirmed');
});
test('transactions: failed and expired ones are recorded as such', async () => {
  for (const [st, want] of [[{ err: { x: 1 }, confirmation: 'finalized' }, 'failed'], [null, 'expired']] as const) {
    const s = new Store(':memory:');
    s.run("INSERT INTO proposals (id, wallet, mint, status, signature, body, last_valid_height, created_at, updated_at) VALUES ('p', 'w', 'm', 'submitted', 'sig', ?, 100, 0, 0)", pack({ symbol: 'T' }));
    await settle({ store: s, rpc: { blockHeight: async () => 1000, status: async () => st as any } });
    assert.equal(s.get('SELECT status FROM proposals').status, want);
  }
});
test('transactions: unknown programs and extra signers are refused', () => {
  const ix = (programId: string, accounts: any[] = []) => ({ programId, accounts, data: '' });
  const leg = (x: any) => ({ setupInstructions: [], swapInstruction: x, otherInstructions: [], blockhashWithMetadata: { blockhash: Array(32).fill('1'), lastValidBlockHeight: '9' } });
  const w = wallet().address, q = (x: any) => ({ ...quote(), legs: { sell: leg(x), rebuy: leg(ix(JUP)), cuPrice: 1n } });
  assert.equal(buildAtomic(q(ix(JUP)), w, 1000).lastValidHeight, 9);
  assert.throws(() => buildAtomic(q(ix(SOL)), w, 1000), /recognise/);
  assert.throws(() => buildAtomic(q(ix(JUP, [{ pubkey: SOL, isSigner: true, isWritable: false }])), w, 1000), /someone other than you/);
});
test('review: demo prepares for an eligible holding only, and can never send', async () => {
  const s = demo(), p = demoProviders(), d = { name: 'demo' as const, store: s, providers: p, rpc: null };
  await runScan(s, p, { id: 'j', trigger: 'demo' });
  const ok = await prepare(d, DEMO_WALLET, 'DemoFjord'); assert.ok('id' in ok);
  await assert.rejects(submit(d, ok.id, 'x'), /never sends/);
  assert.ok('refused' in await prepare(d, DEMO_WALLET, 'DemoMoth')); assert.ok('refused' in await prepare(d, DEMO_WALLET, 'DemoPipit'));
});

const PAID = 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', POOL = '5zpyutJu9ee6jFymDGoK7F6S5Kczqtc9FomP3ueKuyA9';
const poolRow = (o: { other?: string; usd?: string; at?: string; address?: string } = {}) => ({
  attributes: { address: o.address ?? POOL, reserve_in_usd: o.usd ?? '90000.5', pool_created_at: o.at ?? '2026-01-01T00:00:00Z' },
  relationships: { base_token: { data: { id: `solana_${PAID}` } }, quote_token: { data: { id: `solana_${o.other ?? SOL}` } } },
});
const candles = (row: string[], mint = PAID) => ({ data: { attributes: { ohlcv_list: [row] } }, meta: { base: { address: mint }, quote: { address: SOL } } });
test('past prices: only deep pools against SOL or a stablecoin count', () => {
  const pick = (...r: object[]) => parsePools({ data: r }, PAID).map((p) => p.reserveUsd);
  assert.deepEqual(pick(poolRow({ usd: '30000' }), poolRow({ usd: '80000', other: USDC })), [usd('80000'), usd('30000')]);
  assert.deepEqual(pick(poolRow({ usd: '24999' }), poolRow({ other: 'SomeOtherToken' }), poolRow({ address: 'not/an/address' })), []);
  assert.deepEqual(parsePools({}, PAID), []);
});
test('past prices: uses the low, and refuses thin, jumpy, missing or mismatched candles', () => {
  assert.equal(parseCandle(candles(['900', '1.1', '1.2', '1', '1.1', '5000']), PAID, 900)!.usd, usd('1'));
  assert.equal(parseCandle(candles(['900', '1.1', '1.2', '1', '1.1', '5000']), PAID, 900)!.confidence, 'estimated');
  for (const bad of [['900', '1', '1.2', '1', '1', '999'], ['900', '1', '1.3', '1', '1', '5000'], ['1800', '1', '1', '1', '1', '5000'], ['900', '1', '1', '0', '1', '5000']]) assert.equal(parseCandle(candles(bad), PAID, 900), null);
  assert.equal(parseCandle(candles(['900', '1', '1', '1', '1', '5000'], 'Another'), PAID, 900), null);
});
test('past prices: too old is unknown, too recent waits, and a pool newer than the trade is ignored', async (t) => {
  const now = Date.parse('2026-12-27T12:00:00Z'), at = now / 1000 - 86_400, urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (u: string) => { urls.push(u); return new Response(JSON.stringify(u.includes('/tokens/') ? { data: [poolRow({ usd: '99000', at: '2026-12-27T00:00:00Z', address: USDC }), poolRow()] } : candles([String(at), '2', '2.1', '2', '2', '5000']))); });
  const h = new GeckoHistory({ gapMs: 0, now: () => now });
  assert.equal(await h.usdAt(PAID, now / 1000 - 200 * 86_400), null); await assert.rejects(h.usdAt(PAID, now / 1000 - 60), /too recent/); assert.equal(urls.length, 0);
  assert.equal((await h.usdAt(PAID, at + 30))!.usd, usd('2')); assert.ok(urls[1]!.includes(POOL)); assert.equal(urls.length, 2);
  assert.ok(urls.every((u) => !u.includes(DEMO_WALLET)));
});
test('past prices: a quiet deepest pool hands over to the next one', async (t) => {
  const now = Date.parse('2026-12-27T12:00:00Z'), at = now / 1000 - 86_400;
  t.mock.method(globalThis, 'fetch', async (u: string) => new Response(JSON.stringify(u.includes('/tokens/') ? { data: [poolRow({ usd: '99000', address: USDC }), poolRow()] } : candles([String(at), '2', '2.1', '2', '2', u.includes(POOL) ? '5000' : '0']))));
  assert.equal((await new GeckoHistory({ gapMs: 0, now: () => now }).usdAt(PAID, at))!.usd, usd('2'));
});
test('check: selling a token for USDC looks up no past price, even while USDC is held', async () => {
  const s = demo(), base = demoProviders(), asked: string[] = [], at = 1_790_000_000;
  const tx = { signature: 'sale1', wallet: DEMO_WALLET, slot: 5, blockTime: at, ok: true, feeLamports: 5000n, solDelta: 0n, swapProgram: 'Jupiter', changes: [{ account: 'a1', mint: 'SoldToken', decimals: 6, pre: 4_000_000n, post: 0n }, { account: 'a2', mint: USDC, decimals: 6, pre: 0n, post: 2_000_000n }] };
  const p = { ...base, price: { name: 'fake', prices: async () => new Map() }, wallet: { ...base.wallet, tokenAccounts: async () => [{ account: 'a2', mint: USDC, decimals: 6, raw: 2_000_000n, program: 'p', restriction: null }], signatures: async (_a: string, o: any) => (o.before || o.until ? [] : [{ signature: 'sale1', slot: 5, blockTime: at, ok: true }]), transaction: async () => tx },
    history: { name: 'fake', usdAt: async (m: string) => { asked.push(m); return null; } } } as any;
  assert.equal((await runScan(s, p, { id: 'a', trigger: 'demo' })).error, undefined);
  assert.equal(s.transactions(DEMO_WALLET).length, 1); assert.deepEqual(asked, []);
});
test('check: a token bought with another token gets an estimated cost, a dead end is asked once, and a failure is retried', async () => {
  const [got, paid] = ['GotToken', 'PaidToken'], run = async (answer: () => any) => {
    const s = demo(), base = demoProviders(), asked: string[] = [], at = 1_790_000_000;
    const tx = { signature: 'swap1', wallet: DEMO_WALLET, slot: 5, blockTime: at, ok: true, feeLamports: 5000n, solDelta: 0n, swapProgram: 'Jupiter', changes: [{ account: 'a1', mint: paid, decimals: 6, pre: 4_000_000n, post: 0n }, { account: 'a2', mint: got, decimals: 6, pre: 0n, post: 2_000_000n }] };
    const p = { ...base, price: { name: 'fake', prices: async () => new Map() }, market: { name: 'fake', market: async () => null }, wallet: { ...base.wallet, tokenAccounts: async () => [{ account: 'a2', mint: got, decimals: 6, raw: 2_000_000n, program: 'p', restriction: null }], signatures: async (_a: string, o: any) => (o.before || o.until ? [] : [{ signature: 'swap1', slot: 5, blockTime: at, ok: true }]), transaction: async () => tx },
      history: { name: 'fake', usdAt: async (m: string) => { asked.push(m); return answer(); } } } as any;
    const lot = () => unpack(s.get('SELECT body FROM lots WHERE mint = ?', got).body);
    for (const id of ['a', 'b']) { const r = await runScan(s, p, { id, trigger: 'demo' }); assert.equal(r.error, undefined); }
    return { lot: lot(), asked: asked.filter((m) => m === paid).length };
  };
  const good = await run(() => ({ usd: usd('3'), confidence: 'estimated', source: 'test' }));
  assert.equal(good.lot.costUsd, usd('12')); assert.equal(good.lot.costConfidence, 'estimated'); assert.equal(good.asked, 1);
  const none = await run(() => null); assert.equal(none.lot.costUsd, null); assert.equal(none.asked, 1);
  const down = await run(() => { throw new Error('offline'); }); assert.equal(down.lot.costUsd, null); assert.equal(down.asked, 2);
});
test('stated cost: kept through later checks, tried out without saving, and removable', async () => {
  const s = demo(), p = demoProviders(), moth = () => s.all('SELECT body FROM decisions ORDER BY id DESC LIMIT 5').map((r) => unpack(r.body)).find((r) => r.symbol === 'MOTH');
  await runScan(s, p, { id: 'a', trigger: 'demo' });
  const before = moth(); assert.equal(before.decision.headline, 'Arrived by transfer');
  const cost = { raw: before.evidence.askRaw, usd: usd('900') };
  const tried = await whatIf(s, p, before.evidence, cost);
  assert.equal(tried.decision.verdict, 'eligible'); assert.equal(tried.evidence.level, 'stated');
  assert.equal(s.statedCost(before.wallet, before.mint), null);
  s.stateCost(before.wallet, before.mint, cost); await runScan(s, p, { id: 'b', trigger: 'demo' });
  assert.equal(moth().decision.costUsd, usd('900')); assert.match(s.get("SELECT body FROM notes WHERE job_id = 'b'").body, /MOTH .*uses the cost you entered/);
  // The re-check before a transaction uses the same number.
  assert.ok('id' in await prepare({ name: 'demo', store: s, providers: p, rpc: null }, before.wallet, before.mint));
  s.stateCost(before.wallet, before.mint, null); await runScan(s, p, { id: 'c', trigger: 'demo' });
  assert.equal(moth().decision.verdict, 'insufficient_evidence');
});
test('note: several tokens that arrived by transfer share one line', async () => {
  const s = demo(); await runScan(s, demoProviders(), { id: 'a', trigger: 'demo' });
  const all = s.all('SELECT body FROM decisions').map((r) => unpack(r.body)), m = all.find((r) => r.symbol === 'MOTH');
  const lines = briefing([...all, { ...m, symbol: 'OTHER' }]).split('\n');
  assert.equal(lines.filter((l) => /arrived by transfer/.test(l)).length, 1); assert.match(lines.at(-1)!, /^2 tokens arrived by transfer/); assert.equal(lines.length, 6);
});
test('solana: a read is retried when the node asks for it, but sending is not', async () => {
  let hits = 0;
  const srv = createServer((_q, r) => { hits++; r.setHeader('content-type', 'application/json'); r.end(JSON.stringify(hits % 2 ? { error: { code: -32019, message: 'Failed to query long-term storage; please try again' } } : { result: 7 })); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const rpc = new SolanaRpc(`http://127.0.0.1:${(srv.address() as AddressInfo).port}`, { gapMs: 0, backoffMs: 1 });
  try { assert.equal(await rpc.slot(), 7); assert.equal(hits, 2); await assert.rejects(rpc.send('AA=='), /try again/); assert.equal(hits, 3); } finally { srv.close(); }
});
test('week: sums up only the last seven days of the wallets being watched', async () => {
  const s = demo(); await runScan(s, demoProviders(), { id: 'a', trigger: 'demo' });
  const w = week(s); assert.deepEqual([w.completed, w.failed, w.tokens, w.worth, w.right, w.cautious], [1, 0, 5, ['FJORD'], 2, 1]);
  assert.equal(w.reasons.reduce((n, r) => n + r.tokens, 0), 3); assert.match(weekText(w), /I finished 1 check\. I looked at 5 tokens\.[\s\S]*FJORD[\s\S]*right 2, too cautious 1/);
  const later = week(s, Date.now() + 8 * 86_400_000); assert.deepEqual([later.completed, later.tokens, later.right], [0, 0, 0]);
  s.run('UPDATE wallets SET active = 0'); assert.equal(week(s).tokens, 0);
});
test('messages: off by default, one per token a day, scheduled checks only, and never the wallet address', async () => {
  const s = demo(), p = demoProviders(), sent: any[] = [], mailer = { send: async (m: any) => { sent.push(m); } }, H = 3_600_000;
  await runScan(s, p, { id: 'auto:0', trigger: 'automation' }); assert.equal(s.get('SELECT COUNT(*) n FROM outbox').n, 0);
  setContact(s, { email: 'me@example.com', eligible: true, weekly: true }); s.run('DELETE FROM decisions');
  await runScan(s, p, { id: 'm', trigger: 'manual' }); assert.equal(s.get('SELECT COUNT(*) n FROM outbox').n, 0);
  s.run('DELETE FROM decisions'); await runScan(s, p, { id: 'auto:1', trigger: 'automation', now: Date.now() + H });
  assert.deepEqual(await sendWaiting(s, mailer), { sent: 1, failed: 0 }); assert.deepEqual(await sendWaiting(s, mailer), { sent: 0, failed: 0 });
  assert.equal(sent[0].subject, 'FJORD is worth your review'); assert.equal(sent[0].to, 'me@example.com'); assert.ok(!sent[0].text.includes(DEMO_WALLET)); assert.match(sent[0].text, /isn't tax advice/);
  s.run('DELETE FROM decisions'); await runScan(s, p, { id: 'auto:2', trigger: 'automation', now: Date.now() + 2 * H }); assert.equal((await sendWaiting(s, mailer)).sent, 0);
  // A hostile token name can't put a link in the message.
  const bad = { ...unpack(s.get("SELECT body FROM decisions WHERE verdict = 'eligible'").body), symbol: 'claim https://evil.com/x', mint: 'OtherMint' };
  queueMessages(s, 'x', [bad], Date.now()); await sendWaiting(s, mailer); assert.doesNotMatch(sent.at(-1).subject + sent.at(-1).text, /evil\.com|https?:/);
  // Weekly, once, a week after it was turned on.
  queueMessages(s, 'w0', [], Date.now() + 6 * 24 * H); assert.equal(s.get("SELECT COUNT(*) n FROM outbox WHERE kind = 'weekly'").n, 0);
  const t = Date.now() + 7 * 24 * H + 1; queueMessages(s, 'w1', [], t); queueMessages(s, 'w2', [], t + H); assert.equal(s.get("SELECT COUNT(*) n FROM outbox WHERE kind = 'weekly'").n, 1);
  assert.equal((await sendWaiting(s, mailer, t)).sent, 1); assert.equal(sent.at(-1).subject, 'Your week with Axlot');
});
test('messages: a failure stops after three tries, old alerts are dropped, and removing the address clears them', async () => {
  const s = demo(), down = { send: async () => { throw new Error('Resend answered 500'); } }; await runScan(s, demoProviders(), { id: 'a', trigger: 'demo' });
  const r = unpack(s.get("SELECT body FROM decisions WHERE verdict = 'eligible'").body); setContact(s, { email: 'me@example.com', eligible: true, weekly: false });
  queueMessages(s, 'a', [r], Date.now()); for (let i = 0; i < 5; i++) await sendWaiting(s, down);
  assert.equal(s.get('SELECT tries FROM outbox').tries, 3); assert.equal(s.get("SELECT COUNT(*) n FROM activity WHERE kind = 'message'").n, 1);
  s.run('DELETE FROM outbox'); queueMessages(s, 'b', [r], Date.now() - 7 * 3_600_000); assert.deepEqual(await sendWaiting(s, down), { sent: 0, failed: 0 });
  setContact(s, null); assert.equal(contact(s), null); assert.equal(s.get('SELECT COUNT(*) n FROM outbox').n, 0);
  assert.ok(isEmail('a.b+c@mail.example.org')); for (const x of ['', 'a', 'a@b', 'a@b.co,c@d.co', 'a@b.co\nBcc: x@y.zz', '<a@b.co>', 5]) assert.ok(!isEmail(x));
});
test('resend: goes through the connector only, with a key that stops duplicates', async () => {
  let got: any = null, code = 200;
  const srv = createServer(async (q, r) => {
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    if (q.url === '/list') { r.end(JSON.stringify({ connections: [{ provider: 'jupiter', gateway_base_url: 'http://no' }, { provider: 'resend', gateway_base_url: `${base}/gw` }] })); return; }
    let b = ''; for await (const c of q) b += c;
    got = { url: q.url, auth: q.headers.authorization, key: q.headers['idempotency-key'], body: JSON.parse(b) }; r.statusCode = code; r.end('{"id":"1"}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const calls: any[] = [], m = new Resend({ listUrl: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/list`, onCall: (c) => calls.push(c) }), mail = { key: 'k1', to: 'me@example.com', subject: 'S', text: 'T' };
    assert.equal(await m.ready(), true); await m.send(mail);
    assert.deepEqual([got.url, got.auth, got.key], ['/gw/emails', undefined, 'k1']); assert.deepEqual(got.body.to, ['me@example.com']); assert.equal(calls[0].status, 200);
    code = 403; await assert.rejects(m.send(mail), /Resend answered 403/);
  } finally { srv.close(); }
  const none = new Resend({}); assert.equal(await none.ready(), false); await assert.rejects(none.send({ key: 'k', to: 'a@b.co', subject: '', text: '' }), /only works on a Fly.io Sprite/);
});
