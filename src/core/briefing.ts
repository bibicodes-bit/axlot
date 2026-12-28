// The note Axlot leaves after each check: one line, then a reason per token.
// Plain templates over engine output. No model is involved.
import { money, pct } from './decision.ts';
import type { Decision } from './decision.ts';
import type { HoldingEvidence } from './types.ts';

export interface NoteItem { symbol: string; decision: Decision; evidence: Pick<HoldingEvidence, 'level' | 'arrived' | 'askRaw'> }
const whole = (b: bigint) => `${(b + 50n) / 100n}%`;

/** Nothing but a transfer explains it, so there is no cost to weigh. */
const sent = (i: NoteItem) => i.evidence.level === 'incomplete' && i.evidence.arrived === 'all' && i.evidence.askRaw != null;

export function reason(i: NoteItem): string {
  return `${plain(i)}${i.evidence.level === 'stated' && i.decision.lossUsd !== null ? ' That uses the cost you entered.' : ''}`;
}
function plain({ symbol, decision: d, evidence }: NoteItem): string {
  const rule = (id: string) => d.rules.find((r) => r.id === id);
  const bad = (id: string) => ['fail', 'unknown'].includes(rule(id)?.status ?? '');
  const down = d.lossBps !== null && d.lossBps > 0n;
  const looks = down ? `${symbol} looks ${whole(d.lossBps!)} down, but` : `${symbol}:`;
  if (d.verdict === 'eligible') return `${symbol} is worth your review. It's ${whole(d.lossBps!)} down, a potential loss of ${money(d.lossUsd!)}, for at most ${money(d.costs!.worstCaseUsd)} in costs.`;
  if (d.verdict === 'insufficient_evidence') {
    if (evidence.level === 'unsupported') return `I left ${symbol} alone because its token rules could change what a sale or rebuy does.`;
    if (bad('history') && evidence.arrived && evidence.askRaw != null) return `I left ${symbol} alone because ${evidence.arrived === 'part' ? 'some of it' : 'it'} arrived by transfer, so I can't see what you paid.`;
    if (bad('history')) return `I left ${symbol} alone because I can't account for what you paid for it.`;
    if (bad('price')) return `I left ${symbol} alone because I couldn't get a fresh price.`;
    if (bad('agreement')) return rule('agreement')!.status === 'unknown' ? `${looks} only one source has a price, so I left it alone.` : `${looks} my two price sources are ${rule('agreement')!.actual}, so I left it alone.`;
    return `${looks} I couldn't get a complete quote, so I left it alone.`;
  }
  if (d.lossUsd !== null && d.lossUsd <= 0n) return `${symbol} isn't down, so there's nothing to harvest.`;
  if (bad('loss_pct') || bad('loss_usd')) return `${symbol} is down only ${money(d.lossUsd!)} (${pct(d.lossBps!)}), below your minimum.`;
  if (bad('liquidity')) return `${looks} too little of it trades to sell and rebuy safely.`;
  if (d.costs && (bad('cost_share') || bad('net') || bad('impact'))) return `${looks} selling and rebuying could cost ${money(d.costs.worstCaseUsd)}, so holding is better.`;
  if (bad('sol')) return `${looks} the wallet is short of SOL for network fees.`;
  return `${looks} the quote needs more slippage than you allow.`;
}

const ORDER = { insufficient_evidence: 0, not_eligible: 1, eligible: 2 };
/** Refusals with a visible loss come first, because knowing when not to act is the point. */
export function order<T extends { decision: Decision }>(items: T[]): T[] {
  const loss = (x: T) => x.decision.lossBps ?? 0n;
  const key = (x: T) => (loss(x) > 0n ? ORDER[x.decision.verdict] : 3);
  return [...items].sort((a, b) => key(a) - key(b) || (loss(b) > loss(a) ? 1 : loss(b) < loss(a) ? -1 : 0));
}
export function briefing(items: NoteItem[], missed = 0): string {
  if (!items.length) return 'I looked, and there are no tokens to check in this wallet yet.';
  const lead = `Checked ${items.length} ${items.length === 1 ? 'holding' : 'holdings'}. Touched none. Here's why.`;
  const late = missed ? [`I missed ${missed} earlier ${missed === 1 ? 'check' : 'checks'} while asleep. This one catches up.`] : [];
  // Several of these would only repeat one sentence, so they share it.
  const arrived = items.filter(sent), many = arrived.length > 1, rest = many ? items.filter((i) => !sent(i)) : items;
  return [lead, ...late, ...order(rest).map(reason), ...(many ? [`${arrived.length} tokens arrived by transfer, so I can't see what you paid. I left them alone.`] : [])].join('\n');
}
