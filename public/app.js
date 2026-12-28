import * as wallet from './wallet.js';

const $ = (s) => document.querySelector(s);
const main = $('#main');
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
let status = null, mode = sessionStorage.getItem('axlot-mode') ?? 'live', view = 0, filter = '', looked = null, looking = null;
// Real data comes first. The demo lasts only for the visit in which it was chosen.
const setMode = (m) => { mode = m; sessionStorage.setItem('axlot-mode', m); };
localStorage.removeItem('axlot-mode');

async function api(path, body) {
  const r = await fetch(`/api/${path}`, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({ error: 'Axlot sent an unreadable reply.' }));
  if (!r.ok) throw new Error(j.error ?? 'Something went wrong.');
  return j;
}
const ds = (p, b) => api(`${mode}/${p}`, b);
let toastTimer, player = null;
const toast = (m) => { $('#toast').textContent = m; clearTimeout(toastTimer); toastTimer = setTimeout(() => ($('#toast').textContent = ''), 6000); };

// Amounts arrive as exact integers in text. Format them without floats.
function fixed(v, scale, dp) {
  let n = BigInt(v); const neg = n < 0n; if (neg) n = -n;
  if (scale > dp) { const c = 10n ** BigInt(scale - dp); n = (n + c / 2n) / c; } else dp = scale;
  const s = n.toString().padStart(dp + 1, '0');
  const w = (dp ? s.slice(0, -dp) : s).replace(/\B(?=(\d{3})+$)/g, ',');
  return (neg && n ? '-' : '') + w + (dp ? `.${s.slice(-dp)}` : '');
}
const usd = (v, dp = 2) => { if (v == null) return 'Not known'; const s = fixed(v, 18, dp); return s[0] === '-' ? `-$${s.slice(1)}` : `$${s}`; };
const price = (v) => { if (v == null) return 'Not known'; const n = BigInt(v), one = 10n ** 18n; return usd(v, n >= one ? 2 : n >= one / 100n ? 4 : 10).replace(/(\.\d{2,}?)0+$/, '$1'); };
const qty = (raw, dec) => fixed(raw, dec, Math.min(dec, 4)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
const pct = (b) => `${fixed(b, 2, 1)}%`;
const usdc = (raw) => `$${fixed(raw, 6, 2)}`;
const when = (t) => (t == null ? 'Never' : new Date(Number(t)).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }));
const ago = (t) => { if (t == null) return 'Never'; const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'Just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : when(t); };
const short = (a) => (a.length > 14 ? `${a.slice(0, 4)}…${a.slice(-4)}` : a);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const verdict = (d) => `<span class="v ${d.verdict}">${esc(d.headline)}</span>`;
const LEVEL = { verified: 'Verified', estimated: 'Estimated', stated: 'Your number', incomplete: 'Incomplete', unsupported: 'Not supported' };
const lossText = (v) => (v == null ? 'Not known' : BigInt(v) < 0n ? `${usd(-BigInt(v))} gain` : usd(v));
const kv = (rows) => `<dl class="kv">${rows.map(([k, v, c]) => `<dt class="${c ?? ''}">${k}</dt><dd class="${c ?? ''}">${v}</dd>`).join('')}</dl>`;

// Axlot itself. Its eyes show what it is doing.
const face = (mood) => { const e = { open: '<circle cx="46" cy="43" r="4.2" fill="#0d2b30"/><circle cx="74" cy="43" r="4.2" fill="#0d2b30"/>', alert: '<circle cx="46" cy="42" r="5.6" fill="#0d2b30"/><circle cx="74" cy="42" r="5.6" fill="#0d2b30"/><circle cx="48" cy="40" r="1.7" fill="#fff"/><circle cx="76" cy="40" r="1.7" fill="#fff"/>', calm: '<path d="M41 43q5 5 10 0M69 43q5 5 10 0"/>' }[mood];
  return `<svg viewBox="0 0 120 96" fill="none" stroke="#0d2b30" stroke-width="3" stroke-linecap="round" aria-hidden="true"><g stroke="#d9486f" stroke-width="6"><path class="gl" d="M28 32Q16 26 12 14M23 44Q10 44 3 36M26 56Q14 62 6 60"/><path class="gr" d="M92 32q12-6 16-18M97 44q13 0 20-8M94 56q12 6 20 4"/></g><path d="M44 66q-10 8-12 20M76 66q10 8 12 20" stroke="#f79ab3" stroke-width="9"/><path d="M42 62h36l-6 24q-12 8-24 0z" fill="#f79ab3" stroke="none"/><rect x="22" y="16" width="76" height="54" rx="27" fill="#f79ab3" stroke="none"/><ellipse cx="37" cy="53" rx="5" ry="3" fill="#ee6f92" stroke="none"/><ellipse cx="83" cy="53" rx="5" ry="3" fill="#ee6f92" stroke="none"/><g class="eyes"${mood === 'calm' ? '' : ' stroke="none"'}>${e}</g><path d="M52 54q8 6 16 0"/></svg>`; };
const link = (h) => `#/token/${encodeURIComponent(h.wallet)}/${encodeURIComponent(h.mint)}`;
const down = (h) => (h.decision.lossBps == null || h.decision.lossUsd == null ? null : Number(h.decision.lossBps) / 100);

/** Draws each token as deep as it has fallen. Tokens with no known cost have no depth, so they are listed instead. */
function tank(hs, { links = true, min = null, example = false } = {}) {
  const room = innerWidth < 760 ? 5 : 9, known = hs.filter((h) => down(h) !== null), shown = known.slice(0, room), lost = hs.filter((h) => h.decision.lossUsd == null);
  if (!shown.length) return '';
  const max = Math.max(40, Math.ceil(Math.max(...shown.map(down)) / 20) * 20), tag = links ? 'a' : 'div', ticks = [];
  for (let t = 20; t <= max; t += 20) if (min === null || Math.abs(t - min) / max > 0.08) ticks.push(t);
  const names = (l) => l.map((h) => (links ? `<a href="${esc(link(h))}">${esc(h.symbol)}</a>` : esc(h.symbol))).join(', ');
  return `<div class="tank" role="group" aria-label="${example ? 'Example. ' : ''}How far each token is below what you paid"><div class="surface"><b>${innerWidth < 760 ? 'You paid' : 'What you paid'}</b></div>
    ${ticks.map((t) => `<div class="tick" data-d="${t / max}"><span>${t}%</span></div>`).join('')}${min === null ? '' : `<div class="tick min" data-d="${min / max}"><span>${min}% ${innerWidth < 760 ? 'min' : 'minimum'}</span></div>`}
    ${shown.map((h, i) => { const n = down(h), up = n <= 0, x = (i + 0.5) / shown.length; return `${up ? '' : `<div class="tether" data-x="${x}" data-d="${n / max}"></div>`}<${tag} class="fish ${h.decision.verdict} ${up ? 'up' : ''}" ${links ? `href="${esc(link(h))}"` : ''} data-x="${x}" data-d="${up ? 0 : n / max}" title="${esc(h.decision.headline)}"><i></i><b>${esc(h.symbol)}</b><span>${up ? (Math.round(-n) ? `${Math.round(-n)}% up` : 'Level') : `${n < 1 ? 'Under 1' : Math.round(n)}% down`}</span></${tag}>`; }).join('')}</div>
    <div class="legend"><span class="v eligible">Worth reviewing</span><span class="v not_eligible">Better left alone</span><span class="v insufficient_evidence">Not enough evidence</span>${lost.length ? `<span>Cost not known, so not drawn: ${names(lost.slice(0, 8))}${lost.length > 8 ? ` and ${lost.length - 8} more` : ''}</span>` : ''}${known.length > room ? `<span>${known.length - room} more in the list</span>` : ''}${example ? '<span>Example only. These tokens are made up.</span>' : ''}</div>`;
}
// The page's security policy blocks inline styles, so positions are set here.
const place = () => document.querySelectorAll('[data-d]').forEach((e) => { e.style.setProperty('--d', e.dataset.d); if (e.dataset.x) e.style.setProperty('--x', e.dataset.x); });

function meter(d) {
  if (d.lossUsd == null) return '<p class="meter">Loss not known</p>';
  if (BigInt(d.lossUsd) <= 0n) return '<p class="meter">No loss</p>';
  if (!d.costs) return `<p class="meter"><b>${usd(d.lossUsd)}</b> potential loss</p>`;
  const share = Math.min(100, Number((BigInt(d.costs.worstCaseUsd) * 1000n) / BigInt(d.lossUsd)) / 10);
  return `<svg class="bar" aria-hidden="true"><rect width="100%" height="10" fill="#9cc4c4"/><rect width="${share}%" height="10" fill="#b8325a"/></svg><p class="meter"><b>${usd(d.lossUsd)}</b> potential loss, up to <b>${usd(d.costs.worstCaseUsd)}</b> in costs</p>`;
}
// Tokens that only ever arrived by transfer. There is no cost to weigh, so they get their own list.
const arrived = (h) => h.evidence.level === 'incomplete' && h.evidence.arrived === 'all' && h.evidence.askRaw != null;
const askButton = (h, text) => `<button class="btn" data-paid="${esc(h.wallet)}|${esc(h.mint)}">${text}</button>`;
function decided(hs, { ask = true, title = '', ...o } = {}) {
  const sent = hs.filter(arrived), rest = hs.filter((h) => !arrived(h));
  remember(hs);
  return `${rest.length ? `${title}${list(rest, { ...o, ask })}` : ''}${sent.length ? `<div class="sent"><h2>${rest.length ? 'Arrived by transfer' : 'Everything here arrived by transfer'}</h2><p class="sub">I can't see a purchase for ${sent.length === 1 ? 'this one' : `these ${sent.length}`}. It could be an airdrop, a gift, an exchange withdrawal or a filled order.${ask ? ' If you know what you paid, tell me and I\'ll check for a loss.' : ''}</p>
    <ul class="list short">${sent.map((h) => `<li><div>${o.links === false ? `<span class="tok">${esc(h.symbol)}</span>` : `<a class="tok" href="${esc(link(h))}">${esc(h.symbol)}</a>`}<span class="dim num">${qty(h.evidence.balanceRaw, h.evidence.decimals)} held${h.decision.valueUsd == null ? '' : `, worth ${usd(h.decision.valueUsd)}`}</span></div>${ask ? askButton(h, 'Enter what you paid') : ''}</li>`).join('')}</ul></div>` : ''}`;
}
// Holdings on screen, so the form can find the one it was opened for.
let shown = new Map();
const remember = (hs) => hs.forEach((h) => shown.set(`${h.wallet}|${h.mint}`, h));
function askPaid(h) {
  const e = h.evidence, mine = e.level === 'stated', saves = mode === 'live' && status.surface !== 'public' && !/^#\/look/.test(location.hash), dlg = document.createElement('dialog');
  dlg.setAttribute('aria-labelledby', 'pd');
  dlg.innerHTML = `<h2 id="pd" tabindex="-1" autofocus>What did you pay for ${esc(h.symbol)}?</h2><p class="k">The total for ${qty(e.askRaw, e.decimals)} ${esc(h.symbol)}${BigInt(e.askRaw) === BigInt(e.balanceRaw) ? '' : ', the part I can\'t explain'}. Enter 0 if you paid nothing.</p>
    <form id="paid" class="row"><input name="paid" inputmode="decimal" aria-label="Total you paid, in US dollars" placeholder="Total in US dollars" autocomplete="off" required><button class="btn primary">Check for a loss</button></form>
    <div id="answer" role="status"></div><p class="k">I can't verify this number, so it's always marked as yours. ${saves ? 'It is saved on your private page.' : 'It isn\'t saved.'}</p>
    <div class="row">${mine && saves ? '<button class="btn" id="forget">Remove my number</button>' : ''}<button class="btn" id="close">Close</button></div>`;
  document.body.append(dlg);
  let changed = false;
  dlg.addEventListener('close', () => { dlg.remove(); if (changed) render(); });
  dlg.querySelector('#close').onclick = () => dlg.close();
  const looking = looked?.holdings.includes(h), send = (b) => (looking ? api(`look/${looked.id}/cost`, { mint: h.mint, ...b }) : ds('cost', { wallet: h.wallet, mint: h.mint, ...b }));
  // The whole wallet is checked again, so every page shows the new answer.
  const again = () => { changed = true; return api('live/scan', {}).catch(() => {}); };
  dlg.querySelector('#paid').addEventListener('submit', (ev) => {
    ev.preventDefault(); ev.stopPropagation();
    busy(ev.target.querySelector('.primary'), 'Checking…', async () => {
      const out = dlg.querySelector('#answer');
      try {
        const { record: r, saved } = await send({ raw: e.askRaw, paid: ev.target.paid.value }), d = r.decision;
        out.innerHTML = `<p class="answer">${verdict(d)}</p><p>${esc(d.explanation)}</p>${kv([['You paid, by your number', usd(d.costUsd)], ['Worth now', usd(d.valueUsd)], ['Potential loss, before tax rules', lossText(d.lossUsd)], ['Most it could cost', d.costs ? usd(d.costs.worstCaseUsd) : 'Not quoted']])}`;
        if (saved) await again();
        else if (looking) { looked.holdings[looked.holdings.indexOf(h)] = r; h = r; changed = true; }
      } catch (err) { out.innerHTML = `<p class="warn">${esc(err.message)}</p>`; }
    });
  });
  const f = dlg.querySelector('#forget');
  if (f) f.onclick = () => busy(f, 'Removing…', async () => { await send({ forget: true }); await again(); dlg.close(); });
  dlg.showModal();
}
// The figures behind each no. Folded away in lists, open on a token's own page.
const changes = (d) => `<ul>${d.change.map((c) => `<li>${esc(c)}</li>`).join('')}</ul>${d.rules?.some((r) => r.status === 'skipped') ? '<p class="k">Then the checks I skipped would have to pass too.</p>' : ''}`;
const changeFold = (d) => (d.change?.length ? `<details class="change"><summary>What would change my mind?</summary>${changes(d)}</details>` : '');
function weekPanel(w) {
  const days = (w.to - w.from) / 86400000, on = (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' }), names = [...new Set(w.worth)];
  return `<section><h2>My week</h2><p class="sub">${w.completed ? `${days < 6.9 ? `Since ${on(w.from)}` : `${on(w.from)} to ${on(w.to)}`}. ${names.length ? `Worth reviewing at some point: ${esc(names.slice(0, 6).join(', '))}${names.length > 6 ? ` and ${names.length - 6} more` : ''}.` : 'Nothing was worth harvesting, so I left it all alone.'}` : 'Nothing to sum up until my first check finishes.'}</p>${w.completed ? `<dl class="facts score"><div><dt>Checks finished</dt><dd>${w.completed}${w.failed ? `<small>${w.failed} didn't finish</small>` : ''}</dd></div><div><dt>Tokens looked at</dt><dd>${w.tokens}</dd></div><div><dt>Worth reviewing</dt><dd>${w.worth.length}</dd></div><div><dt>Refusals scored</dt><dd>${w.right + w.cautious + w.unclear}<small>${w.right} right, ${w.cautious} too cautious${w.unclear ? `, ${w.unclear} can't tell` : ''}</small></dd></div></dl>${w.reasons.length ? `<p class="dim">Why I said no most often: ${w.reasons.map((r) => `${esc(r.headline.toLowerCase())} (${plural(r.tokens, 'token')})`).join(', ')}.</p>` : ''}` : ''}</section>`;
}
function messagesPanel(m) {
  const c = m.contact, last = m.last, box = (id, label, help, on) => `<div class="f"><label for="${id}">${label}</label><input type="checkbox" id="${id}" ${on ? 'checked' : ''}><small>${help}</small></div>`;
  return `<section><h2>Messages</h2><p class="sub">I can email you, so you don't have to keep looking. Off until you save an address.</p>
    ${m.ready ? '' : '<p class="warn">To send email, add the Resend connector to your Sprite. You can save your choices now, and nothing is sent until it\'s there.</p>'}
    <form id="messages"><div class="f mail"><label for="email">Your email</label><span class="unit wide1"><input id="email" type="email" autocomplete="email" value="${esc(c?.email ?? '')}"></span><small>Kept on this Sprite. Leave it empty to turn messages off and delete it</small></div>
    ${box('mEligible', 'When a token becomes worth reviewing', 'At most once a day for each token', c ? c.eligible : true)}${box('mWeekly', 'Weekly summary', 'What I checked, what I refused, and whether I was right', c ? c.weekly : true)}
    <p class="k">Messages go through Resend. They name tokens and amounts, but never your wallet address.${last ? ` Last one: ${esc(last.subject)}, ${last.sent_at ? `sent ${when(last.sent_at)}` : last.error ? `not sent (${esc(last.error)})` : 'waiting'}.` : ''}</p>
    <div class="row"><button class="btn primary">Save</button>${c && m.ready ? '<button type="button" class="btn" id="testmail">Send a test</button>' : ''}</div></form></section>`;
}
/** One row per decision. Uses Axlot's own short sentence when exactly one names the token. */
function list(hs, { links = true, note = [], full = false, ask = false } = {}) {
  const line = (h) => { if (h.evidence.level === 'stated') return h.decision.explanation; const m = note.filter((l) => l.split(/[\s,.]|'s|'t/).includes(h.symbol)); return m.length === 1 && hs.filter((x) => x.symbol === h.symbol).length === 1 ? m[0] : h.decision.explanation; };
  return `<ul class="list ${links ? 'links' : ''} ${full ? 'full' : ''}">${hs.map((h) => { const d = h.decision; return `<li${h.evidence.level === 'stated' ? ' class="mine"' : ''}><div>${links ? `<a class="tok" href="${esc(link(h))}">${esc(h.symbol)}</a>` : `<span class="tok">${esc(h.symbol)}</span>`}<span class="dim num">${qty(h.evidence.balanceRaw, h.evidence.decimals)} held</span></div>
    <p class="why">${esc(full ? d.explanation : line(h))}</p><div class="m">${meter(d)}${ask && h.evidence.askRaw != null ? askButton(h, h.evidence.level === 'stated' ? 'Change what you paid' : 'Enter what you paid') : ''}</div><div class="ver">${verdict(d)}</div>${links && !full ? '' : changeFold(d)}
    ${full ? `<p class="nums"><span>Paid <b>${usd(d.costUsd)}</b></span><span>Price now <b>${price(h.price?.value)}</b></span><span>Purchase history <b>${LEVEL[h.evidence.level].toLowerCase()}</b></span></p>` : ''}</li>`; }).join('')}</ul>`;
}
const say = (mood, title, rest = '') => `<div class="say">${face(mood)}<div><h1>${title}</h1>${rest}</div></div>`;
/** Note lines about something other than a listed token, such as "and 3 more". */
const spare = (why, hs) => why.filter((l) => !hs.some((h) => l.split(/[\s,.]|'s|'t/).includes(h.symbol)));
const OUT = { right: ['eligible', 'Right to hold back'], cautious: ['bad', 'Too cautious'], unclear: ['not_eligible', "Can't tell"], waiting: ['insufficient_evidence', 'Too early to say'] };
const CAUSE = { prices: 'its prices disagreed', costs: 'it would cost too much' };
const refusal = (i) => `<li><time>${when(i.openedAt)}</time><div><span class="v ${OUT[i.outcome][0]}">${esc(i.symbol)}: ${OUT[i.outcome][1]}</span><p>${usd(i.lossUsd)} loss seen. I said no because ${CAUSE[i.cause]}. ${esc(i.text ?? "I'll check back within three days.")}</p></div></li>`;
function scorePanel(s, max) {
  if (!s.items.length) return `<section><h2>Was I right to say no?</h2><p class="k">No refusals to score yet. When I turn down a token because its prices disagree or it would cost too much, I go back later and check whether that was right.</p></section>`;
  const shown = max ? [...s.items].sort((a, b) => (a.outcome === 'waiting') - (b.outcome === 'waiting')).slice(0, max) : s.items;
  return `<section><h2>Was I right to say no?</h2><p class="sub">I go back to my refusals later and mark my own work.</p><dl class="facts score"><div><dt>Right to hold back</dt><dd>${s.right}${BigInt(s.avoidedUsd) > 0n ? `<small>Avoided up to ${usd(s.avoidedUsd)} in costs</small>` : ''}</dd></div><div><dt>Too cautious</dt><dd>${s.cautious}${BigInt(s.missedUsd) > 0n ? `<small>Passed up ${usd(s.missedUsd)} in potential losses</small>` : ''}</dd></div><div><dt>Can't tell</dt><dd>${s.unclear}</dd></div><div><dt>Too early to say</dt><dd>${s.waiting}</dd></div></dl>
    <ul class="feed">${shown.map(refusal).join('')}</ul>${max && s.items.length > max ? '<div class="row"><a class="btn" href="#/activity">See every refusal</a></div>' : ''}<p class="dim">Only refusals over prices or costs are scored. A refusal counts once, however many checks repeat it.</p></section>`;
}
const solscan = (a) => `<a class="mono" href="https://solscan.io/account/${encodeURIComponent(a)}" target="_blank" rel="noreferrer">${esc(a)}</a>`;
// The published record of a real wallet. It has its own pages and no controls.
const recordPages = {
  async overview() {
    const r = await api('record'), l = r.latest, [lead, ...why] = (l?.note ?? 'No check has finished since this record was turned on.').split('\n');
    const hs = sorted(l?.holdings ?? []);
    return `${say(hs.some((h) => h.decision.verdict === 'eligible') ? 'alert' : 'calm', esc(lead), `<p>${l ? `Checked ${ago(l.finishedAt).replace(/^J/, 'j')} · ` : ''}${plural(r.completed, 'check')} since ${when(r.since)}${r.failed ? ` · ${r.failed} did not finish` : ''}</p><p>A real wallet, checked with live public data: ${solscan(r.wallet)}</p>`)}
      ${tank(hs, { links: false })}${hs.length ? `<section>${decided(hs, { links: false, note: why, ask: false, title: '<h2>Latest decisions</h2>' })}</section>` : why.length ? `<p class="sub">${esc(why.join(' '))}</p>` : ''}${scorePanel(r.score, 3)}${flyPanel()}`;
  },
  async activity() {
    const r = await api('record'), col = { completed: 'eligible', failed: 'bad', interrupted: 'insufficient_evidence' };
    return `<h1 class="page">Public record</h1><p class="sub">Every check of this wallet since ${when(r.since)}, including the ones that failed. Open one to see each decision and the numbers behind it.</p><p>${solscan(r.wallet)}</p>
      ${scorePanel(r.score)}<section><h2>Checks</h2>${r.checks.length ? r.checks.map((c) => `<details class="check" ${c.status === 'completed' ? `data-check="${esc(c.id)}"` : ''}><summary><span>${when(c.started_at)}</span><span class="v ${col[c.status]}">${{ completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted' }[c.status]}</span><span class="k">${c.status === 'completed' ? `${c.declined} declined, ${c.eligible} worth reviewing` : 'No decisions were made'}${c.trigger === 'automation' ? '' : ', started by hand'}${c.missed ? `, caught up ${c.missed}` : ''}</span></summary><div class="body">${c.status === 'completed' ? '' : '<p class="k">Axlot tries again at the next check.</p>'}</div></details>`).join('') : '<p class="k">No checks yet.</p>'}${r.completed + r.failed > r.checks.length ? `<p class="dim">Showing the latest ${r.checks.length}.</p>` : ''}</section>`;
  },
};
// One result from "Try a wallet". It's kept in this tab only, so the other pages can show it.
function lookResult(l) {
  const [lead, ...why] = l.note.split('\n'), hs = sorted(l.holdings);
  return `${say(hs.some((h) => h.decision.verdict === 'eligible') ? 'alert' : 'calm', esc(lead), `<p>${solscan(l.address)}, checked ${ago(l.at).replace(/^J/, 'j')}</p>`)}${l.unread ? `<p class="warn">${plural(l.unread, 'transaction')} could not be read in the time allowed, so tokens with older history are declined.</p>` : ''}${hs.length ? `${tank(hs, { links: false })}<section>${decided(hs, { links: false, note: why, title: '<h2>What I decided, and why</h2>' })}</section>` : `<p class="k">${esc(why.join(' '))}</p>`}`;
}
const waiting = () => `<div class="waiting panel">${face('open')}<div role="status"><h2>Reading the wallet</h2><p class="k">Transactions first, then prices and quotes. This can take up to two minutes. You can look around while I work.</p></div><span class="k num" id="clock">${Math.round((Date.now() - looking.at) / 1000)} s</span></div>`;
// Carries on if you open another page, so a slow check is never lost.
async function runLook(address, btn) {
  looking = { address, at: Date.now() };
  await busy(btn, 'Reading the wallet…', async () => {
    let error = null;
    $('#result').innerHTML = waiting();
    try {
      const { id } = await api('look', { address });
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        if ($('#clock')) $('#clock').textContent = `${Math.round((Date.now() - looking.at) / 1000)} s`;
        const l = await api(`look/${id}`);
        if (!l.done) continue;
        if (l.error) throw new Error(`The check failed: ${l.error}.`);
        looked = { ...l, id, address, at: Date.now() };
        break;
      }
    } catch (e) { error = e.message; }
    looking = null;
    const out = $('#result');
    if (!out) { toast(error ?? 'Your wallet check is ready. Open Overview to see it.'); if (!error && mode === 'live' && /opportunities|profile/.test(location.hash) && status.surface === 'public') await render(); return; }
    out.innerHTML = error ? `<p class="warn">${esc(error)}</p>` : lookResult(looked);
    place();
  });
}
const lookForm = () => '<form id="look" class="row"><input name="address" aria-label="Solana wallet address" placeholder="Solana wallet address" autocomplete="off" spellcheck="false" required><button class="btn primary">Check this wallet</button></form>';
const limitsNote = (items) => `<section class="now"><h2>Live is limited for now</h2><ul>${items.map((x) => `<li>${x}</li>`).join('')}</ul><p><b>Want to see everything Axlot can do?</b> Try the demo. Its tokens are made up, but the decisions come from the same engine.</p><button class="btn" data-mode="demo">Try the full demo</button></section>`;
const PUBLIC_LIMITS = ['It checks one wallet at a time, for up to two minutes, and only if the wallet holds 200 tokens or fewer.', "It looks at up to 8 tokens and the most recent transactions. If your purchase is older, I'll say there isn't enough evidence.", "It's a one-off look. Reviewing a sell and rebuy, hearing the note, and scoring past refusals aren't available here."];
const PRIVATE_LIMITS = ['You can watch up to three wallets.', 'Long histories are read slowly, over several checks. Until a token\'s history is complete, I leave it alone.', 'In dry-run mode, which is on until you turn it off, a sell and rebuy can be reviewed but not signed. No real harvest has been signed yet.'];
const checkFirst = (title, text) => `<div class="empty"><h2>${title}</h2><p>${text}</p><div class="row"><a class="btn primary" href="#/">Check a wallet</a><button class="btn" data-mode="demo">See the simulated demo</button></div></div>`;
// Live on the public page. Visitors check a wallet of their choice; the owner's wallets are never shown here.
const realPages = {
  welcome: () => pages.welcome(), look: () => pages.look(), settings: () => pages.settings(),
  async overview() {
    if (looking) return `<h1 class="page">Overview</h1><section id="result">${waiting()}</section>${flyPanel()}`;
    return `${looked ? '' : say('open', "Give me a wallet. I'll tell you which losses are worth harvesting, and which aren't.", "<p>Real prices, real history, read-only. It takes up to two minutes and saves nothing. I only need a public address, so never enter a seed phrase or private key.</p>")}${looked ? `<section id="result">${lookResult(looked)}</section><section><h2>Check another wallet</h2>${lookForm()}</section>` : `${lookForm()}<section id="result"></section>`}${limitsNote(PUBLIC_LIMITS)}${looked ? '' : example()}${flyPanel()}`;
  },
  async opportunities() {
    return `<h1 class="page">Opportunities</h1>${looked ? `<p class="sub">Every holding from the wallet you checked, including the ones I declined.</p>${looked.holdings.length ? decided(sorted(looked.holdings), { links: false, full: true }) : '<div class="empty"><h2>No tokens to check</h2><p>Axlot looks at tokens other than SOL, USDC, USDT and NFTs.</p></div>'}` : checkFirst('No wallet checked yet', "Check a wallet, and every token's answer appears here with its reason.")}`;
  },
  async activity() {
    return `<h1 class="page">Activity</h1><p class="sub">What this Axlot has been doing. Its owner's wallets and decisions stay private unless they publish them.</p>${flyPanel()}`;
  },
  async profile() {
    if (!looked) return `<h1 class="page">Wallet profile</h1>${checkFirst('No wallet checked yet', "Check a wallet, and its profile appears here.")}`;
    const hs = sorted(looked.holdings);
    return `${who('Wallet you checked', looked.address)}${tally(ago(looked.at), hs)}<section><h2>What I decided</h2>${hs.length ? decided(hs, { links: false }) : '<p class="dim">I found no tokens to check in this wallet.</p>'}</section><p class="k">Kept in this tab only. Reloading the page clears it.</p>`;
  },
};
const who = (name, address) => `<div class="who"><span class="pfp" aria-hidden="true">${esc([...name][0].toUpperCase())}</span><div><h1 class="page">${esc(name)}</h1><p class="addr"><span class="mono">${esc(address)}</span><button class="btn" data-copy="${esc(address)}">Copy address</button></p></div></div>`;
const tally = (checked, hs) => { const n = (v) => (checked === 'Not yet' ? '–' : hs.filter((h) => h.decision.verdict === v).length); return `<dl class="sum"><div><dt>Last checked</dt><dd>${checked}</dd></div><div><dt>Worth reviewing</dt><dd>${n('eligible')}</dd></div><div><dt>Better left alone</dt><dd>${n('not_eligible')}</dd></div><div><dt>Not enough evidence</dt><dd>${n('insufficient_evidence')}</dd></div></dl>`; };
function confirmPublish(address) {
  const dlg = document.createElement('dialog');
  dlg.setAttribute('aria-labelledby', 'pb');
  dlg.innerHTML = `<h2 id="pb" tabindex="-1" autofocus>Publish this wallet's record?</h2><p class="mono">${esc(address)}</p><p class="warn">Anyone with the public link will see this address, the tokens it holds, how many, their total cost (including any you entered), and every decision from now on. You can turn this off at any time, but people may already have copied what they saw.</p><p class="k">Only publish a wallet that is yours. Purchases, your other wallets and your settings stay private. Earlier checks are not published.</p><div class="row"><button class="btn primary" id="yes">Publish from now on</button><button class="btn" id="close">Keep it private</button></div>`;
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelector('#close').onclick = () => dlg.close();
  dlg.querySelector('#yes').onclick = (e) => busy(e.target, 'Publishing…', async () => { await api('live/wallets', { address, publish: true }); dlg.close(); dlg.remove(); await render(); toast('The public record starts with the next check.'); });
  dlg.showModal();
}
// Live leads with what needs you. The demo leads with the most tempting refusal.
const rank = () => (mode === 'demo' ? { insufficient_evidence: 0, not_eligible: 1, eligible: 2 } : { eligible: 0, not_eligible: 1, insufficient_evidence: 2 });
const sorted = (hs) => { const r = rank(), l = (h) => Number(h.decision.lossBps ?? 0), k = (h) => (l(h) <= 0 ? 3 : r[h.decision.verdict]); return [...hs].sort((a, b) => k(a) - k(b) || l(b) - l(a)); };

function flyPanel() {
  const s = status, a = s.automation, c = s.connector, n = s.solana;
  return `<section><details class="home" open><summary><h2>Where Axlot lives</h2>${s.onSprite ? '<span class="v eligible">Running on a Fly.io Sprite</span>' : '<span class="v insufficient_evidence">Running locally, not on a Sprite</span>'}</summary>
  <dl class="facts five"><div><dt>Last scheduled wake-up</dt><dd>${ago(a.lastSuccess)}<small>${a.runs ? plural(a.runs, 'scheduled check') + ' completed' : 'No Sprite Automation has run yet'}</small></dd></div>
  <div><dt>Next expected check</dt><dd>${a.expectedNext ? when(a.expectedNext) : 'Not scheduled'}<small>${a.expectedNext ? 'Set by a Sprite Automation' : 'Starts after the first automated run'}</small></dd></div>
  <div><dt>Jupiter connection</dt><dd>${c ? esc(c.via) : 'Not used yet'}<small>${c ? (c.status ? `HTTP ${c.status} in ${c.ms} ms, ${ago(c.ts)}` : esc(c.error)) : 'No requests recorded'}</small></dd></div>
  <div><dt>Solana data</dt><dd>${n ? esc(n.via.split(',')[0]) : 'Not used yet'}<small>${n ? (n.error ? esc(n.error) : `${n.via.includes(',') ? 'Sprites connector, since' : 'Slower, since'} ${when(n.ts)}`) : 'No requests recorded'}</small></dd></div>
  <div><dt>Memory kept since</dt><dd>${when(s.firstRecordAt)}<small>${s.boots ? `Survived ${plural(Math.max(0, s.boots - 1), 'cold restart')}` : 'Stored on disk'}</small></dd></div></dl>
  <div class="row"><button class="btn" id="check">Make a real Jupiter request</button><span class="k" id="checked" role="status"></span></div></details></section>`;
}

const welcome = async () => `<div class="dive">
  <section class="hero"><div class="pitch"><h1>Know when <em>not</em> to harvest a loss.</h1><p>Axlot watches a Solana wallet and weighs every loss against what it would cost to act. If the evidence isn't there, it leaves your tokens alone.</p>
      <div class="row"><button class="btn primary big" data-mode="live" data-try>Try Axlot</button><button class="btn big" data-mode="demo" data-try>See the demo</button></div><p class="k">Real, read-only data. The demo is optional and simulated.</p></div>
    <div class="sea" aria-hidden="true"><div class="water far"></div><svg class="wave far" viewBox="0 0 2400 40" preserveAspectRatio="none"><path d="M0 22q150-24 300 0t300 0 300 0 300 0 300 0 300 0 300 0 300 0V40H0z" fill="#3b949a"/></svg><div class="swim">${face('open')}</div><div class="front"><svg class="wave" viewBox="0 0 2400 40" preserveAspectRatio="none"><path d="M0 20q150 24 300 0t300 0 300 0 300 0 300 0 300 0 300 0 300 0V40H0z" fill="#1c727a"/></svg><div class="water"></div></div></div></section>
  <i class="mark" id="how"></i><div class="depths"><div class="rays" aria-hidden="true"></div>
  <section class="story"><div class="scene" data-step="1" aria-hidden="true">
      <b class="top-line">What you paid</b><span class="tenline">10% minimum</span><span class="deepth d20">20%</span><span class="deepth d30">30%</span><span class="deepth d40">40%</span>
      <svg class="trace t1" viewBox="0 0 100 100" preserveAspectRatio="none"><path class="area" d="M20 18L24 23 28 20 33 31 37 28 42 43 46 40 50 55 54 52 58 67 62 74V18z"/><path class="run" d="M20 18L24 23 28 20 33 31 37 28 42 43 46 40 50 55 54 52 58 67 62 74"/></svg>
      <svg class="trace t2" viewBox="0 0 100 100" preserveAspectRatio="none"><path class="area" d="M20 18L27 21 33 19 40 33 47 30 54 45 61 41 68 55 75 53 82 68.4V18z"/><path class="run" d="M20 18L27 21 33 19 40 33 47 30 54 45 61 41 68 55 75 53 82 68.4"/></svg>
      <div class="bob ghost"><i></i></div><div class="bob kelp"><i></i><b>KELP</b></div><div class="bob fjord"><i></i><b>FJORD</b></div>
      <span class="tag b">DexScreener $0.89</span><span class="tag a">Jupiter $0.78</span><span class="tag no">Left alone</span><span class="tag yes">Worth reviewing</span>
      <div class="axo"><div class="m1">${face('open')}</div><div class="m2">${face('calm')}</div><div class="m3">${face('alert')}</div><i class="bub"></i><i class="bub"></i><i class="bub"></i></div></div>
    <div class="beats"><div class="beat" data-beat="1"><h2>A token sinks.</h2><p>KELP is 40% below what you paid. That's a potential loss of $364, and it looks tempting.</p></div>
      <div class="beat" data-beat="2"><h2>Axlot checks before it believes it.</h2><p>It needs your full purchase history and two prices that agree. Here, they're 14% apart.</p></div>
      <div class="beat" data-beat="3"><h2>So it leaves KELP alone.</h2><p>The loss may not be real. Axlot says no, tells you why, then comes back later to see whether that was right.</p></div>
      <div class="beat" data-beat="4"><h2>When one holds up, you decide.</h2><p>FJORD passes every check: a potential loss of $737, for at most $21.43 in costs. Axlot prepares a sell and rebuy, and only your wallet can approve it.</p><p class="k">KELP and FJORD are simulated. The decisions come from the real engine.</p></div></div></section>
  </div>
  <div class="sheet light"><section class="deep"><h2>Built to be careful with your wallet</h2><div class="trio"><div><h3>It never holds your keys</h3><p>Watching needs only a public address. Axlot never asks for a seed phrase or private key.</p></div><div><h3>Both swaps, or neither</h3><p>The sell and the rebuy go into one transaction. If that can't be built safely, Axlot stops.</p></div><div><h3>It works while you sleep</h3><p>It lives on a Fly.io Sprite that wakes every 30 minutes, checks, and goes back to sleep.</p></div></div></section></div>
  <i class="mark" id="limits"></i><div class="sheet last"><section class="deep"><h2>Limits and safety</h2><ul class="limits"><li>Axlot doesn't include any country's tax laws yet, and it isn't tax advice. In some countries, buying the same token straight back can stop a loss from counting.</li><li>Tokens sent to you usually have no provable cost, so Axlot leaves those alone. You can enter what you paid, but it's always marked as your number. If you paid with another token, the cost is an estimate.</li><li>Wallets with long histories are read over several checks. Until that's done, Axlot holds back.</li><li>Dry-run mode is on by default. No harvest has been signed with a real wallet yet.</li></ul></section></div></div>`;
function dive() {
  const scene = $('.scene'); if (!scene) return;
  // The current step is the last one whose text has passed the reading line. Worked out from scratch on every scroll, so it can't get stuck.
  const beats = [...document.querySelectorAll('.beat')];
  const follow = () => {
    if (!scene.isConnected) return;
    const line = innerHeight * (innerWidth < 760 ? 0.66 : 0.5), now = beats.findLast((b) => b.getBoundingClientRect().top <= line) ?? beats[0];
    if (now.classList.contains('on')) return;
    scene.dataset.step = now.dataset.beat; beats.forEach((b) => b.classList.toggle('on', b === now));
  };
  follow(); onscroll = follow; onresize = follow;
}
const pages = {
  welcome,
  async overview() {
    const o = await ds('overview');
    const hs = sorted(o.holdings);
    if (!o.wallets.length) return noWallet() + flyPanel();
    const j = o.lastJob, running = j?.status === 'running', top = hs.filter((h) => h.decision.verdict === 'eligible');
    const [lead, ...why] = (o.note?.body ?? '').split('\n'), rest = hs.length ? spare(why, hs) : why;
    return `${say(running && !o.note ? 'open' : top.length ? 'alert' : 'calm', o.note ? esc(lead) : running ? "I'm reading this wallet for the first time. A long history can take several minutes." : "I haven't checked this wallet yet.", `<p>${o.lastSuccess ? `Checked ${ago(o.lastSuccess).replace(/^J/, 'j')}` : 'Not checked yet'}<span class="wide"> · ${o.wallets.map((w) => esc(short(w.address))).join(', ')}, read-only${o.settings.dryRun ? ' · Dry-run mode' : ''}</span></p>
      <div class="row">${top.length ? `<a class="btn primary" href="${esc(link(top[0]))}">Review ${esc(top[0].symbol)}</a>` : ''}<button class="btn" id="scan" ${running ? 'disabled' : ''}>${running ? 'Checking…' : 'Check now'}</button>${o.note ? '<button class="btn" id="speak">Read it to me</button><span class="k" id="spoken" role="status"></span>' : ''}</div>`)}
      ${j?.status === 'failed' ? `<p class="warn">The last check failed: ${esc(j.error)}. The results below are from the check before it.</p>` : ''}${o.pendingHistory ? `<p class="warn">${plural(o.pendingHistory, 'transaction')} still to be read. Axlot holds back until a token's history is complete.</p>` : ''}
      ${tank(hs, { min: o.settings.minLossBps / 100 })}
      ${hs.length ? `<section><div class="row between"><h2>What I decided, and why</h2><a class="btn" href="#/opportunities">See all the numbers</a></div>${decided(hs, { note: why })}${rest.length ? `<p class="dim">${esc(rest.join(' '))}</p>` : ''}</section>` : `<div class="empty"><h2>No tokens to check</h2><p>${esc(rest.join(' ') || 'Axlot looks at tokens other than SOL, USDC, USDT and NFTs.')}</p></div>`}${scorePanel(o.score, 3)}${flyPanel()}`;
  },
  async opportunities() {
    const o = await ds('overview');
    if (!o.wallets.length) return noWallet();
    const hs = sorted(o.holdings), F = [['', 'All'], ['eligible', 'Worth reviewing'], ['not_eligible', 'Better left alone'], ['insufficient_evidence', 'Not enough evidence']];
    if (!F.some(([k]) => k === filter)) filter = '';
    const some = hs.filter((h) => !filter || h.decision.verdict === filter);
    return `<h1 class="page">Opportunities</h1><p class="sub">Every holding from the latest check, including the ones I declined. Open one to see the evidence.</p>${hs.length ? `<div class="chips" role="group" aria-label="Show">${F.map(([k, l]) => `<button data-filter="${k}" aria-pressed="${k === filter}">${l} ${hs.filter((h) => !k || h.decision.verdict === k).length}</button>`).join('')}</div>${some.length ? decided(some, { full: true }) : '<div class="empty"><h2>None right now</h2><p>No holding got this answer in the latest check.</p></div>'}` : '<div class="empty"><h2>Nothing checked yet</h2><p>Run a check from the overview.</p><a class="btn" href="#/">Go to overview</a></div>'}`;
  },
  async token(w, mint) {
    const { record: h, history } = await ds(`holding/${encodeURIComponent(w)}/${encodeURIComponent(mint)}`);
    const e = h.evidence, d = h.decision, q = h.quote, c = d.costs, m = h.market;
    remember([h]);
    const order = { fail: 0, unknown: 0, pass: 1, skipped: 2 }, icon = { pass: '✓', fail: '✕', unknown: '?', skipped: '–' }, word = { pass: 'Passed', fail: 'Failed', unknown: 'Not known', skipped: 'Not needed' };
    return `<a class="back" href="#/opportunities">← Opportunities</a><p class="k">${esc(h.symbol)} · ${esc(h.name)} · ${qty(e.balanceRaw, e.decimals)} held</p>
      <h1 class="verdict"><span class="v ${d.verdict}">${esc(d.headline)}</span></h1><p class="expl">${esc(d.explanation)}</p>
      <div class="row" id="act">${d.verdict === 'eligible' ? '<button class="btn primary" id="prepare">Review sell and rebuy</button>' : ''}${e.askRaw == null ? '' : askButton(h, e.level === 'stated' ? 'Change what you paid' : 'Enter what you paid')}<span class="k">Decided ${when(d.decidedAt)}. Prices will be checked again before anything is prepared.</span></div>
      ${d.change?.length ? `<section class="panel change"><h2>What would change my mind?</h2>${changes(d)}</section>` : ''}
      ${d.warnings.length ? `<section>${[...new Set(d.warnings)].map((x) => `<p class="warn">${esc(x)}</p>`).join('')}</section>` : ''}
      <dl class="sum"><div><dt>What you paid</dt><dd>${usd(d.costUsd)}<small>${LEVEL[e.level]}</small></dd></div><div><dt>Value now</dt><dd>${usd(d.valueUsd)}</dd></div><div><dt>Potential loss</dt><dd>${lossText(d.lossUsd)}<small>Before any tax rules</small></dd></div><div><dt>Most it could cost</dt><dd>${c ? usd(c.worstCaseUsd) : 'Not quoted'}${c ? `<small>${usd(d.netLossUsd)} loss left after costs</small>` : ''}</dd></div></dl>
      <section class="grid"><div class="stack"><div><h2>${d.rules.filter((r) => r.status === 'pass').length} of ${d.rules.length} checks passed</h2><ul class="checks">${[...d.rules].sort((a, b) => order[a.status] - order[b.status]).map((r) => `<li class="${r.status}"><span class="i" role="img" aria-label="${word[r.status]}">${icon[r.status]}</span><span>${esc(r.label)}</span><span class="act">${esc(r.actual)}</span><span class="lim">${esc(r.limit)}</span></li>`).join('')}</ul></div>
        <div><h2>Purchases behind this balance</h2>${e.lots.length ? `<div class="scroll"><table class="table"><thead><tr><th>Date</th><th class="n">Held</th><th class="n">Paid</th><th>Evidence</th></tr></thead><tbody>${e.lots.map((l) => `<tr><td>${l.blockTime ? new Date(l.blockTime * 1000).toLocaleDateString() : 'Not known'}</td><td class="n">${qty(l.remainingRaw, l.decimals)}</td><td class="n">${l.costUsd == null ? 'Not known' : usd((BigInt(l.costUsd) * BigInt(l.remainingRaw)) / BigInt(l.originalRaw))}</td><td><span class="why">${esc(l.costSource)}</span><span class="dim mono">${mode === 'live' && l.signature ? `<a href="https://solscan.io/tx/${encodeURIComponent(l.signature)}" target="_blank" rel="noreferrer">${esc(short(l.signature))}</a>` : esc(l.signature)}</span></td></tr>`).join('')}</tbody></table></div><p class="dim">Sales use the oldest purchases first. This is Axlot's own bookkeeping, not a tax method.</p>` : '<p class="k">No purchases could be matched.</p>'}
        ${e.issues.filter((i) => i.blocking).map((i) => `<p class="warn">${esc(i.message)}</p>`).join('')}</div></div>
      <div class="stack"><div class="panel"><h2>Market</h2>${kv([['Price', h.price ? price(h.price.value) : 'None returned'], ['Source', h.price ? `${esc(h.price.provider)}<br><span class="dim">${esc(h.price.via)}, ${when(h.price.retrievedAt)}</span>` : '–'], ['Second price', m ? price(m.value) : 'None returned'], ['Source', m ? (m.url ? `<a href="${esc(m.url)}" target="_blank" rel="noreferrer">${esc(m.provider)}</a>` : esc(m.provider)) : '–'], ['Liquidity', m ? usd(m.liquidityUsd, 0) : 'Not known'], ['Traded in 24 h', m ? usd(m.volume24hUsd, 0) : 'Not known']])}</div>
        <div class="panel"><h2>Quote and costs</h2>${q && c ? kv([['Sell for', usdc(q.sell.outRaw)], ['Rebuy', `${qty(q.rebuy.outRaw, e.decimals)} ${esc(h.symbol)}`], ['Route', esc([...new Set([...q.sell.route, ...q.rebuy.route])].join(', '))], ['Price impact, both swaps', usd(c.priceImpactUsd)], ['Trading fees and spread', usd(c.spreadUsd)], ['Network fee', usd(c.networkUsd, 4)], ['Priority fee', usd(c.priorityUsd, 4)], ['Expected cost', usd(c.expectedUsd), 'total'], ['Slippage allowance', usd(c.slippageAllowanceUsd)], ['Most it could cost', usd(c.worstCaseUsd), 'total'], ['Loss left after costs', usd(d.netLossUsd)]]) : `<p class="k">${esc(h.quoteError ?? 'Axlot only asks for a quote once the cheaper checks pass, so none was needed.')}</p>`}</div>
        <div class="panel"><h2>Earlier decisions</h2>${kv(history.slice(0, 6).map((x) => [when(x.decided_at), esc(x.headline)]))}</div></div></section>`;
  },
  async look() {
    return `<h1 class="page">Try any wallet</h1><p class="sub">Paste a public Solana address. I'll read real data and apply the same rules. It takes up to two minutes, saves nothing, and can't trade.</p>
      ${lookForm()}<section id="result">${looking ? waiting() : looked ? lookResult(looked) : ''}</section>`;
  },
  async activity() {
    const a = await ds('activity');
    const col = { completed: 'eligible', failed: 'bad', interrupted: 'insufficient_evidence', running: 'not_eligible' }, trig = { automation: 'Sprite Automation', manual: 'You', demo: 'Simulated' };
    return `<h1 class="page">Activity</h1><p class="sub">Everything Axlot did, including each time it decided to do nothing.</p>${a.week ? weekPanel(a.week) : ''}${scorePanel(a.score)}<section><h2>Log</h2>
      ${a.items.length ? `<ul class="feed">${a.items.map((i) => `<li><time>${when(i.ts)}</time><div><strong>${esc(i.title)}</strong><p>${esc(i.detail)}</p></div></li>`).join('')}</ul>` : '<div class="empty"><h2>No activity yet</h2><p>Checks and decisions will appear here.</p></div>'}</section>
      ${a.jobs.length || a.calls.length ? '<section><h2>Technical record</h2>' : ''}${a.jobs.length ? `<details class="more"><summary>Monitoring runs (${a.jobs.length})</summary><div class="scroll"><table class="table"><thead><tr><th>Started</th><th>Started by</th><th>Result</th><th>Job key</th></tr></thead><tbody>${a.jobs.map((j) => `<tr><td>${when(j.started_at)}</td><td>${trig[j.trigger]}${j.attempt > 1 ? `<span class="dim">Attempt ${j.attempt}</span>` : ''}</td><td><span class="v ${col[j.status]}">${{ completed: 'Completed', failed: 'Failed', interrupted: 'Interrupted', running: 'Running' }[j.status]}</span><span class="dim">${j.error ? esc(j.error) : j.summary ? plural(j.summary.holdings, 'holding') + ` checked${j.missed ? `, caught up ${j.missed}` : ''}` : ''}</span></td><td class="mono">${esc(j.id)}</td></tr>`).join('')}</tbody></table></div></details>` : ''}
      ${a.calls.length ? `<details class="more"><summary>Connector and API requests (${a.calls.length})</summary><div class="scroll"><table class="table"><thead><tr><th>Time</th><th>Sent through</th><th>Endpoint</th><th class="n">Result</th></tr></thead><tbody>${a.calls.map((c) => `<tr><td>${when(c.ts)}</td><td>${esc(c.via)}</td><td class="mono">${esc(c.path)}</td><td class="n">${c.status ?? 'No reply'}<span class="dim">${c.ms} ms</span></td></tr>`).join('')}</tbody></table></div></details>` : ''}${a.jobs.length || a.calls.length ? '</section>' : ''}`;
  },
  async profile(address) {
    const o = await ds('overview');
    if (!o.wallets.length) return noWallet();
    const w = o.wallets.find((x) => x.address === address) ?? o.wallets[0], hs = sorted(o.holdings.filter((h) => h.wallet === w.address)), own = mode === 'live';
    // The last check only counts for this wallet if it was already being watched.
    const checked = o.lastSuccess && (hs.length || w.addedAt <= o.lastSuccess) ? ago(o.lastSuccess) : 'Not yet', name = w.label === 'Wallet' ? 'My wallet' : w.label;
    return `${who(name, w.address)}
      ${o.wallets.length > 1 ? `<div class="chips pick" role="navigation" aria-label="Your wallets">${o.wallets.map((x) => `<a href="#/profile/${esc(x.address)}"${x === w ? ' aria-current="page"' : ''}>${esc(x.label === 'Wallet' ? short(x.address) : x.label)}</a>`).join('')}</div>` : ''}
      ${tally(checked, hs)}
      ${own ? `<section><h2>Name</h2><form id="rename" class="row" data-address="${esc(w.address)}"><input name="name" aria-label="Wallet name" maxlength="30" required autocomplete="off" value="${esc(name)}"><button class="btn primary">Save name</button></form><p class="k">Only you see this name. It never appears on the public page.</p></section>` : ''}
      <section><h2>What I decided</h2>${hs.length ? decided(hs) : `<p class="dim">${checked === 'Not yet' ? "I haven't checked this wallet yet." : 'I found no tokens to check in this wallet.'}</p>`}</section>
      <section><h2>About this wallet</h2><p class="dim">Added ${when(w.addedAt)}. Read-only: Axlot has only its public address, and can't move anything.${own ? ` Its record is ${o.publicWallet === w.address ? 'public' : 'private'}.` : ''}</p>${own ? '<p class="profile-more"><a class="btn" href="#/settings">Manage wallets in Settings</a></p>' : ''}</section>`;
  },
  async settings() {
    const ro = status.surface === 'public' ? 'disabled' : '', o = await (ro ? api('demo/overview') : ds('overview')), s = o.settings, m = mode === 'live' && !ro ? await api('live/messages') : null;
    const p = (b) => (b / 100).toString();
    const f = (id, label, help, val, unit, extra = '') => `<div class="f"><label for="${id}">${label}</label><span class="unit"><input id="${id}" name="${id}" inputmode="decimal" value="${esc(val)}" ${ro} ${extra}>${unit}</span><small>${help}</small></div>`;
    return `<h1 class="page">Settings</h1><p class="sub">${ro ? 'The rules used for every check on this page. They can only be changed on the private page.' : 'Changes apply from the next check.'}</p>
      ${mode === 'live' && !ro ? `<section><h2>Wallets</h2>${o.wallets.map((w) => `<div class="row between panel"><span><span class="mono">${esc(w.address)}</span><span class="dim">${o.publicWallet === w.address ? 'Record is public' : 'Private'}</span></span><span class="row">${o.publicWallet === w.address ? `<button class="btn" data-unpublish="${esc(w.address)}">Make it private</button>` : `<button class="btn" data-publish="${esc(w.address)}">Publish its record</button>`}<button class="btn" data-remove="${esc(w.address)}">Stop monitoring</button></span></div>`).join('')}${o.wallets.length < 3 ? walletForm() : ''}</section>` : ''}
      ${m ? messagesPanel(m) : ''}
      <section><h2>Appearance</h2><div class="chips themes" role="group" aria-label="Appearance"><button data-theme-set="light">Light</button><button data-theme-set="dark">Dark</button><button data-theme-set="device">Same as my device</button></div></section>
      <section><form id="settings"><fieldset aria-label="Safety"><h2>Safety</h2><div class="f"><label for="dryRun">Dry-run mode</label><input type="checkbox" id="dryRun" ${s.dryRun ? 'checked' : ''} ${ro}><small>While on, transactions are prepared and tested but can't be signed or sent</small></div></fieldset>
      <fieldset aria-label="How big a loss is worth my time?"><h2>How big a loss is worth my time?</h2>      ${f('minLossBps', 'Minimum price loss', 'How far below cost a token must be', p(s.minLossBps), '%')}${f('minLossUsd', 'Minimum loss amount', 'Before costs', s.minLossUsd, 'USD')}</fieldset><fieldset aria-label="How much may it cost?"><h2>How much may it cost?</h2>${f('minNetLossUsd', 'Minimum loss left after costs', 'Uses the highest possible cost', s.minNetLossUsd, 'USD')}${f('maxCostShareBps', 'Highest cost, as a share of the loss', 'Above this, holding is better', p(s.maxCostShareBps), '%')}${f('maxPriceImpactBps', 'Maximum price impact', 'Per swap, up to 5%', p(s.maxPriceImpactBps), '%')}${f('maxSlippageBps', 'Maximum slippage', 'Per swap, up to 3%', p(s.maxSlippageBps), '%')}</fieldset><fieldset aria-label="Which markets and quotes do you trust?"><h2>Which markets and quotes do you trust?</h2>${f('minLiquidityUsd', 'Minimum liquidity', 'Across the trading pairs found', s.minLiquidityUsd, 'USD')}${f('maxQuoteAgeSec', 'Maximum quote age', '15 to 60. You must sign within this time', s.maxQuoteAgeSec, 'seconds')}</fieldset><fieldset aria-label="How often should I look?"><h2>How often should I look?</h2>
      <div class="f"><label for="intervalMinutes">Check every</label><select id="intervalMinutes" ${ro}>${[[30, '30 minutes'], [60, 'Hour'], [180, '3 hours'], [720, '12 hours'], [1440, 'Day']].map(([v, l]) => `<option value="${v}" ${v === s.intervalMinutes ? 'selected' : ''}>${l}</option>`).join('')}</select><small>The Sprite wakes every 30 minutes and skips checks that aren't due</small></div></fieldset>
      ${ro ? '' : '<p class="save"><button class="btn primary">Save settings</button></p>'}</form></section>`;
  },
};
const walletForm = () => `<form id="wallet" class="row"><input name="address" aria-label="Solana wallet address" placeholder="Solana wallet address" autocomplete="off" spellcheck="false" required><button class="btn primary">Monitor this address</button>${wallet.available().map((w, i) => `<button type="button" class="btn" data-connect="${i}">Connect ${esc(w.name)}</button>`).join('')}</form>`;
const sample = (symbol, lossBps, verdict, headline) => ({ symbol, decision: { lossBps, lossUsd: '1', verdict, headline } });
const example = () => `<section><h2>Losses sink. I check how deep, and whether acting is worth it.</h2>${tank([sample('Token A', 3600, 'eligible', 'Worth reviewing'), sample('Token B', 2200, 'not_eligible', 'Better left alone'), sample('Token C', 400, 'not_eligible', 'Better left alone'), sample('Token D', -1200, 'not_eligible', 'Not at a loss')], { links: false, min: 10, example: true })}</section>`;
const noWallet = () => `${say('open', "Give me a wallet to watch. I'll tell you when a loss is worth harvesting, and when it isn't.", '<p>I only need a public address. Never share a seed phrase or private key, with me or anyone else.</p>')}${walletForm()}<div class="row"><span class="k">No wallet handy?</span><a class="btn" href="#/look">Try any public wallet</a></div>${limitsNote(PRIVATE_LIMITS)}
  ${example()}
  <section><ol class="steps"><li><h3>I watch</h3><p>Every 30 minutes I look at your tokens, what you paid, and what they're worth now.</p></li><li><h3>I weigh it up</h3><p>I need a full purchase history, two prices that agree, and costs that don't eat the loss. If not, I leave it alone.</p></li><li><h3>You decide</h3><p>If one passes, I prepare a sell and rebuy for you to review. Nothing happens without your wallet's approval.</p></li></ol></section>`;

function review(p) {
  const b = p.body, q = b.quote, c = b.decision.costs, demo = p.status === 'demo';
  const dlg = document.createElement('dialog');
  dlg.setAttribute('aria-labelledby', 'rv');
  const expires = Number(q.retrievedAt) + 45_000;
  dlg.innerHTML = `<h2 id="rv" tabindex="-1" autofocus>Sell and rebuy ${esc(b.symbol)}</h2><p class="k">${demo ? 'Simulated. No transaction exists.' : 'One transaction. Either both swaps happen, or neither does.'}</p>
    <div class="swap"><span>Sell<b>${qty(q.sell.inRaw, b.decimals)} ${esc(b.symbol)}</b></span><i>→</i><span>For at least<b>${usdc(q.sell.minOutRaw)} USDC</b></span><i>→</i><span>Get back at least<b>${qty(q.rebuy.minOutRaw, b.decimals)} ${esc(b.symbol)}</b></span></div>
    ${kv([['Potential loss before tax rules', usd(b.decision.lossUsd)], ['Expected cost', usd(c.expectedUsd)], ['Most it could cost', usd(c.worstCaseUsd)], ['USDC likely left over', usdc(c.leftoverUsdcRaw)], ['Route', esc([...new Set([...q.sell.route, ...q.rebuy.route])].join(', '))], ['Quote from', new Date(Number(q.retrievedAt)).toLocaleTimeString()], ...(demo ? [] : [['Trial run', `Passed, ${b.bytes} bytes`], ['Programs used', esc(b.programs.join(', '))]])])}
    <p class="k">You may end up with slightly fewer tokens than before, because the rebuy only spends what the sale guarantees.</p>
    <p class="warn" id="msg" role="status">${demo ? 'This is where your wallet would ask you to approve. The demo stops here: nothing is signed or sent.' : p.dryRun ? 'Dry-run mode is on. This transaction passed a trial run, but it can\'t be signed. You can change that in Settings.' : 'Approving asks your wallet to sign this transaction. It moves real funds.'}</p>
    <div class="row">${demo || p.dryRun ? '' : '<button class="btn primary" id="approve">Approve in wallet</button>'}<button class="btn" id="close">${demo || p.dryRun ? 'Close' : 'Not now'}</button></div>`;
  document.body.append(dlg);
  dlg.addEventListener('close', () => dlg.remove());
  dlg.querySelector('#close').onclick = () => dlg.close();
  const ok = dlg.querySelector('#approve'), msg = dlg.querySelector('#msg');
  if (ok) {
    const t = setInterval(() => { if (!dlg.isConnected) return clearInterval(t); if (Date.now() > expires && !ok.dataset.busy) { ok.disabled = true; msg.textContent = 'This quote has expired. Close this and review again for a fresh one.'; clearInterval(t); } }, 1000);
    ok.onclick = async () => {
      ok.disabled = true; ok.dataset.busy = '1';
      try {
        const { signature } = await ds(`proposal/${p.id}/submit`, { signed: await wallet.sign(p.wallet, b.tx) });
        msg.textContent = 'Sent. Waiting for Solana to confirm…';
        for (let i = 0; i < 45 && dlg.isConnected; i++) {
          await new Promise((r) => setTimeout(r, 3000));
          const s = await ds(`proposal/${p.id}`);
          if (s.status !== 'submitted') { msg.textContent = s.status === 'confirmed' ? `Confirmed. Signature ${short(signature)}.` : s.error; return; }
        }
        msg.textContent = 'Still waiting for confirmation. Axlot will keep checking, and won\'t send it twice.';
      } catch (e) { msg.textContent = e.message; }
    };
  }
  dlg.showModal();
}

const ICON = { '': '<path d="M3 11 12 4l9 7v9h-6v-6H9v6H3z"/>', opportunities: '<path d="M4 6h16M4 12h16M4 18h10"/>', look: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 5 5"/>', activity: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3.5 2"/>', settings: '<path d="M4 8h8m6 0h2M4 16h2m6 0h8"/><circle cx="15" cy="8" r="2.6"/><circle cx="9" cy="16" r="2.6"/>' };
async function render() {
  const id = ++view, [page = '', a, b] = location.hash.replace(/^#\/?/, '').split('/').map(decodeURIComponent);
  try {
    status = await api('status');
    const pub = status.surface === 'public';
    // A first visit to the public address starts on the welcome page.
    const name = page === '' ? (pub && !location.hash ? 'welcome' : 'overview') : page, land = name === 'welcome';
    document.body.classList.toggle('landing', land);
    if (name === 'look' && mode === 'demo') setMode('live'); // this page reads real data
    if (pub && mode === 'live' && status.recordOn) mode = 'record';
    if (mode === 'record' && !status.recordOn) mode = 'live';
    const set = mode === 'record' ? { ...recordPages, look: pages.look, welcome } : pub && mode === 'live' ? realPages : pages;
    $('#nav').innerHTML = land ? '<a href="#/welcome/how">How it decides</a><a href="#/welcome/limits">Limits and safety</a><a href="#/">Open the app</a>' : [['', 'Overview'], ['opportunities', 'Opportunities'], ['look', 'Try a wallet'], ['activity', 'Activity'], ['settings', 'Settings']].filter(([h]) => set[h || 'overview']).map(([h, l]) => `<a href="#/${h}" ${h === page || (h === 'opportunities' && page === 'token') ? 'aria-current="page"' : ''}><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[h]}</svg>${l}</a>`).join('');
    $('#mode').hidden = land;
    $('#me').hidden = land || !set.profile; if (name === 'profile') $('#me').setAttribute('aria-current', 'page'); else $('#me').removeAttribute('aria-current');
    $('#mode').innerHTML = [...(pub && status.recordOn ? [] : [['live', 'Live']]), ...(status.recordOn ? [['record', pub ? 'Real' : 'Public']] : []), ['demo', 'Demo']].map(([m, l]) => `<button data-mode="${m}" aria-pressed="${m === mode}">${l}</button>`).join('');
    $('#banner').innerHTML = mode === 'demo' && name !== 'look' && !land ? `<span><b>Simulated demo.</b> The tokens are made up<span class="wide">, along with their prices and transactions. The decisions come from the real engine</span>.</span><button data-mode="live">Switch to Live</button>` : '';
    const html = set[name] ? await set[name](a, b) : '<div class="empty"><h2>Page not found</h2><a class="btn" href="#/">Go to overview</a></div>';
    if (id !== view) return;
    main.innerHTML = html;
    dispatchEvent(new Event('axlot:render'));
    place();
    if (land) { dive(); if (a) document.getElementById(a)?.scrollIntoView(); }
    document.title = name === 'overview' || land ? 'Axlot' : `${name === 'token' ? 'Token' : name === 'look' ? 'Try a wallet' : name[0].toUpperCase() + name.slice(1)} · Axlot`;
    if (name === 'overview' && $('#scan')?.disabled) setTimeout(() => { if (id === view) render(); }, 3000);
  } catch (e) {
    if (id === view) main.innerHTML = `<div class="empty"><h2>Couldn't load this page</h2><p>${esc(e.message)}</p><button class="btn" id="retry">Try again</button></div>`;
  }
}
const busy = async (btn, text, fn) => { const old = btn.textContent; btn.disabled = true; btn.textContent = text; try { await fn(); } catch (e) { toast(e.message); } finally { if (btn.isConnected) { btn.disabled = false; btn.textContent = old; } } };
const addWallet = async (address) => { await api('live/wallets', { address }); await api('live/scan', {}).catch((e) => toast(e.message)); location.hash = '#/'; await render(); };

document.addEventListener('click', (e) => {
  const t = e.target.closest('button,[data-mode]');
  if (!t) return;
  if (t.dataset.mode) { e.preventDefault(); setMode(t.dataset.mode); if (t.dataset.try !== undefined || /^#\/(token|look|welcome)/.test(location.hash) || (mode === 'record' && /opportunities|settings|profile/.test(location.hash))) { if (location.hash === '#/') { render(); scrollTo(0, 0); } else location.hash = '#/'; } else render(); }
  else if (t.dataset.copy) navigator.clipboard.writeText(t.dataset.copy).then(() => toast('Address copied.'), () => toast("Couldn't copy. Select the address and copy it yourself."));
  else if (t.dataset.go) location.hash = t.dataset.go;
  else if (t.dataset.paid) askPaid(shown.get(t.dataset.paid));
  else if (t.id === 'retry') render();
  else if (t.id === 'scan') busy(t, 'Checking…', async () => { await ds('scan', {}); await render(); });
  else if (t.id === 'check') busy(t, 'Asking Jupiter…', async () => { const r = await api('connector-check', {}); await render(); $('#checked').textContent = r.ok ? `SOL is $${r.solPrice}. HTTP ${r.call.status} in ${r.call.ms} ms, through: ${r.call.via}.` : `Request failed: ${r.error}`; });
  else if (t.id === 'speak') busy(t, 'Preparing audio…', async () => {
    const r = await fetch(`/api/${mode}/speak`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    if (!r.ok) throw new Error(`${(await r.json()).error}.`.replace(/\.\.$/, '.'));
    const url = URL.createObjectURL(await r.blob()), a = new Audio(url);
    player?.pause(); player = a;
    a.onended = () => URL.revokeObjectURL(url);
    await a.play();
    const v = (status = await api('status')).voice;
    if ($('#spoken') && v) $('#spoken').textContent = `Spoken by Deepgram, through the ${v.via}`;
  });
  else if (t.id === 'prepare') busy(t, 'Checking prices again…', async () => {
    const [, , w, m] = location.hash.split('/').map(decodeURIComponent);
    const r = await ds('proposal', { wallet: w, mint: m });
    if (r.refused) { toast(`Axlot stopped: ${r.refused}`); return; }
    review(await ds(`proposal/${r.id}`));
  });
  else if (t.id === 'testmail') busy(t, 'Sending…', async () => { await api('live/messages/test', {}); toast('Sent. Check your inbox, and your spam folder too.'); });
  else if (t.dataset.connect) busy(t, 'Connecting…', async () => addWallet((await wallet.connect(wallet.available()[t.dataset.connect])).address));
  else if (t.dataset.publish) confirmPublish(t.dataset.publish);
  else if (t.dataset.unpublish) busy(t, 'Turning off…', async () => { await api('live/wallets', { address: t.dataset.unpublish, publish: false }); await render(); });
  else if (t.dataset.remove) busy(t, 'Stopping…', async () => { await api('live/wallets', { address: t.dataset.remove, remove: true }); await render(); });
  else if (t.dataset.filter !== undefined) { filter = t.dataset.filter; render().then(() => $(`[data-filter="${filter}"]`)?.focus()); }
});
document.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('.primary');
  if (f.id === 'look') { if (looking) toast('Axlot is still reading the last wallet.'); else runLook(f.address.value.trim(), btn); }
  if (f.id === 'wallet') busy(btn, 'Adding…', () => addWallet(f.address.value.trim()));
  if (f.id === 'messages') busy(btn, 'Saving…', async () => { const email = f.email.value.trim(); await api('live/messages', { email, eligible: f.mEligible.checked, weekly: f.mWeekly.checked }); await render(); toast(email ? 'Messages saved.' : 'Messages are off, and your address is deleted.'); });
  if (f.id === 'rename') busy(btn, 'Saving…', async () => { await api('live/wallets', { address: f.dataset.address, name: f.name.value }); await render(); toast('Name saved.'); });
  if (f.id === 'settings') busy(btn, 'Saving…', async () => {
    const v = (k) => f.querySelector(`#${k}`).value.trim(), p = (k) => Math.round(Number(v(k)) * 100);
    await ds('settings', { minLossBps: p('minLossBps'), minLossUsd: v('minLossUsd'), minNetLossUsd: v('minNetLossUsd'), maxCostShareBps: p('maxCostShareBps'), maxPriceImpactBps: p('maxPriceImpactBps'), maxSlippageBps: p('maxSlippageBps'), minLiquidityUsd: v('minLiquidityUsd'), maxQuoteAgeSec: Number(v('maxQuoteAgeSec')), intervalMinutes: Number(v('intervalMinutes')), dryRun: f.querySelector('#dryRun').checked });
    toast('Settings saved.');
  });
});
document.addEventListener('toggle', async (e) => {
  const d = e.target, body = d.querySelector?.('.body');
  if (!d.open || !d.dataset?.check || body.innerHTML) return;
  body.innerHTML = '<p class="k">Loading…</p>';
  try { const c = await api(`record/${encodeURIComponent(d.dataset.check)}`); body.innerHTML = c.holdings.length ? list(sorted(c.holdings), { links: false, full: true }) : '<p class="k">No tokens to check.</p>'; }
  catch (x) { body.innerHTML = ''; d.open = false; toast(x.message); }
}, true);
let wide = innerWidth >= 760;
addEventListener('resize', () => { if (wide !== innerWidth >= 760 && !$('#result') && !$('form')) { wide = innerWidth >= 760; render(); } });
addEventListener('hashchange', async () => { await render(); if (!/^#\/welcome\/./.test(location.hash)) scrollTo(0, 0); main.focus({ preventScroll: true }); });
render();
