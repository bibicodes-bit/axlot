// Keeps score of past refusals, and builds the public record of a wallet its owner chose to publish.
import { briefing } from './core/briefing.ts';
import { causeOf, cleared, judge, refusedFrom, REVIEW_MS } from './core/refusals.ts';
import type { Cause, Judgement, Seen } from './core/refusals.ts';
import { pack, unpack } from './db.ts';
import type { Store } from './db.ts';

/** Call inside the transaction that saves a check. Scores what is due, then records new refusals. */
export function trackRefusals(store: Store, seen: Seen[], jobId: string, now: number): (Judgement & { symbol: string; ref: string })[] {
  const at = new Map(seen.map((s) => [`${s.wallet}/${s.mint}`, s])), closed: (Judgement & { symbol: string; ref: string })[] = [];
  const active = new Set(store.wallets().map((w) => w.address));
  for (const r of store.all('SELECT * FROM refusals WHERE ongoing = 1 OR outcome IS NULL')) {
    if (!active.has(r.wallet)) continue;
    const key = `${r.wallet}/${r.mint}`, s = at.get(key) ?? null;
    if (r.outcome === null) {
      const refused = unpack(r.body), j = judge(r.cause, refused, r.opened_at, s, now);
      if (j) {
        store.run('UPDATE refusals SET outcome = ?, closed_at = ?, closed_job = ?, result = ? WHERE id = ?', j.outcome, now, jobId, pack(j), r.id);
        closed.push({ ...j, symbol: refused.symbol, ref: key });
      }
    }
    if (s && r.ongoing && cleared(r.cause as Cause, s.decision)) store.run('UPDATE refusals SET ongoing = 0 WHERE id = ?', r.id);
  }
  const settings = store.settings();
  for (const s of seen) {
    const cause = causeOf(s.decision);
    // One refusal per token and reason at a time, and at most one a day, so repeats can't pad the score.
    if (!cause || store.get('SELECT 1 FROM refusals WHERE wallet = ? AND mint = ? AND cause = ? AND (ongoing = 1 OR outcome IS NULL OR opened_at > ?)', s.wallet, s.mint, cause, now - REVIEW_MS)) continue;
    store.run('INSERT INTO refusals (wallet, mint, cause, opened_at, opened_job, body) VALUES (?, ?, ?, ?, ?, ?)', s.wallet, s.mint, cause, now, jobId, pack(refusedFrom(s, settings)));
  }
  return closed;
}

export interface Score { right: number; cautious: number; unclear: number; waiting: number; avoidedUsd: bigint; missedUsd: bigint; items: any[] }
export function scoreboard(store: Store, wallets: string[], since = 0): Score {
  const score: Score = { right: 0, cautious: 0, unclear: 0, waiting: 0, avoidedUsd: 0n, missedUsd: 0n, items: [] };
  for (const r of store.all('SELECT * FROM refusals WHERE opened_at >= ? ORDER BY COALESCE(closed_at, opened_at) DESC, id DESC', since)) {
    if (!wallets.includes(r.wallet)) continue;
    const j: Judgement | null = r.result ? unpack(r.result) : null, b = unpack(r.body);
    score[(j?.outcome ?? 'waiting')]++;
    score.avoidedUsd += j?.avoidedUsd ?? 0n; score.missedUsd += j?.missedUsd ?? 0n;
    if (score.items.length < 100) score.items.push({ symbol: b.symbol, cause: r.cause, openedAt: r.opened_at, closedAt: r.closed_at, lossUsd: b.lossUsd, outcome: j?.outcome ?? 'waiting', text: j?.text ?? null });
  }
  return score;
}

export const publicWallet = (store: Store): { address: string; since: number } | null =>
  store.get('SELECT address, public_since AS since FROM wallets WHERE active = 1 AND public_since IS NOT NULL') ?? null;
export function setPublic(store: Store, address: string, on: boolean, now = Date.now()): boolean {
  if (on && !store.get('SELECT 1 FROM wallets WHERE active = 1 AND address = ?', address)) return false;
  if (on) store.run('UPDATE wallets SET public_since = NULL WHERE address <> ?', address);
  store.run('UPDATE wallets SET public_since = ? WHERE address = ?', on ? now : null, address);
  return true;
}

// Fields are listed one by one. Purchases stay private: they can name other wallets.
const publicHolding = (h: any) => ({
  symbol: h.symbol, name: h.name, mint: h.mint, evidence: { level: h.evidence.level, balanceRaw: h.evidence.balanceRaw, decimals: h.evidence.decimals, arrived: h.evidence.arrived, askRaw: h.evidence.askRaw },
  price: h.price && { value: h.price.value }, second: h.market && { value: h.market.value },
  decision: { verdict: h.decision.verdict, headline: h.decision.headline, explanation: h.decision.explanation, change: h.decision.change, costUsd: h.decision.costUsd, lossUsd: h.decision.lossUsd, lossBps: h.decision.lossBps, costs: h.decision.costs && { worstCaseUsd: h.decision.costs.worstCaseUsd } },
});
const DONE = "status IN ('completed', 'failed', 'interrupted') AND started_at >= ?";

export function publicCheck(store: Store, id: string) {
  const w = publicWallet(store), job = w && store.get(`SELECT id, finished_at FROM jobs WHERE id = ? AND ${DONE}`, id, w.since);
  if (!w || !job) return null;
  const rows = store.all('SELECT body FROM decisions WHERE job_id = ? AND wallet = ?', id, w.address).map((r) => unpack(r.body));
  return { id, finishedAt: job.finished_at, holdings: rows.map(publicHolding), note: briefing(rows) };
}
export function publicRecord(store: Store) {
  const w = publicWallet(store);
  if (!w) return null;
  const n = (status: string) => Number(store.get('SELECT COUNT(*) n FROM jobs WHERE status = ? AND started_at >= ?', status, w.since).n);
  // Counts cover this wallet only. Failures are listed, without the error text.
  const checks = store.all(`SELECT id, trigger, status, started_at, missed FROM jobs WHERE ${DONE} ORDER BY started_at DESC LIMIT 100`, w.since).map((j) => {
    const c: Record<string, number> = Object.fromEntries(store.all('SELECT verdict, COUNT(*) n FROM decisions WHERE job_id = ? AND wallet = ? GROUP BY verdict', j.id, w.address).map((r) => [r.verdict, Number(r.n)]));
    return { ...j, eligible: c.eligible ?? 0, declined: (c.not_eligible ?? 0) + (c.insufficient_evidence ?? 0) };
  });
  const last = checks.find((c) => c.status === 'completed');
  return { wallet: w.address, since: w.since, completed: n('completed'), failed: n('failed') + n('interrupted'), checks, latest: last ? publicCheck(store, last.id) : null, score: scoreboard(store, [w.address], w.since) };
}
