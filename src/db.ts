import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_SETTINGS } from './core/types.ts';
import type { NormTx, Settings, StatedCost, UsdQuote } from './core/types.ts';

const MIGRATIONS = [`
CREATE TABLE wallets (address TEXT PRIMARY KEY, label TEXT NOT NULL, added_at INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1);
CREATE TABLE cursors (wallet TEXT NOT NULL, address TEXT NOT NULL, newest TEXT, oldest TEXT, complete INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (wallet, address));
CREATE TABLE signatures (wallet TEXT NOT NULL, signature TEXT NOT NULL, slot INTEGER NOT NULL, tx TEXT, PRIMARY KEY (wallet, signature));
CREATE TABLE history_prices (mint TEXT NOT NULL, minute INTEGER NOT NULL, quote TEXT NOT NULL, PRIMARY KEY (mint, minute));
CREATE TABLE tokens (mint TEXT PRIMARY KEY, symbol TEXT, name TEXT);
CREATE TABLE jobs (id TEXT PRIMARY KEY, trigger TEXT NOT NULL, status TEXT NOT NULL, attempt INTEGER NOT NULL, due_at INTEGER, started_at INTEGER NOT NULL, heartbeat_at INTEGER NOT NULL, finished_at INTEGER, summary TEXT, error TEXT, missed INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX one_running_job ON jobs (status) WHERE status = 'running';
CREATE TABLE decisions (id INTEGER PRIMARY KEY, job_id TEXT NOT NULL REFERENCES jobs(id), wallet TEXT NOT NULL, mint TEXT NOT NULL, verdict TEXT NOT NULL, headline TEXT NOT NULL, body TEXT NOT NULL, decided_at INTEGER NOT NULL, UNIQUE (job_id, wallet, mint));
CREATE TABLE lots (wallet TEXT NOT NULL, mint TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (wallet, mint, id));
CREATE TABLE proposals (id TEXT PRIMARY KEY, wallet TEXT NOT NULL, mint TEXT NOT NULL, status TEXT NOT NULL, message TEXT, body TEXT NOT NULL, signature TEXT, signed_tx TEXT, last_valid_height INTEGER, error TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE UNIQUE INDEX one_in_flight ON proposals (wallet, mint) WHERE status = 'submitted';
CREATE UNIQUE INDEX proposal_signature ON proposals (signature) WHERE signature IS NOT NULL;
CREATE TABLE activity (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, detail TEXT NOT NULL, ref TEXT);
CREATE TABLE notes (job_id TEXT PRIMARY KEY, ts INTEGER NOT NULL, body TEXT NOT NULL);
CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
CREATE TABLE connector_calls (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, via TEXT NOT NULL, path TEXT NOT NULL, status INTEGER, ms INTEGER NOT NULL, error TEXT);
CREATE TABLE boots (id INTEGER PRIMARY KEY, ts INTEGER NOT NULL, process TEXT NOT NULL, boot_id TEXT NOT NULL);
`, `
ALTER TABLE wallets ADD COLUMN public_since INTEGER;
CREATE TABLE refusals (id INTEGER PRIMARY KEY, wallet TEXT NOT NULL, mint TEXT NOT NULL, cause TEXT NOT NULL, opened_at INTEGER NOT NULL, opened_job TEXT NOT NULL, body TEXT NOT NULL, ongoing INTEGER NOT NULL DEFAULT 1, outcome TEXT, closed_at INTEGER, closed_job TEXT, result TEXT);
CREATE UNIQUE INDEX one_open_refusal ON refusals (wallet, mint, cause) WHERE outcome IS NULL;
`, `
CREATE TABLE stated_costs (wallet TEXT NOT NULL, mint TEXT NOT NULL, body TEXT NOT NULL, stated_at INTEGER NOT NULL, PRIMARY KEY (wallet, mint));
CREATE TABLE contact (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL);
CREATE TABLE outbox (key TEXT PRIMARY KEY, kind TEXT NOT NULL, refs TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, sent_at INTEGER, error TEXT);
`];

// BigInts are stored as tagged strings, so amounts survive storage exactly.
export const pack = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x));
export const unpack = (s: string): any => JSON.parse(s, (_k, x) => (typeof x === 'string' && /^-?\d+n$/.test(x) ? BigInt(x.slice(0, -1)) : x));

export class Store {
  db: DatabaseSync; path: string;
  constructor(path: string) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;');
    this.tx(() => {
      const v = Number(this.get('PRAGMA user_version')!.user_version);
      if (v > MIGRATIONS.length) throw new Error('This database was written by a newer version of Axlot');
      for (let i = v; i < MIGRATIONS.length; i++) this.db.exec(MIGRATIONS[i]!);
      this.db.exec(`PRAGMA user_version = ${MIGRATIONS.length}`);
    });
  }
  close() { this.db.close(); }
  get(sql: string, ...p: any[]) { return this.db.prepare(sql).get(...p) as any; }
  all(sql: string, ...p: any[]) { return this.db.prepare(sql).all(...p) as any[]; }
  run(sql: string, ...p: any[]) { return Number(this.db.prepare(sql).run(...p).changes); }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; } catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }

  settings(): Settings {
    const r = this.get('SELECT body FROM settings WHERE id = 1');
    return { ...DEFAULT_SETTINGS, ...(r ? JSON.parse(r.body) : {}) };
  }
  saveSettings(s: Settings) { this.run('INSERT INTO settings VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body', JSON.stringify(s)); }
  log(kind: string, title: string, detail: string, ref: string | null = null, ts = Date.now()) {
    this.run('INSERT INTO activity (ts, kind, title, detail, ref) VALUES (?, ?, ?, ?, ?)', ts, kind, title, detail, ref);
  }
  wallets(): { address: string; label: string; addedAt: number }[] { return this.all('SELECT address, label, added_at AS addedAt FROM wallets WHERE active = 1 ORDER BY added_at'); }
  /** Transactions still to be read, for wallets being watched now. */
  unread(): number { return Number(this.get('SELECT COUNT(*) n FROM signatures WHERE tx IS NULL AND wallet IN (SELECT address FROM wallets WHERE active = 1)').n); }
  /** Names are private notes for the owner. Returns false if the name is unusable or the wallet isn't watched. */
  renameWallet(address: string, name: unknown): boolean {
    const label = typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim() : '';
    if (!label || [...label].length > 30 || !this.get('SELECT 1 FROM wallets WHERE active = 1 AND address = ?', address)) return false;
    this.run('UPDATE wallets SET label = ? WHERE address = ?', label, address);
    return true;
  }
  /** What the owner says they paid. Only ever set by the owner, on the private page. */
  statedCost(wallet: string, mint: string): StatedCost | null {
    const r = this.get('SELECT body FROM stated_costs WHERE wallet = ? AND mint = ?', wallet, mint);
    return r ? unpack(r.body) : null;
  }
  stateCost(wallet: string, mint: string, cost: StatedCost | null) {
    if (cost) this.run('INSERT OR REPLACE INTO stated_costs VALUES (?, ?, ?, ?)', wallet, mint, pack(cost), Date.now());
    else this.run('DELETE FROM stated_costs WHERE wallet = ? AND mint = ?', wallet, mint);
  }
  transactions(wallet: string): NormTx[] { return this.all('SELECT tx FROM signatures WHERE wallet = ? AND tx IS NOT NULL ORDER BY slot', wallet).map((r) => unpack(r.tx)); }
  historyPrice(mint: string, minute: number): UsdQuote | null {
    const r = this.get('SELECT quote FROM history_prices WHERE mint = ? AND minute = ?', mint, minute);
    return r ? unpack(r.quote) : null;
  }
  /** True once a price was looked up, even if there was nothing dependable to find. */
  hasHistoryPrice(mint: string, minute: number): boolean { return !!this.get('SELECT 1 FROM history_prices WHERE mint = ? AND minute = ?', mint, minute); }
  recordCall(c: { ts: number; via: string; path: string; status: number | null; ms: number; error: string | null }) {
    this.run('INSERT INTO connector_calls (ts, via, path, status, ms, error) VALUES (?, ?, ?, ?, ?, ?)', c.ts, c.via, c.path, c.status, c.ms, c.error);
    this.run('DELETE FROM connector_calls WHERE id <= (SELECT MAX(id) FROM connector_calls) - 1000');
  }
  backup(now = Date.now()): string {
    const dir = join(dirname(this.path), 'backups');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `axlot-${new Date(now).toISOString().replace(/[:.]/g, '-')}.db`);
    this.db.prepare('VACUUM INTO ?').run(file);
    const files = readdirSync(dir).filter((f) => /^axlot-.*\.db$/.test(f)).sort();
    for (const f of files.slice(0, -7)) rmSync(join(dir, f));
    return file;
  }
}
