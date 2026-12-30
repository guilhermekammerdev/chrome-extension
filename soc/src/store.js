import { DatabaseSync } from 'node:sqlite';

const DAY = 86_400_000;
export const ALERT_STATUS = ['open', 'investigating', 'closed'];

export class Store {
  constructor(file) {
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS alerts (
        id INTEGER PRIMARY KEY, rule TEXT NOT NULL, severity TEXT NOT NULL, title TEXT NOT NULL,
        actor TEXT NOT NULL, evidence TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 1,
        first INTEGER NOT NULL, last INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'open', note TEXT NOT NULL DEFAULT '');
      CREATE INDEX IF NOT EXISTS alerts_key ON alerts (rule, actor, last);
      CREATE INDEX IF NOT EXISTS alerts_status ON alerts (status, last);
      CREATE TABLE IF NOT EXISTS blocks (
        id INTEGER PRIMARY KEY, actor TEXT NOT NULL, reason TEXT NOT NULL, source TEXT NOT NULL,
        created INTEGER NOT NULL, expires INTEGER NOT NULL,
        state TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS blocks_state ON blocks (state, expires);
      CREATE INDEX IF NOT EXISTS blocks_actor ON blocks (actor, created);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, time INTEGER NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, stamp TEXT NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    this.cache = new Map();
  }

  #q(sql) {
    let s = this.cache.get(sql);
    if (!s) this.cache.set(sql, s = this.db.prepare(sql));
    return s;
  }

  get(key, fallback = null) {
    const row = this.#q('SELECT value FROM kv WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : fallback;
  }

  set(key, value) {
    this.#q('INSERT INTO kv VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Agrupa repetições da mesma regra e origem enquanto o alerta não for encerrado (até 24 h). */
  addAlert(f) {
    const same = this.#q("SELECT id FROM alerts WHERE rule = ? AND actor = ? AND status <> 'closed' AND last > ? ORDER BY last DESC LIMIT 1")
      .get(f.rule, f.actor, f.time - DAY);
    if (same) {
      this.#q('UPDATE alerts SET count = count + 1, last = max(last, ?), evidence = ? WHERE id = ?').run(f.time, f.evidence, same.id);
      return { id: same.id, isNew: false };
    }
    const r = this.#q('INSERT INTO alerts (rule, severity, title, actor, evidence, first, last) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(f.rule, f.severity, f.title, f.actor, f.evidence, f.time, f.time);
    return { id: Number(r.lastInsertRowid), isNew: true };
  }

  alerts(status) {
    return status
      ? this.#q('SELECT * FROM alerts WHERE status = ? ORDER BY last DESC LIMIT 300').all(status)
      : this.#q('SELECT * FROM alerts ORDER BY last DESC LIMIT 300').all();
  }

  openCounts() {
    const counts = { critical: 0, high: 0, medium: 0 };
    for (const r of this.#q("SELECT severity, count(*) n FROM alerts WHERE status <> 'closed' GROUP BY severity").all()) counts[r.severity] = r.n;
    return counts;
  }

  updateAlert(id, status, note) {
    return this.#q('UPDATE alerts SET status = ?, note = ? WHERE id = ?').run(status, note, id).changes > 0;
  }

  addBlock(b) {
    this.#q('INSERT INTO blocks (actor, reason, source, created, expires, state) VALUES (?, ?, ?, ?, ?, ?)')
      .run(b.actor, b.reason, b.source, b.created, b.expires, b.state);
  }

  currentBlock(actor, now) {
    return this.#q("SELECT * FROM blocks WHERE actor = ? AND state IN ('active', 'simulated') AND expires > ?").get(actor, now);
  }

  priorBlocks(actor, since) {
    return this.#q("SELECT count(*) n FROM blocks WHERE actor = ? AND state <> 'removed' AND created > ?").get(actor, since).n;
  }

  activeBlocks() {
    return this.#q("SELECT * FROM blocks WHERE state = 'active' ORDER BY created DESC").all();
  }

  blocks() {
    return this.#q('SELECT * FROM blocks ORDER BY created DESC LIMIT 300').all();
  }

  expireBlocks(now) {
    return this.#q("UPDATE blocks SET state = 'expired' WHERE state IN ('active', 'simulated') AND expires <= ?").run(now).changes;
  }

  markApplied(ids) {
    for (const id of ids) this.#q('UPDATE blocks SET applied = 1 WHERE id = ?').run(id);
  }

  removeBlock(actor) {
    return this.#q("UPDATE blocks SET state = 'removed' WHERE actor = ? AND state IN ('active', 'simulated')").run(actor).changes;
  }

  /** Encerra registros de um modo de operação anterior. */
  retire(state) {
    return this.#q("UPDATE blocks SET state = 'removed' WHERE state = ?").run(state).changes;
  }

  audit(action, detail) {
    this.#q('INSERT INTO audit (time, action, detail) VALUES (?, ?, ?)').run(Date.now(), action, detail);
  }

  auditLog() {
    return this.#q('SELECT * FROM audit ORDER BY id DESC LIMIT 100').all();
  }

  files(root) {
    // Prefixo comparado em JS: evita curingas de LIKE vindos de nomes de arquivo.
    return new Map(this.#q('SELECT * FROM files').all().filter((f) => f.path.startsWith(root)).map((f) => [f.path, f]));
  }

  putFile(path, stamp, hash) {
    this.#q('INSERT INTO files VALUES (?, ?, ?) ON CONFLICT (path) DO UPDATE SET stamp = excluded.stamp, hash = excluded.hash').run(path, stamp, hash);
  }

  dropFile(path) {
    this.#q('DELETE FROM files WHERE path = ?').run(path);
  }

  purge(now, retentionDays) {
    const limit = now - retentionDays * DAY;
    this.#q('DELETE FROM alerts WHERE last < ?').run(limit);
    this.#q("DELETE FROM blocks WHERE state NOT IN ('active', 'simulated') AND created < ?").run(limit);
    this.#q('DELETE FROM audit WHERE time < ?').run(limit);
  }

  close() { this.db.close(); }
}
