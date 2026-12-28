// The weekly summary, and the few messages Axlot sends its owner. Off until an
// address is saved. Messages are stored with the check that caused them and sent afterwards.
import { reason } from './core/briefing.ts';
import type { NoteItem } from './core/briefing.ts';
import type { Store } from './db.ts';
import type { Mail } from './providers/resend.ts';

const DAY = 86_400_000, WEEK = 7 * DAY, MAX_TRIES = 3;
export interface Contact { email: string; eligible: boolean; weekly: boolean; since: number }
export interface Week { from: number; to: number; completed: number; failed: number; tokens: number; worth: string[]; right: number; cautious: number; unclear: number; reasons: { headline: string; tokens: number }[] }
interface Found extends NoteItem { wallet: string; mint: string }

export const contact = (store: Store): Contact | null => { const r = store.get('SELECT body FROM contact WHERE id = 1'); return r ? JSON.parse(r.body) : null; };
/** An empty address turns messages off and forgets the address, along with anything still waiting to go to it. */
export function setContact(store: Store, c: Omit<Contact, 'since'> | null, now = Date.now()) {
  const old = contact(store);
  if (!c || old?.email !== c.email) store.run('DELETE FROM outbox WHERE sent_at IS NULL');
  if (!c) { store.run('DELETE FROM contact'); return; }
  store.run('INSERT OR REPLACE INTO contact VALUES (1, ?)', JSON.stringify({ ...c, since: old?.weekly && c.weekly ? old.since : now }));
}
export const isEmail = (s: unknown): s is string => typeof s === 'string' && s.length <= 254 && /^[^\s@,;<>"'()]+@[^\s@,;<>"'()]+\.[^\s@,;<>"'()]{2,}$/.test(s);
/** Anyone can name a token, so links and odd characters never reach an email. */
const plain = (symbol: string, mint: string) => symbol.replace(/[^\p{L}\p{N}$-]/gu, '').slice(0, 16) || `${mint.slice(0, 4)}-${mint.slice(-4)}`;

export function week(store: Store, now = Date.now()): Week {
  const start = now - WEEK, mine = new Set(store.wallets().map((w) => w.address));
  const n = (status: string) => Number(store.get(`SELECT COUNT(*) n FROM jobs WHERE started_at > ? AND status IN (${status})`, start).n);
  const latest = new Map<string, any>(), worth = new Map<string, string>();
  for (const r of store.all('SELECT wallet, mint, verdict, headline, json_extract(body, \'$.symbol\') symbol FROM decisions WHERE decided_at > ? ORDER BY id', start)) {
    if (!mine.has(r.wallet)) continue;
    const k = `${r.wallet}/${r.mint}`;
    latest.set(k, r);
    if (r.verdict === 'eligible') worth.set(k, r.symbol);
  }
  const reasons = new Map<string, number>(), score = { right: 0, cautious: 0, unclear: 0 };
  for (const r of latest.values()) if (r.verdict !== 'eligible') reasons.set(r.headline, (reasons.get(r.headline) ?? 0) + 1);
  for (const r of store.all('SELECT wallet, outcome FROM refusals WHERE closed_at > ?', start)) if (mine.has(r.wallet)) score[r.outcome as keyof typeof score]++;
  return {
    from: Math.max(start, Number(store.get('SELECT MIN(started_at) t FROM jobs').t ?? now)), to: now, completed: n("'completed'"), failed: n("'failed', 'interrupted'"),
    tokens: latest.size, worth: [...worth.values()], ...score, reasons: [...reasons].map(([headline, tokens]) => ({ headline, tokens })).sort((a, b) => b.tokens - a.tokens).slice(0, 3),
  };
}
const count = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
const FOOT = "Open your private Axlot page for the details. Nothing happens unless you approve it in your wallet.\n\nLosses are before any tax rules, and this isn't tax advice. You can turn these messages off in Settings.";
export function weekText(w: Week): string {
  const scored = w.right + w.cautious + w.unclear;
  return [
    `I finished ${count(w.completed, 'check')}${w.failed ? `, and ${w.failed} didn't finish` : ''}. I looked at ${count(w.tokens, 'token')}.`,
    w.worth.length ? `Worth reviewing at some point: ${[...new Set(w.worth.map((s) => plain(s, 'unnamed')))].slice(0, 10).join(', ')}.` : 'Nothing was worth harvesting, so I left it all alone.',
    ...(w.reasons.length ? [`Why I said no, by token:\n${w.reasons.map((r) => `- ${r.headline}: ${r.tokens}`).join('\n')}`] : []),
    scored ? `I went back over ${count(scored, 'refusal')}: right ${w.right}, too cautious ${w.cautious}, can't tell ${w.unclear}.` : 'I had no past refusals to score this week.',
    FOOT,
  ].join('\n\n');
}

const put = (store: Store, key: string, kind: string, refs: string[], subject: string, body: string, now: number) =>
  store.run('INSERT OR IGNORE INTO outbox (key, kind, refs, subject, body, created_at) VALUES (?, ?, ?, ?, ?, ?)', key, kind, JSON.stringify(refs), subject, body, now);
/** Call inside the transaction that saves a scheduled check. One message per check, and each token at most once a day. */
export function queueMessages(store: Store, jobId: string, fresh: Found[], now: number) {
  const c = contact(store);
  if (!c) return;
  if (c.eligible && fresh.length) {
    const told = new Set(store.all("SELECT refs FROM outbox WHERE kind = 'eligible' AND created_at > ?", now - DAY).flatMap((r) => JSON.parse(r.refs)));
    const news = fresh.filter((f) => !told.has(`${f.wallet}/${f.mint}`)).map((f) => ({ ...f, symbol: plain(f.symbol, f.mint) }));
    if (news.length) put(store, `eligible-${jobId}`, 'eligible', news.map((f) => `${f.wallet}/${f.mint}`),
      news.length === 1 ? `${news[0]!.symbol} is worth your review` : `${news.length} tokens are worth your review`, `${news.map(reason).join('\n\n')}\n\nPrices move, so I'll check everything again before preparing anything.\n\n${FOOT}`, now);
  }
  const last = Number(store.get("SELECT MAX(created_at) t FROM outbox WHERE kind = 'weekly'").t ?? 0);
  if (c.weekly && now - Math.max(last, c.since) >= WEEK) put(store, `weekly-${jobId}`, 'weekly', [], 'Your week with Axlot', weekText(week(store, now)), now);
}
/** Sends what is waiting. An alert older than six hours is dropped, because its prices are out of date. */
export async function sendWaiting(store: Store, mailer: { send(m: Mail): Promise<void> }, now = Date.now()): Promise<{ sent: number; failed: number }> {
  const r = { sent: 0, failed: 0 }, c = contact(store);
  if (!c) return r;
  store.run("DELETE FROM outbox WHERE created_at < ? AND (sent_at IS NOT NULL OR kind <> 'weekly')", now - 30 * DAY);
  for (const m of store.all("SELECT * FROM outbox WHERE sent_at IS NULL AND tries < ? AND created_at > ? ORDER BY created_at", MAX_TRIES, now - 6 * 3_600_000)) {
    // Claimed first, so two processes can't both send it.
    if (!store.run('UPDATE outbox SET tries = tries + 1 WHERE key = ? AND tries = ? AND sent_at IS NULL', m.key, m.tries)) continue;
    try {
      await mailer.send({ key: m.key.replace(/[^\w-]/g, '-'), to: c.email, subject: m.subject, text: m.body });
      store.run('UPDATE outbox SET sent_at = ?, error = NULL WHERE key = ?', Date.now(), m.key); r.sent++;
      store.log('message', 'Message sent', m.subject, m.key);
    } catch (e) {
      const error = (e as Error).message;
      store.run('UPDATE outbox SET error = ? WHERE key = ?', error, m.key); r.failed++;
      if (m.tries + 1 >= MAX_TRIES) store.log('message', "A message couldn't be sent", `${m.subject}. ${error}`, m.key);
    }
  }
  return r;
}
