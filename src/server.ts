import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { extname, join } from 'node:path';
import { openDemo, openLive } from './app.ts';
import type { Dataset } from './app.ts';
import { bootId, config, onSprite } from './config.ts';
import { parseDecimal, toDecimal } from './core/decimal.ts';
import { SOL } from './core/types.ts';
import type { Settings, StatedCost } from './core/types.ts';
import { Store, unpack } from './db.ts';
import { TICK_MS } from './jobs.ts';
import { contact, isEmail, setContact, week, weekText } from './messages.ts';
import { Refusal, prepare, settle, submit } from './proposals.ts';
import { publicCheck, publicRecord, publicWallet, scoreboard, setPublic } from './record.ts';
import { isWalletAddress } from './providers/solana.ts';
import { runScan, whatIf } from './scan.ts';

const live = openLive(), demo = openDemo();
const started = Date.now();
live.store.run('INSERT INTO boots (ts, process, boot_id) VALUES (?, ?, ?)', started, `server:${config.surface}`, bootId());
const isPublic = config.surface === 'public';
if (!demo.store.get('SELECT 1 FROM jobs LIMIT 1')) void runScan(demo.store, demo.providers, { id: `demo:${randomUUID()}`, trigger: 'demo' });

class HttpError extends Error { status: number; constructor(status: number, m: string) { super(m); this.status = status; } }
const bad = (m: string) => new HttpError(400, m);

const jobView = (j: any) => j && { ...j, summary: j.summary ? JSON.parse(j.summary) : null };
function latestHoldings(d: Dataset): any[] {
  const job = d.store.get("SELECT id FROM jobs WHERE status = 'completed' ORDER BY finished_at DESC LIMIT 1");
  if (!job) return [];
  const active = new Set(d.store.wallets().map((w) => w.address));
  return d.store.all('SELECT body FROM decisions WHERE job_id = ?', job.id).map((r) => unpack(r.body)).filter((r) => active.has(r.wallet));
}
function status() {
  const s = live.store;
  const last = s.get("SELECT finished_at, due_at, missed FROM jobs WHERE trigger = 'automation' AND status = 'completed' ORDER BY finished_at DESC LIMIT 1");
  const step = Math.max(s.settings().intervalMinutes * 60_000, TICK_MS), now = Date.now();
  let next = last ? last.due_at + step : null;
  if (next !== null && next < now) next = Math.ceil(now / TICK_MS) * TICK_MS;
  return {
    surface: config.surface, onSprite, recordOn: !!publicWallet(s), serverStartedAt: started,
    automation: { lastSuccess: last?.finished_at ?? null, expectedNext: next, runs: Number(s.get("SELECT COUNT(*) n FROM jobs WHERE trigger = 'automation' AND status = 'completed'").n), caughtUp: Number(s.get("SELECT COALESCE(SUM(missed), 0) n FROM jobs").n) },
    connector: s.get("SELECT ts, via, path, status, ms, error FROM connector_calls WHERE path LIKE '/%' AND path NOT IN ('/v1/speak', '/emails') ORDER BY id DESC LIMIT 1") ?? null,
    solana: s.get("SELECT ts, via, path, status, ms, error FROM connector_calls WHERE path LIKE 'solana/%' ORDER BY id DESC LIMIT 1") ?? null,
    voice: s.get("SELECT ts, via, path, status, ms, error FROM connector_calls WHERE path = '/v1/speak' ORDER BY id DESC LIMIT 1") ?? null,
    connectorCalls: Number(s.get("SELECT COUNT(*) n FROM connector_calls WHERE via = 'Sprites connector' AND status = 200").n),
    boots: Number(s.get("SELECT COUNT(DISTINCT boot_id) n FROM boots WHERE boot_id <> 'not-linux'").n),
    firstRecordAt: s.get('SELECT MIN(ts) t FROM boots').t,
  };
}
function settingsFrom(b: any, cur: Settings): Settings {
  const int = (k: keyof Settings, lo: number, hi: number) => { const v = b[k] ?? cur[k]; if (!Number.isInteger(v) || v < lo || v > hi) throw bad(`${k} must be a whole number from ${lo} to ${hi}`); return v as number; };
  const usd = (k: keyof Settings) => { const v = String(b[k] ?? cur[k]); if (!/^\d{1,12}(\.\d{1,2})?$/.test(v)) throw bad(`${k} must be a dollar amount`); return toDecimal(parseDecimal(v), 2).replace(/\.00$/, ''); };
  if (b.dryRun !== undefined && typeof b.dryRun !== 'boolean') throw bad('dryRun must be true or false');
  const intervalMinutes = int('intervalMinutes', 30, 1440);
  if (intervalMinutes % 30) throw bad('The interval must be a multiple of 30 minutes');
  return {
    minLossBps: int('minLossBps', 1, 9900), minLossUsd: usd('minLossUsd'), maxPriceImpactBps: int('maxPriceImpactBps', 1, 500), minLiquidityUsd: usd('minLiquidityUsd'),
    maxQuoteAgeSec: int('maxQuoteAgeSec', 15, 60), maxSlippageBps: int('maxSlippageBps', 1, 300), minNetLossUsd: usd('minNetLossUsd'), maxCostShareBps: int('maxCostShareBps', 1, 10_000), intervalMinutes, dryRun: b.dryRun ?? cur.dryRun,
  };
}
/** Reads the owner's or visitor's number, and checks it is for the amount Axlot last saw. */
function statedFrom(body: any, holdings: any[]): { holding: any; cost: StatedCost } {
  const holding = holdings.find((h) => h.mint === body.mint && (body.wallet === undefined || h.wallet === body.wallet));
  if (holding?.evidence.askRaw == null) throw bad("What you paid isn't the missing piece for this token.");
  if (String(body.raw) !== String(holding.evidence.askRaw)) throw new HttpError(409, 'The amount has changed since this page was opened. Reload it and try again.');
  const paid = String(body.paid ?? '').replace(/[$,\s]/g, '');
  if (!/^\d{1,12}(\.\d{1,2})?$/.test(paid)) throw bad('Enter the total in US dollars, such as 250 or 99.50.');
  return { holding, cost: { raw: holding.evidence.askRaw, usd: parseDecimal(paid) } };
}
async function readBody(req: IncomingMessage) {
  if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw bad('Send JSON');
  let s = '';
  for await (const c of req) { s += c; if (s.length > 20_000) throw new HttpError(413, 'Request is too large'); }
  try { const v = JSON.parse(s || '{}'); if (v && typeof v === 'object') return v; } catch { /* fall through */ }
  throw bad('Invalid JSON');
}

let checkCache: { at: number; value: any } | null = null;
async function connectorCheck() {
  if (checkCache && Date.now() - checkCache.at < 10_000) return checkCache.value;
  const slot = { ok: false, solPrice: null as string | null, error: null as string | null };
  try { const p = (await live.jupiter.prices([SOL], 0)).get(SOL); slot.ok = !!p; slot.solPrice = p ? toDecimal(p.value, 2) : null; } catch (e) { slot.error = (e as Error).message; }
  const value = { ...slot, call: status().connector };
  checkCache = { at: Date.now(), value };
  return value;
}

// The same note is only synthesised once, so replaying it costs nothing.
const spoken = new Map<string, Buffer>();
async function speak(note: string): Promise<Buffer> {
  const k = createHash('sha256').update(note).digest('hex');
  let audio = spoken.get(k);
  if (!audio) {
    limit('speak', 3000);
    audio = await live.deepgram.speak(note);
    spoken.set(k, audio);
    if (spoken.size > 8) spoken.delete(spoken.keys().next().value!);
  }
  return audio;
}

const cooldown = new Map<string, number>();
const limit = (k: string, ms: number) => { if (Date.now() - (cooldown.get(k) ?? 0) < ms) throw new HttpError(429, 'Please wait a few seconds and try again.'); cooldown.set(k, Date.now()); };

/** A one-off, read-only look at any address. Nothing is saved, and nothing can be prepared from it. */
interface Look { done: boolean; error: string | null; note: string | null; holdings: any[]; unread: number; startedAt: number }
const looks = new Map<string, Look>();
function startLook(address: string): string {
  if ([...looks.values()].some((l) => !l.done)) throw new HttpError(429, 'Axlot is looking at another wallet. Try again in a minute.');
  limit('look', 15_000);
  const id = randomUUID(), look: Look = { done: false, error: null, note: null, holdings: [], unread: 0, startedAt: Date.now() };
  looks.set(id, look);
  // A stuck request must not hold up the next visitor.
  setTimeout(() => { if (!look.done) { look.error = 'it took too long, so it was stopped'; look.done = true; } }, 120_000).unref();
  while (looks.size > 10) looks.delete(looks.keys().next().value!);
  const store = new Store(':memory:');
  store.run("INSERT INTO wallets (address, label, added_at) VALUES (?, 'Look', 0)", address);
  void runScan(store, live.providers, { id, trigger: 'manual', maxTx: 60, budgetMs: 45_000, maxHoldings: 8, maxAccounts: 200, stopMs: 100_000 }).then((r) => {
    if (look.done) return;
    look.error = r.error ?? null;
    look.note = store.get('SELECT body FROM notes')?.body ?? null;
    look.holdings = store.all('SELECT body FROM decisions').map((x) => unpack(x.body));
    look.unread = store.unread();
  }).catch(() => { if (!look.done) look.error = 'it could not be finished'; }).finally(() => { look.done = true; store.close(); });
  return id;
}

async function api(method: string, path: string[], req: IncomingMessage): Promise<unknown> {
  if (method === 'GET' && path[0] === 'status') return status();
  const body = method === 'POST' ? await readBody(req) : null;
  if (method === 'POST' && path[0] === 'connector-check') return connectorCheck();
  if (path[0] === 'look') {
    if (method === 'POST' && path[2] === 'cost') {
      const l = looks.get(path[1]!);
      if (!l?.done) throw new HttpError(404, 'That check is no longer available. Check the wallet again.');
      const { holding, cost } = statedFrom(body, l.holdings);
      limit('cost', 2000);
      const store = new Store(':memory:');
      try { return { record: await whatIf(store, live.providers, holding.evidence, cost), saved: false }; } finally { store.close(); }
    }
    if (method === 'POST') {
      const address = String(body.address ?? '').trim();
      if (!isWalletAddress(address)) throw bad("That isn't a Solana wallet address.");
      return { id: startLook(address) };
    }
    const look = looks.get(path[1] ?? '');
    if (!look) throw new HttpError(404, 'That check is no longer available.');
    return look;
  }
  if (method === 'GET' && path[0] === 'record') {
    const r = path[1] ? publicCheck(live.store, path[1]) : publicRecord(live.store);
    if (!r) throw new HttpError(404, 'No public record is available.');
    return r;
  }
  const d = path[0] === 'live' ? live : path[0] === 'demo' ? demo : null;
  if (!d) throw new HttpError(404, 'Not found');
  if (isPublic && d === live) throw new HttpError(403, 'Live data is private.');
  const { store } = d, [, what, a, b] = path;

  if (method === 'GET') {
    if (what === 'overview') return {
      wallets: store.wallets(), publicWallet: d === live ? publicWallet(store)?.address ?? null : null, settings: store.settings(), score: scoreboard(store, store.wallets().map((w) => w.address)), holdings: latestHoldings(d),
      note: store.get('SELECT ts, body FROM notes ORDER BY ts DESC LIMIT 1') ?? null,
      lastJob: jobView(store.get('SELECT * FROM jobs ORDER BY started_at DESC LIMIT 1')) ?? null,
      lastSuccess: store.get("SELECT finished_at t FROM jobs WHERE status = 'completed' ORDER BY finished_at DESC LIMIT 1")?.t ?? null,
      pendingHistory: store.unread(),
    };
    if (what === 'holding' && a && b) {
      const rows = store.all('SELECT job_id, decided_at, verdict, headline, body FROM decisions WHERE wallet = ? AND mint = ? ORDER BY id DESC LIMIT 12', a, b);
      if (!rows.length) throw new HttpError(404, 'No decision has been recorded for this token.');
      return { record: unpack(rows[0].body), jobId: rows[0].job_id, history: rows.map(({ body: _b, ...r }) => r), settings: store.settings() };
    }
    if (what === 'messages' && d === live) return { contact: contact(store), ready: await live.mailer.ready(), last: store.get('SELECT subject, sent_at, error, tries FROM outbox ORDER BY created_at DESC LIMIT 1') ?? null };
    if (what === 'activity') return {
      week: week(store),
      score: scoreboard(store, store.wallets().map((w) => w.address)),
      items: store.all('SELECT * FROM activity ORDER BY id DESC LIMIT 200'), jobs: store.all('SELECT * FROM jobs ORDER BY started_at DESC LIMIT 60').map(jobView),
      calls: isPublic || d === demo ? [] : store.all('SELECT * FROM connector_calls ORDER BY id DESC LIMIT 30'),
    };
    if (what === 'proposal' && a) {
      await settle(d).catch(() => {});
      const r = store.get('SELECT id, wallet, mint, status, signature, body, error, created_at, updated_at FROM proposals WHERE id = ?', a);
      if (!r) throw new HttpError(404, 'Not found');
      return { ...r, body: unpack(r.body), dryRun: store.settings().dryRun };
    }
  }
  if (method === 'POST') {
    if (what === 'scan') {
      limit(`scan:${d.name}`, 5000);
      if (store.get("SELECT 1 FROM jobs WHERE status = 'running' AND heartbeat_at > ?", Date.now() - 180_000)) throw new HttpError(409, 'A check is already running.');
      const id = `${d === demo ? 'demo' : 'manual'}:${randomUUID()}`;
      const run = runScan(store, d.providers, { id, trigger: d === demo ? 'demo' : 'manual' });
      if (d === demo) await run;
      return { id };
    }
    if (what === 'speak') {
      const note = store.get('SELECT body FROM notes ORDER BY ts DESC LIMIT 1')?.body;
      if (!note) throw new HttpError(409, 'There is no note to read yet.');
      return speak(d === demo ? `This is a simulated demo. ${note}` : note);
    }
    if (what === 'cost' && d === demo) {
      const { holding, cost } = statedFrom(body, latestHoldings(d));
      return { record: await whatIf(store, d.providers, holding.evidence, cost), saved: false };
    }
    if (what === 'proposal' && !a) {
      if (typeof body.wallet !== 'string' || typeof body.mint !== 'string') throw bad('wallet and mint are required');
      limit(`prepare:${d.name}`, 2000);
      return prepare(d, body.wallet, body.mint);
    }
    if (isPublic) throw new HttpError(403, 'The public demo is read-only.');
    if (what === 'proposal' && a && b === 'submit') { if (typeof body.signed !== 'string') throw bad('signed is required'); return submit(d, a, body.signed); }
    if (what === 'cost') {
      if (body.forget === true) {
        const h = latestHoldings(d).find((x) => x.wallet === body.wallet && x.mint === body.mint);
        if (!h) throw new HttpError(404, 'No decision has been recorded for this token.');
        store.tx(() => { store.stateCost(h.wallet, h.mint, null); store.log('cost', `${h.symbol}: your cost was removed`, 'Axlot goes back to what it can prove, from the next check.', `${h.wallet}/${h.mint}`); });
        return { record: null, saved: true };
      }
      const { holding: h, cost } = statedFrom(body, latestHoldings(d));
      const record = await whatIf(store, d.providers, h.evidence, cost);
      store.tx(() => { store.stateCost(h.wallet, h.mint, cost); store.log('cost', `${h.symbol}: you entered what you paid`, `$${toDecimal(cost.usd, 2)} in total. It is used as your number, not as proof.`, `${h.wallet}/${h.mint}`); });
      return { record, saved: true };
    }
    if (what === 'settings') {
      const s = settingsFrom(body, store.settings());
      store.tx(() => { store.saveSettings(s); store.log('settings', 'Settings changed', s.dryRun ? 'Dry-run mode is on.' : 'Dry-run mode is off. You can sign real transactions.'); });
      return s;
    }
    if (what === 'messages' && d === live && a === 'test') {
      const c = contact(store);
      if (!c) throw bad('Save an address first.');
      limit('message', 30_000);
      await live.mailer.send({ key: `test-${randomUUID()}`, to: c.email, subject: 'A test from Axlot', text: `This is a test, and it worked. Here's your week so far.\n\n${weekText(week(store))}` });
      store.log('message', 'Test message sent', 'It holds your week so far.');
      return { ok: true };
    }
    if (what === 'messages' && d === live) {
      const email = String(body.email ?? '').trim();
      if (email && !isEmail(email)) throw bad("That doesn't look like one email address.");
      store.tx(() => {
        setContact(store, email ? { email, eligible: body.eligible === true, weekly: body.weekly === true } : null);
        store.log('message', email ? 'Messages changed' : 'Messages turned off', email ? `Worth reviewing: ${body.eligible === true ? 'on' : 'off'}. Weekly summary: ${body.weekly === true ? 'on' : 'off'}.` : 'Your address was deleted.');
      });
      return { contact: contact(store) };
    }
    if (what === 'wallets' && d === live) {
      const address = String(body.address ?? '').trim();
      if (!isWalletAddress(address)) throw bad("That isn't a Solana wallet address.");
      if (typeof body.publish === 'boolean') {
        store.tx(() => {
          if (!setPublic(store, address, body.publish)) throw bad('Axlot is not monitoring that wallet.');
          store.log('wallet', body.publish ? 'Public record turned on' : 'Public record turned off', body.publish ? `Checks of ${address} from now on can be seen on the public page.` : 'The public page no longer shows this wallet.');
        });
        return { publicWallet: publicWallet(store)?.address ?? null };
      }
      if (body.name !== undefined) {
        if (!store.renameWallet(address, body.name)) throw bad('Use a name of 1 to 30 characters, for a wallet Axlot is watching.');
        store.log('wallet', 'Wallet renamed', `${address.slice(0, 4)}…${address.slice(-4)}`);
        return { wallets: store.wallets() };
      }
      if (body.remove === true) store.run('UPDATE wallets SET active = 0, public_since = NULL WHERE address = ?', address);
      else {
        if (store.wallets().length >= 3) throw bad('You can monitor up to three wallets.');
        store.run('INSERT INTO wallets (address, label, added_at) VALUES (?, ?, ?) ON CONFLICT (address) DO UPDATE SET active = 1', address, 'Wallet', Date.now());
      }
      store.log('wallet', body.remove === true ? 'Wallet removed' : 'Wallet added', `${address.slice(0, 4)}…${address.slice(-4)}, read-only`);
      return { wallets: store.wallets() };
    }
  }
  throw new HttpError(404, 'Not found');
}

const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const FILES = new Set(['index.html', 'app.js', 'theme.js', 'wallet.js', 'styles.css', 'mark.svg', 'app.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png', 'icon-maskable.png', 'icon-apple.png']);
const HEADERS = {
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; media-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store',
};
createServer(async (req, res) => {
  const send = (code: number, body: string | Buffer, type = 'application/json') => { res.writeHead(code, { ...HEADERS, 'content-type': type }); res.end(body); };
  try {
    const url = new URL(req.url ?? '/', 'http://x');
    const method = req.method ?? 'GET';
    if (url.pathname === '/healthz') {
      live.store.get('SELECT 1');
      return send(200, JSON.stringify({ ok: true, onSprite, lastAutomation: status().automation.lastSuccess }));
    }
    if (url.pathname.startsWith('/api/')) {
      if (method !== 'GET' && method !== 'POST') throw new HttpError(405, 'Method not allowed');
      // Blocks other websites from driving this page through your browser.
      const site = req.headers['sec-fetch-site'];
      if (method === 'POST' && site && site !== 'same-origin') throw new HttpError(403, 'Cross-site requests are not allowed.');
      const r = await api(method, url.pathname.slice(5).split('/').map(decodeURIComponent), req);
      if (Buffer.isBuffer(r)) return send(200, r, 'audio/mpeg');
      return send(200, JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
    }
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    if (!FILES.has(file)) return send(404, 'Not found', 'text/plain');
    return send(200, await readFile(join(import.meta.dirname, '..', 'public', file)), TYPES[extname(file)]!);
  } catch (e) {
    const code = e instanceof HttpError ? e.status : e instanceof Refusal ? 409 : e instanceof URIError ? 400 : 502;
    if (code === 502) console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'request_failed', path: req.url?.split('?')[0], error: (e as Error).message }));
    send(code, JSON.stringify({ error: (e as Error).message }));
  }
}).listen(config.port, config.host, () => console.log(JSON.stringify({ ts: new Date().toISOString(), event: 'listening', port: config.port, surface: config.surface, onSprite })));
