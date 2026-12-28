// One-shot commands. The Sprite Automation runs "scan" and lets the Sprite sleep.
import { randomUUID } from 'node:crypto';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDemo, openLive } from './app.ts';
import { bootId, config, onSprite } from './config.ts';
import { scheduledKey } from './jobs.ts';
import { seedDemo } from './providers/demo.ts';
import { sendWaiting } from './messages.ts';
import { settle } from './proposals.ts';
import { runScan } from './scan.ts';

const out = (o: object) => console.log(JSON.stringify({ ts: new Date().toISOString(), onSprite, ...o }));
const [cmd, ...args] = process.argv.slice(2);

if (cmd === 'scan') {
  const auto = args.includes('--automation');
  const live = openLive();
  live.store.run('INSERT INTO boots (ts, process, boot_id) VALUES (?, ?, ?)', Date.now(), auto ? 'automation' : 'manual', bootId());
  await settle(live).catch((e) => out({ event: 'settle_failed', error: String(e.message) }));
  const r = await runScan(live.store, live.providers, { id: auto ? scheduledKey(Date.now()) : `manual:${randomUUID()}`, trigger: auto ? 'automation' : 'manual' });
  out({ event: 'scan', ...r });
  // Without the connector there is nobody to hand them to, so they wait.
  const mail = (await live.mailer.ready()) ? await sendWaiting(live.store, live.mailer) : { sent: 0, failed: 0 };
  if (mail.sent || mail.failed) out({ event: 'messages', ...mail });
  live.store.run('DELETE FROM decisions WHERE decided_at < ?', Date.now() - 30 * 86_400_000);
  let newest = 0;
  try { for (const f of readdirSync(join(config.dataDir, 'backups'))) newest = Math.max(newest, statSync(join(config.dataDir, 'backups', f)).mtimeMs); } catch { /* none yet */ }
  if (Date.now() - newest > 86_400_000) out({ event: 'backup', file: live.store.backup() });
  live.store.close();
  process.exitCode = r.error ? 1 : 0;
} else if (cmd === 'demo-reset') {
  const d = openDemo();
  d.store.tx(() => { for (const t of ['decisions', 'notes', 'jobs', 'activity', 'proposals', 'lots', 'signatures', 'cursors', 'history_prices', 'settings', 'tokens', 'refusals']) d.store.run(`DELETE FROM ${t}`); });
  seedDemo(d.store);
  out({ event: 'demo', ...(await runScan(d.store, d.providers, { id: `demo:${randomUUID()}`, trigger: 'demo' })) });
} else if (cmd === 'backup') {
  out({ event: 'backup', file: openLive().store.backup() });
} else if (cmd === 'connector-check') {
  const { jupiter } = openLive();
  const { via } = await jupiter.route();
  const p = await jupiter.prices(['So11111111111111111111111111111111111111112'], 0);
  out({ event: 'connector_check', via, solPriceReturned: p.size === 1 });
  process.exitCode = p.size === 1 ? 0 : 1;
} else {
  console.error('Usage: node src/worker.ts scan [--automation] | demo-reset | backup | connector-check');
  process.exitCode = 2;
}
