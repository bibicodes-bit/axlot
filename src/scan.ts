import { briefing } from './core/briefing.ts';
import { decide, worthQuoting } from './core/decision.ts';
import type { Decision, DecisionInput } from './core/decision.ts';
import { buildLedger, withStated, classify, netChanges } from './core/ledger.ts';
import { SOL, STABLES, isCash } from './core/types.ts';
import type { HoldingEvidence, MarketObs, NormTx, PriceObs, StatedCost, RoundTripQuote, TokenBalance } from './core/types.ts';
import { pack, unpack } from './db.ts';
import type { Store } from './db.ts';
import { claimJob, heartbeat } from './jobs.ts';
import type { Claim } from './jobs.ts';
import type { Providers } from './providers/types.ts';
import { queueMessages } from './messages.ts';
import { trackRefusals } from './record.ts';

const PAGE = 1000, MAX_PAGES = 3, MAX_HOLDINGS = 25;
/** Public RPC allows about one transaction a second. Reading stops here and resumes next time, well inside the Automation's 10-minute limit. */
const HISTORY_BUDGET_MS = 240_000;
const MAX_TOKEN_PRICES = 20;
/** How much more is read per check when a faster Solana service is connected. */
const FAST = 5;
export interface HoldingRecord {
  wallet: string; mint: string; symbol: string; name: string; evidence: HoldingEvidence;
  price: PriceObs | null; market: MarketObs | null; quote: RoundTripQuote | null; quoteError: string | null; decision: Decision;
}
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Brings saved history up to date. Every page and transaction is saved as it arrives, so an interrupted run resumes. */
export async function syncHistory(store: Store, p: Providers, wallet: string, accounts: TokenBalance[], o: { maxTx: number; deadline: number; beat: () => void }): Promise<string[]> {
  const warnings: string[] = [];
  const parallel = await p.wallet.parallel?.() ?? 1, boost = parallel > 1 ? FAST : 1;
  for (const address of [wallet, ...accounts.map((a) => a.account)]) {
    const cur = () => store.get('SELECT * FROM cursors WHERE wallet = ? AND address = ?', wallet, address);
    const save = (sigs: { signature: string; slot: number }[], c: { newest: string | null; oldest: string | null; complete: number }) => store.tx(() => {
      for (const s of sigs) store.run('INSERT OR IGNORE INTO signatures (wallet, signature, slot) VALUES (?, ?, ?)', wallet, s.signature, s.slot);
      store.run('INSERT INTO cursors VALUES (?, ?, ?, ?, ?) ON CONFLICT (wallet, address) DO UPDATE SET newest = excluded.newest, oldest = excluded.oldest, complete = excluded.complete', wallet, address, c.newest, c.oldest, c.complete);
    });
    const c0 = cur();
    if (c0?.newest) {
      const fresh: { signature: string; slot: number }[] = [];
      for (let before: string | undefined; ;) {
        const page = await p.wallet.signatures(address, { until: c0.newest, limit: PAGE, ...(before && { before }) });
        fresh.push(...page); o.beat();
        if (page.length < PAGE) break;
        before = page.at(-1)!.signature;
      }
      if (fresh.length) save(fresh, { newest: fresh[0]!.signature, oldest: c0.oldest, complete: c0.complete });
    }
    for (let i = 0; i < MAX_PAGES * boost && !cur()?.complete && Date.now() < o.deadline; i++) {
      const c = cur();
      const page = await p.wallet.signatures(address, { limit: PAGE, ...(c?.oldest && { before: c.oldest }) });
      save(page, { newest: c?.newest ?? page[0]?.signature ?? null, oldest: page.at(-1)?.signature ?? c?.oldest ?? null, complete: page.length < PAGE ? 1 : 0 });
      o.beat();
    }
  }
  // Newest first: continuity is checked later, so partial history is detected rather than trusted.
  const todo = store.all('SELECT signature FROM signatures WHERE wallet = ? AND tx IS NULL ORDER BY slot DESC LIMIT ?', wallet, o.maxTx * boost);
  let missing = 0, next = 0;
  const reader = async () => {
    while (next < todo.length && missing < 5 && Date.now() < o.deadline) {
      const { signature } = todo[next++];
      let tx: NormTx | null = null;
      try { tx = await p.wallet.transaction(signature, wallet); } catch (e) { warnings.push(errorText(e)); missing++; continue; }
      o.beat();
      if (tx) store.run('UPDATE signatures SET tx = ? WHERE wallet = ? AND signature = ?', pack(tx), wallet, signature);
    }
  };
  await Promise.all(Array.from({ length: parallel }, reader));
  const left = Number(store.get('SELECT COUNT(*) n FROM signatures WHERE wallet = ? AND tx IS NULL', wallet).n);
  if (left) warnings.push(`${left} older or unavailable ${left === 1 ? 'transaction has' : 'transactions have'} not been read yet.`);
  if (store.get('SELECT 1 FROM cursors WHERE wallet = ? AND complete = 0', wallet)) warnings.push('The transaction list is still being read.');
  return [...new Set(warnings)];
}

/** Finds what was paid when one token was swapped for another. Only for tokens still held, newest first. */
async function loadTokenPrices(store: Store, p: Providers, txs: NormTx[], held: Set<string>, deadline: number, beat: () => void) {
  let left = MAX_TOKEN_PRICES, failed = 0;
  for (const t of [...txs].sort((a, b) => b.slot - a.slot)) {
    if (!left || failed >= 3 || Date.now() >= deadline) break;
    if (t.blockTime === null || classify(t) !== 'swap') continue;
    const { ins: [got], outs: [paid] } = netChanges(t), minute = Math.floor(t.blockTime / 60);
    if (!held.has(got!.mint) || isCash(got!.mint) || isCash(paid!.mint) || store.hasHistoryPrice(paid!.mint, minute)) continue;
    left--;
    try {
      const q = await p.history.usdAt(paid!.mint, t.blockTime);
      store.run('INSERT OR IGNORE INTO history_prices VALUES (?, ?, ?)', paid!.mint, minute, pack(q));
    } catch { failed++; /* not saved, so a later check tries again */ }
    beat();
  }
}

async function loadHistoryPrices(store: Store, p: Providers, txs: NormTx[], deadline: number, beat: () => void) {
  for (const t of txs) {
    if (Date.now() >= deadline) break;
    if (!t.ok || t.solDelta >= 0n || !t.swapProgram || t.blockTime === null) continue;
    const minute = Math.floor(t.blockTime / 60);
    if (store.historyPrice(SOL, minute)) continue;
    try {
      const q = await p.history.usdAt(SOL, t.blockTime);
      if (q) store.run('INSERT OR IGNORE INTO history_prices VALUES (?, ?, ?)', SOL, minute, pack(q));
    } catch { /* stays unknown, so the lot stays uncosted and the engine abstains */ }
    beat();
  }
}

/** Rebuilds lots for every wallet from saved transactions, tagging Axlot's own harvests. */
export function ledgerFor(store: Store, balances: { wallet: string; accounts: TokenBalance[] }[], warnings: string[]): HoldingEvidence[] {
  const own = new Map<string, any>(store.all("SELECT signature, body FROM proposals WHERE signature IS NOT NULL").map((r) => [r.signature, unpack(r.body)]));
  const txs = balances.flatMap((b) => store.transactions(b.wallet)).map((t) => {
    const h = own.get(t.signature);
    return h ? { ...t, harvest: { mint: h.mint, soldRaw: h.quote.sell.inRaw, rebuySpendUsdcRaw: h.quote.rebuy.inRaw } } : t;
  });
  return buildLedger({ txs, balances, historyWarnings: warnings, usdAt: (mint, t) => (t === null ? null : store.historyPrice(mint, Math.floor(t / 60))) }).map((e) => withStated(e, store.statedCost(e.wallet, e.mint)));
}

/** Runs one holding through the same rules with a cost the visitor gives. Saves nothing about it. */
export async function whatIf(store: Store, p: Providers, e: HoldingEvidence, cost: StatedCost): Promise<HoldingRecord> {
  const prices = await p.price.prices([SOL, e.mint], await p.wallet.slot());
  const r = await evaluate(p, store, withStated(e, cost), { price: prices.get(e.mint) ?? null, solPrice: prices.get(SOL)?.value ?? null, lamports: await p.wallet.lamports(e.wallet) });
  if (r.quote) { const { legs: _drop, ...quote } = r.quote; r.quote = quote; }
  return r;
}

export async function evaluate(p: Providers, store: Store, e: HoldingEvidence, ctx: { price: PriceObs | null; solPrice: bigint | null; lamports: bigint | null }): Promise<HoldingRecord> {
  let market: MarketObs | null = null;
  try { market = await p.market.market(e.mint); } catch { /* absent, so the agreement check can't pass */ }
  if (market?.symbol) store.run('INSERT INTO tokens VALUES (?, ?, ?) ON CONFLICT (mint) DO UPDATE SET symbol = excluded.symbol, name = excluded.name', e.mint, market.symbol, market.name);
  const known = store.get('SELECT * FROM tokens WHERE mint = ?', e.mint);
  const symbol = known?.symbol ?? `${e.mint.slice(0, 4)}…${e.mint.slice(-4)}`;
  const settings = store.settings();
  const base: Omit<DecisionInput, 'quote'> = { symbol, evidence: e, price: ctx.price, market, walletLamports: ctx.lamports, settings, now: Date.now() };
  let quote: RoundTripQuote | null = null, quoteError: string | null = null;
  if (worthQuoting(base)) {
    if (ctx.solPrice === null) quoteError = 'No SOL price to value network fees';
    else try { quote = await p.quote.roundTrip({ mint: e.mint, amountRaw: e.balanceRaw, wallet: e.wallet, slippageBps: settings.maxSlippageBps, solPrice: ctx.solPrice }); } catch (err) { quoteError = errorText(err); }
  }
  return { wallet: e.wallet, mint: e.mint, symbol, name: known?.name ?? symbol, evidence: e, price: ctx.price, market, quote, quoteError, decision: decide({ ...base, quote, quoteError, now: Date.now() }) };
}

export interface ScanSummary { holdings: number; eligible: number; notEligible: number; insufficient: number; skippedHoldings: number }

export async function runScan(store: Store, p: Providers, o: { id: string; trigger: 'automation' | 'manual' | 'demo'; now?: number; maxTx?: number; budgetMs?: number; maxHoldings?: number; maxAccounts?: number; stopMs?: number }): Promise<{ claim: Claim; summary?: ScanSummary; error?: string }> {
  const claim = claimJob(store, { id: o.id, trigger: o.trigger, now: o.now ?? Date.now(), intervalMinutes: store.settings().intervalMinutes });
  if (!claim.run) return { claim };
  let beatAt = 0;
  // Everything that isn't already limited by the history budget stops here.
  const stopAt = o.stopMs === undefined ? Infinity : Date.now() + o.stopMs;
  const beat = () => { if (Date.now() > stopAt) throw new Error('it took too long, so it was stopped'); if (Date.now() - beatAt > 5000) { beatAt = Date.now(); heartbeat(store, claim.id); } };
  const deadline = Date.now() + (o.budgetMs ?? HISTORY_BUDGET_MS);
  try {
    const records: HoldingRecord[] = [];
    const balances: { wallet: string; accounts: TokenBalance[] }[] = [];
    const lamports = new Map<string, bigint>();
    const warnings: string[] = [];
    for (const w of store.wallets()) {
      // Decimals 0 with one unit is an NFT, which has no fungible market to harvest.
      const accounts = (await p.wallet.tokenAccounts(w.address)).filter((a) => !(a.decimals === 0 && a.raw === 1n));
      const held = accounts.filter((a) => a.raw > 0n).length;
      if (held > (o.maxAccounts ?? Infinity)) throw new Error(`this wallet holds ${held.toLocaleString('en-US')} tokens, too many for a quick check`);
      lamports.set(w.address, await p.wallet.lamports(w.address)); beat();
      warnings.push(...await syncHistory(store, p, w.address, accounts.filter((a) => a.raw > 0n && !STABLES.has(a.mint)), { maxTx: o.maxTx ?? 400, deadline, beat }));
      await loadHistoryPrices(store, p, store.transactions(w.address), deadline, beat);
      balances.push({ wallet: w.address, accounts });
    }
    const held = new Set(balances.flatMap((b) => b.accounts.filter((a) => a.raw > 0n).map((a) => a.mint)));
    for (const b of balances) await loadTokenPrices(store, p, store.transactions(b.wallet), held, deadline, beat);
    const all = ledgerFor(store, balances, [...new Set(warnings)]);
    const slot = all.length ? await p.wallet.slot() : 0;
    const prices = all.length ? await p.price.prices([...new Set([SOL, ...all.map((e) => e.mint)])], slot) : new Map<string, PriceObs>();
    const holdings = [...all].sort((a, b) => Number(b.level !== 'incomplete') - Number(a.level !== 'incomplete') || Number(prices.has(b.mint)) - Number(prices.has(a.mint))).slice(0, o.maxHoldings ?? MAX_HOLDINGS);
    for (const e of holdings) {
      records.push(await evaluate(p, store, e, { price: prices.get(e.mint) ?? null, solPrice: prices.get(SOL)?.value ?? null, lamports: lamports.get(e.wallet) ?? null }));
      beat();
    }
    const count = (v: string) => records.filter((r) => r.decision.verdict === v).length;
    const summary: ScanSummary = { holdings: records.length, eligible: count('eligible'), notEligible: count('not_eligible'), insufficient: count('insufficient_evidence'), skippedHoldings: all.length - holdings.length };
    const now = Date.now();
    store.tx(() => {
      // Results and completion land together, or not at all.
      if (!store.run("UPDATE jobs SET status = 'completed', finished_at = ?, heartbeat_at = ?, summary = ? WHERE id = ? AND status = 'running' AND attempt = ?", now, now, JSON.stringify(summary), claim.id, claim.attempt)) throw new Error('This check was replaced by a newer one');
      for (const e of all) {
        store.run('DELETE FROM lots WHERE wallet = ? AND mint = ?', e.wallet, e.mint);
        for (const l of e.lots) store.run('INSERT INTO lots VALUES (?, ?, ?, ?)', e.wallet, e.mint, l.id, pack(l));
      }
      const fresh: HoldingRecord[] = [];
      for (const r of records) {
        const before = store.get('SELECT verdict, headline FROM decisions WHERE wallet = ? AND mint = ? ORDER BY id DESC LIMIT 1', r.wallet, r.mint);
        const { legs: _drop, ...quote } = r.quote ?? {};
        store.run('INSERT INTO decisions (job_id, wallet, mint, verdict, headline, body, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)', claim.id, r.wallet, r.mint, r.decision.verdict, r.decision.headline, pack({ ...r, quote: r.quote ? quote : null }), now);
        if (r.decision.verdict === 'eligible' && before?.verdict !== 'eligible') fresh.push(r);
        if (!before || before.verdict !== r.decision.verdict || before.headline !== r.decision.headline)
          store.log(r.decision.verdict === 'eligible' ? 'opportunity' : 'abstained', `${r.symbol}: ${r.decision.headline}`, r.decision.explanation, `${r.wallet}/${r.mint}`, now);
      }
      const seen = records.map((r) => ({ wallet: r.wallet, mint: r.mint, symbol: r.symbol, balanceRaw: r.evidence.balanceRaw, decimals: r.evidence.decimals, decision: r.decision, price: r.price?.value ?? null, second: r.market?.value ?? null }));
      for (const c of trackRefusals(store, seen, claim.id, now))
        store.log('score', `${c.symbol}: ${{ right: 'I was right to hold back', cautious: 'I was too cautious', unclear: "I can't tell if I was right" }[c.outcome]}`, c.text, c.ref, now);
      store.run('INSERT OR REPLACE INTO notes VALUES (?, ?, ?)', claim.id, now, briefing(records, claim.missed));
      store.log('scan', o.trigger === 'automation' ? 'Scheduled check finished' : 'Check finished', `${summary.holdings} holdings checked, ${summary.eligible} worth reviewing.${claim.missed ? ` Caught up after ${claim.missed} missed ${claim.missed === 1 ? 'check' : 'checks'}.` : ''}`, claim.id, now);
      // Checks you start yourself are already on your screen.
      if (o.trigger === 'automation') queueMessages(store, claim.id, fresh, now);
    });
    return { claim, summary };
  } catch (e) {
    const error = errorText(e), now = Date.now();
    store.tx(() => {
      if (store.run("UPDATE jobs SET status = 'failed', finished_at = ?, error = ? WHERE id = ? AND status = 'running' AND attempt = ?", now, error, claim.id, claim.attempt))
        store.log('scan_failed', 'Check failed', `${error}. No decisions were changed.`, claim.id, now);
    });
    return { claim, error };
  }
}
