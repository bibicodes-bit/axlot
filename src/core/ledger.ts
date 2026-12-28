// Deterministic acquisition-lot engine.
//
// Lot selection: FIFO per wallet and mint. This is an internal bookkeeping
// method, not a tax method for any jurisdiction.
//
// Evidence rule: every token account's balances must chain. Each transaction
// states the balance before and after; if "before" doesn't equal the previous
// "after", a transaction is missing and the holding can't be relied on.
import { SOL, STABLES, isCash } from './types.ts';
import type { Disposal, HoldingEvidence, Issue, Lot, NormTx, StatedCost, TokenBalance, TxKind, UsdQuote } from './types.ts';
import { ONE, usdValue } from './decimal.ts';

/** A small SOL movement beside a token-for-token swap is a tip or rent, not a third asset. */
const SIDE_COST_LAMPORTS = 10_000_000n;
/** In a "gasless" swap someone else pays the fee and the deposit for up to two new token accounts. That deposit isn't a second purchase. */
const SPONSORED_DEPOSIT_LAMPORTS = 4_400_000n;

export interface NetChange { mint: string; decimals: number; raw: bigint }

export function netChanges(tx: NormTx): { ins: NetChange[]; outs: NetChange[] } {
  const net = new Map<string, NetChange>();
  for (const c of tx.changes) {
    if (c.mint === SOL) continue; // already inside solDelta
    const e = net.get(c.mint) ?? { mint: c.mint, decimals: c.decimals, raw: 0n };
    e.raw += c.post - c.pre;
    net.set(c.mint, e);
  }
  const tokens = [...net.values()].filter((n) => n.raw !== 0n);
  const bothSides = tokens.some((n) => n.raw > 0n) && tokens.some((n) => n.raw < 0n);
  const sideCost = bothSides && (tx.solDelta <= 0n ? -tx.solDelta <= SIDE_COST_LAMPORTS : tx.feeLamports === 0n && tx.solDelta <= SPONSORED_DEPOSIT_LAMPORTS);
  if (tx.solDelta !== 0n && !sideCost) tokens.push({ mint: SOL, decimals: 9, raw: tx.solDelta });
  return {
    ins: tokens.filter((n) => n.raw > 0n),
    outs: tokens.filter((n) => n.raw < 0n).map((n) => ({ ...n, raw: -n.raw })),
  };
}

export function classify(tx: NormTx): TxKind {
  if (!tx.ok) return 'failed';
  if (tx.harvest) return 'harvest';
  const { ins, outs } = netChanges(tx);
  if (!ins.length && !outs.length) return 'no_change';
  if (ins.length === 1 && outs.length === 1) return tx.swapProgram ? 'swap' : 'unsupported';
  const tokenIns = ins.filter((n) => n.mint !== SOL), tokenOuts = outs.filter((n) => n.mint !== SOL);
  if (ins.length && outs.length) return 'unsupported';
  return ins.length ? (tokenIns.length <= 1 ? 'transfer_in' : 'unsupported')
    : (tokenOuts.length <= 1 ? 'transfer_out' : 'unsupported');
}

export interface LedgerInput {
  txs: NormTx[];
  balances: { wallet: string; accounts: TokenBalance[] }[];
  /** Historical USD price per whole token, or null when there is no evidence. */
  usdAt: (mint: string, blockTime: number | null) => UsdQuote | null;
  historyWarnings?: string[];
}

export function buildLedger(input: LedgerInput): HoldingEvidence[] {
  const seen = new Set<string>();
  const txs = input.txs.filter((t) => {
    const k = `${t.wallet}|${t.signature}`;
    return seen.has(k) ? false : (seen.add(k), true);
  });
  const running = new Map<string, bigint>();
  const lots = new Map<string, Lot[]>();
  const disposals = new Map<string, Disposal[]>();
  const issues = new Map<string, Issue[]>();
  const transit = new Map<string, Lot[]>();
  let seq = 0;

  const list = <T,>(m: Map<string, T[]>, k: string) => m.get(k) ?? (m.set(k, []), m.get(k)!);
  const key = (t: { wallet: string }, mint: string) => `${t.wallet}|${mint}`;

  const addLot = (t: NormTx, mint: string, decimals: number, raw: bigint, origin: Lot['origin'], cost: UsdQuote | null, why: string) => {
    if (raw <= 0n) return;
    list(lots, key(t, mint)).push({
      id: `${t.signature.slice(0, 12)}:${seq++}`, mint, decimals, signature: t.signature, blockTime: t.blockTime,
      origin, originalRaw: raw, remainingRaw: raw, costUsd: cost?.usd ?? null,
      costConfidence: cost?.confidence ?? 'unknown', costSource: cost?.source ?? why, feeLamports: t.feeLamports,
    });
  };

  /** Takes `raw` from the oldest lots. Returns the pieces taken. */
  const consume = (t: NormTx, mint: string, raw: bigint): Lot[] => {
    const taken: Lot[] = [];
    let left = raw;
    for (const lot of list(lots, key(t, mint))) {
      if (left === 0n) break;
      const take = lot.remainingRaw < left ? lot.remainingRaw : left;
      if (take === 0n) continue;
      taken.push({ ...lot, originalRaw: take, remainingRaw: take, costUsd: lot.costUsd === null ? null : (lot.costUsd * take) / lot.originalRaw });
      lot.remainingRaw -= take;
      left -= take;
    }
    if (left > 0n) list(issues, key(t, mint)).push({ code: 'shortfall', blocking: true, signature: t.signature, message: 'More tokens left the wallet than its recorded acquisitions explain.' });
    return taken;
  };
  const costOf = (pieces: Lot[]) => pieces.some((p) => p.costUsd === null) ? null : pieces.reduce((s, p) => s + p.costUsd!, 0n);

  const valueOf = (n: NetChange, t: NormTx): UsdQuote | null => {
    if (STABLES.has(n.mint)) return { usd: usdValue(n.raw, n.decimals, ONE), confidence: 'verified', source: 'Stablecoin amount in the swap, counted at $1.00' };
    const q = input.usdAt(n.mint, t.blockTime);
    return q && { usd: usdValue(n.raw, n.decimals, q.usd), confidence: q.confidence, source: q.source };
  };

  const chain = (t: NormTx) => {
    for (const c of t.changes) {
      if (c.mint === SOL) continue;
      const known = running.get(c.account);
      if (known === undefined ? c.pre > 0n : c.pre > known) {
        addLot(t, c.mint, c.decimals, c.pre - (known ?? 0n), known === undefined ? 'opening_balance' : 'gap', null,
          known === undefined ? 'Held before the earliest transaction found' : 'Arrived in a transaction that could not be found');
      } else if (known !== undefined && c.pre < known) consume(t, c.mint, known - c.pre);
      if (known === undefined && c.pre > 0n)
        list(issues, key(t, c.mint)).push({ code: 'opening_balance', blocking: false, signature: t.signature, message: 'The wallet already held this token before the earliest transaction found.' });
      if (known !== undefined && known !== c.pre)
        list(issues, key(t, c.mint)).push({ code: 'history_gap', blocking: true, signature: t.signature, message: 'A balance changed between two known transactions, so at least one transaction is missing.' });
      running.set(c.account, c.post);
    }
  };

  for (const t of order(txs, running)) {
    if (!t.ok) continue; // a failed transaction costs a fee and moves nothing
    chain(t);
    const kind = classify(t);
    const { ins, outs } = netChanges(t);
    if (kind === 'harvest') {
      const h = t.harvest!;
      const net = [...ins, ...outs.map((o) => ({ ...o, raw: -o.raw }))];
      const tokenNet = net.find((n) => n.mint === h.mint)?.raw ?? 0n;
      const usdcNet = net.find((n) => STABLES.has(n.mint))?.raw ?? 0n;
      const dec = t.changes.find((c) => c.mint === h.mint)?.decimals ?? 0;
      const spend: UsdQuote = { usd: usdValue(h.rebuySpendUsdcRaw, 6, ONE), confidence: 'verified', source: 'USDC spent by the rebuy leg' };
      const sold = consume(t, h.mint, h.soldRaw);
      list(disposals, key(t, h.mint)).push({ mint: h.mint, signature: t.signature, blockTime: t.blockTime, raw: h.soldRaw, kind: 'harvest', costUsd: costOf(sold), proceedsUsd: spend.usd + usdValue(usdcNet, 6, ONE) });
      addLot(t, h.mint, dec, h.soldRaw + tokenNet, 'harvest', spend, '');
    } else if (kind === 'swap') {
      const [i] = ins, [o] = outs;
      if (!isCash(o!.mint)) {
        const sold = consume(t, o!.mint, o!.raw);
        list(disposals, key(t, o!.mint)).push({ mint: o!.mint, signature: t.signature, blockTime: t.blockTime, raw: o!.raw, kind: 'swap', costUsd: costOf(sold), proceedsUsd: valueOf(i!, t)?.usd ?? null });
      }
      if (!isCash(i!.mint)) addLot(t, i!.mint, i!.decimals, i!.raw, 'swap', valueOf(o!, t), 'Bought with a token that has no historical price evidence');
    } else if (kind === 'transfer_out' || kind === 'transfer_in' || kind === 'unsupported') {
      for (const o of outs) if (!isCash(o.mint)) {
        const pieces = consume(t, o.mint, o.raw);
        if (kind === 'transfer_out') transit.set(`${t.signature}|${o.mint}`, pieces);
        else list(issues, key(t, o.mint)).push({ code: 'unsupported_tx', blocking: false, signature: t.signature, message: 'Some tokens left in a transaction type Axlot does not interpret.' });
      }
      for (const i of ins) if (!isCash(i.mint)) {
        const moved = kind === 'transfer_in' ? transit.get(`${t.signature}|${i.mint}`) : undefined;
        if (moved && moved.reduce((s, p) => s + p.remainingRaw, 0n) === i.raw) {
          for (const p of moved) list(lots, key(t, i.mint)).push({ ...p, id: `${p.id}>${seq++}`, origin: 'linked_transfer' });
        } else if (kind === 'transfer_in') addLot(t, i.mint, i.decimals, i.raw, 'transfer_in', null, 'Received by transfer; what was paid for it is not known');
        else addLot(t, i.mint, i.decimals, i.raw, 'unsupported', null, 'Received in a transaction type Axlot does not interpret');
      }
    }
  }

  const out: HoldingEvidence[] = [];
  for (const { wallet, accounts } of input.balances) {
    const mints = new Map<string, TokenBalance[]>();
    for (const a of accounts) if (!isCash(a.mint)) list(mints, a.mint).push(a);
    for (const [mint, accts] of mints) {
      const balanceRaw = accts.reduce((s, a) => s + a.raw, 0n);
      if (balanceRaw === 0n) continue;
      const k = `${wallet}|${mint}`;
      const found = [...(issues.get(k) ?? [])];
      const held = (lots.get(k) ?? []).filter((l) => l.remainingRaw > 0n);
      const lotTotal = held.reduce((s, l) => s + l.remainingRaw, 0n);
      if (accts.some((a) => (running.get(a.account) ?? 0n) !== a.raw) || lotTotal !== balanceRaw)
        found.push({ code: 'balance_mismatch', blocking: true, message: 'The transactions found do not add up to the balance held now.' });
      const unknown = held.filter((l) => l.costUsd === null);
      for (const why of new Set(unknown.map((l) => l.costSource)))
        found.push({ code: 'unknown_cost', blocking: true, message: `${why}.` });
      for (const w of input.historyWarnings ?? []) found.push({ code: 'history_partial', blocking: false, message: w });
      const unsupported = accts.find((a) => a.restriction)?.restriction;
      if (unsupported) found.unshift({ code: 'token_2022', blocking: true, message: unsupported });
      const blocked = found.some((i) => i.blocking);
      const sent = held.filter((l) => l.origin === 'transfer_in').length;
      // True when every token is traced and only its price is missing. A balance from before the first transaction found, or from a missing one, isn't traced.
      const traced = unknown.length > 0 && found.every((i) => !i.blocking || i.code === 'unknown_cost') && unknown.every((l) => l.origin !== 'opening_balance' && l.origin !== 'gap');
      out.push({
        wallet, mint, decimals: accts[0]!.decimals, balanceRaw, lots: held, disposals: disposals.get(k) ?? [], issues: found,
        arrived: !traced || sent === 0 ? null : sent === held.length ? 'all' : 'part',
        askRaw: !blocked || unsupported ? null : traced ? unknown.reduce((s, l) => s + l.remainingRaw, 0n) : balanceRaw,
        level: unsupported ? 'unsupported' : blocked ? 'incomplete' : held.every((l) => l.costConfidence === 'verified') ? 'verified' : 'estimated',
        costUsd: blocked ? null : held.reduce((s, l) => s + (l.costUsd! * l.remainingRaw) / l.originalRaw, 0n),
      });
    }
  }
  return out;
}

/** Fills the unknown costs with the owner's number. It only counts for the exact amount it was given for, and never replaces a proven cost. */
export function withStated(e: HoldingEvidence, s: StatedCost | null): HoldingEvidence {
  if (!s || e.askRaw == null) return e;
  const issues = e.issues.filter((i) => i.code !== 'stated_cost' && i.code !== 'stated_stale');
  if (s.raw !== e.askRaw) return { ...e, issues: [{ code: 'stated_stale', blocking: true, message: 'The amount has changed since you said what you paid, so your number was set aside.' }, ...issues] };
  let rawLeft = s.raw, usdLeft = s.usd;
  const source = "The cost you entered. Axlot can't verify it", open = e.lots.filter((l) => l.costUsd === null || l.costConfidence === 'stated');
  // If the purchases found don't explain the balance, the number covers all of it and replaces them.
  const traced = issues.every((i) => !i.blocking || i.code === 'unknown_cost') && open.reduce((t, l) => t + l.remainingRaw, 0n) === s.raw;
  const lots: Lot[] = !traced ? [{ id: 'stated', mint: e.mint, decimals: e.decimals, signature: '', blockTime: null, origin: 'unsupported', originalRaw: s.raw, remainingRaw: s.raw, costUsd: s.usd, costConfidence: 'stated', costSource: source, feeLamports: 0n }] : e.lots.map((l): Lot => {
    if (l.costUsd !== null && l.costConfidence !== 'stated') return l;
    // Split by amount. The last piece takes what rounding leaves, so the total is exact.
    const usd = (usdLeft * l.remainingRaw) / rawLeft;
    rawLeft -= l.remainingRaw; usdLeft -= usd;
    return { ...l, originalRaw: l.remainingRaw, costUsd: usd, costConfidence: 'stated', costSource: source };
  });
  return {
    ...e, lots, level: 'stated', costUsd: lots.reduce((t, l) => t + (l.costUsd! * l.remainingRaw) / l.originalRaw, 0n),
    issues: [...issues.filter((i) => !i.blocking), { code: 'stated_cost', blocking: false, message: "This uses a cost you entered. Axlot can't verify it, so the loss is only as good as that number." }],
  };
}

/** Slot order. Within a slot, prefer the transaction whose "before" balances match. */
function* order(txs: NormTx[], running: Map<string, bigint>): Generator<NormTx> {
  const rank = (t: NormTx) => (classify(t) === 'transfer_out' ? 0 : 1);
  const sorted = [...txs].sort((a, b) => a.slot - b.slot || rank(a) - rank(b));
  while (sorted.length) {
    const slot = sorted[0]!.slot;
    let end = 0;
    while (end < sorted.length && sorted[end]!.slot === slot) end++;
    let pick = 0;
    if (end > 1) {
      const group = sorted.slice(0, end);
      const fits = group.findIndex((t) => t.changes.every((c) => {
        if (c.mint === SOL) return true;
        const known = running.get(c.account);
        if (known !== undefined) return known === c.pre;
        // First sighting of this account: go first only if no neighbour leads into it.
        return !group.some((o) => o !== t && o.changes.some((x) => x.account === c.account && x.post === c.pre));
      }));
      if (fits > 0) pick = fits;
    }
    yield sorted.splice(pick, 1)[0]!;
  }
}
