import type { Store } from './db.ts';

export const TICK_MS = 30 * 60_000;
const STALE_MS = 3 * 60_000, MAX_ATTEMPTS = 3;
export type Claim = { run: true; id: string; attempt: number; missed: number } | { run: false; id: string; reason: string };

/** The idempotency key for a scheduled run is the half-hour it belongs to. */
export const scheduledKey = (now: number) => `auto:${new Date(Math.floor(now / TICK_MS) * TICK_MS).toISOString().slice(0, 16)}Z`;

export function claimJob(store: Store, o: { id: string; trigger: 'automation' | 'manual' | 'demo'; now: number; intervalMinutes: number }): Claim {
  const { id, trigger, now } = o;
  const no = (reason: string): Claim => ({ run: false, id, reason });
  return store.tx((): Claim => {
    // A job whose heartbeat stopped was cut off, by a crash or by the Sprite sleeping.
    for (const j of store.all("SELECT id FROM jobs WHERE status = 'running' AND heartbeat_at < ?", now - STALE_MS)) {
      store.run("UPDATE jobs SET status = 'interrupted', finished_at = ?, error = 'Stopped before finishing' WHERE id = ?", now, j.id);
      store.log('scan_interrupted', 'A check was interrupted', 'It stopped before finishing. Nothing was traded, and the next check picks up from saved progress.', j.id, now);
    }
    const prev = store.get('SELECT * FROM jobs WHERE id = ?', id);
    if (prev?.status === 'completed') return no('This scheduled check already ran');
    if (store.get("SELECT id FROM jobs WHERE status = 'running'")) return no('Another check is running');
    if (prev && prev.attempt >= MAX_ATTEMPTS) return no('This check already failed three times');
    const last = store.get("SELECT due_at FROM jobs WHERE trigger = 'automation' AND status = 'completed' ORDER BY due_at DESC LIMIT 1");
    const due = trigger === 'automation' ? Math.floor(now / TICK_MS) * TICK_MS : null;
    const step = Math.max(o.intervalMinutes * 60_000, TICK_MS);
    if (due !== null && last && due - last.due_at < step) return no('Not due yet at the interval you chose');
    // Many missed runs become one catch-up check, because only current prices matter.
    const missed = due !== null && last ? Math.max(0, Math.floor((due - last.due_at) / step) - 1) : 0;
    const attempt = (prev?.attempt ?? 0) + 1;
    store.run(`INSERT INTO jobs (id, trigger, status, attempt, due_at, started_at, heartbeat_at, missed) VALUES (?, ?, 'running', ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET status = 'running', attempt = excluded.attempt, started_at = excluded.started_at, heartbeat_at = excluded.heartbeat_at, finished_at = NULL, error = NULL`,
      id, trigger, attempt, due, now, now, missed);
    return { run: true, id, attempt, missed };
  });
}
export const heartbeat = (s: Store, id: string, now = Date.now()) => s.run("UPDATE jobs SET heartbeat_at = ? WHERE id = ? AND status = 'running'", now, id);
