import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { actionSchema, incidentSchema, observationSchema, runSchema, type Action, type Incident, type Observation, type Run } from '../workflow/records.js'

export class History {
  readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS observations (id TEXT PRIMARY KEY, run_id TEXT NOT NULL, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS incidents (fingerprint TEXT NOT NULL, run_id TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (fingerprint, run_id));
      CREATE TABLE IF NOT EXISTS actions (id TEXT PRIMARY KEY, body TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS action_runs (id TEXT NOT NULL, run_id TEXT NOT NULL, PRIMARY KEY (id, run_id));
      CREATE TABLE IF NOT EXISTS checkpoints (run_id TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (run_id, name));
      CREATE TABLE IF NOT EXISTS decisions (run_id TEXT NOT NULL, body TEXT NOT NULL);
    `)
  }

  close() { this.db.close() }

  saveRun(run: Run) {
    this.db.prepare('INSERT OR REPLACE INTO runs VALUES (?, ?)').run(run.id, JSON.stringify(run))
  }

  run(id: string) {
    const row = this.db.prepare('SELECT body FROM runs WHERE id = ?').get(id)
    return row ? runSchema.parse(JSON.parse(String(row.body))) : undefined
  }

  runs(limit = 100) {
    return this.db.prepare('SELECT body FROM runs ORDER BY rowid DESC LIMIT ?').all(limit)
      .map(row => runSchema.parse(JSON.parse(String(row.body))))
  }

  saveObservation(item: Observation) {
    this.db.prepare('INSERT OR REPLACE INTO observations VALUES (?, ?, ?)').run(item.id, item.runId, JSON.stringify(item))
  }

  observations(runId: string) {
    return this.db.prepare('SELECT body FROM observations WHERE run_id = ? ORDER BY rowid').all(runId)
      .map(row => observationSchema.parse(JSON.parse(String(row.body))))
  }

  saveIncident(item: Incident) {
    this.db.prepare('INSERT OR REPLACE INTO incidents VALUES (?, ?, ?)').run(item.fingerprint, item.runId, JSON.stringify(item))
  }

  incidents(runId: string) {
    return this.db.prepare('SELECT body FROM incidents WHERE run_id = ?').all(runId)
      .map(row => incidentSchema.parse(JSON.parse(String(row.body))))
  }

  propose(action: Action) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT OR IGNORE INTO actions VALUES (?, ?)').run(action.id, JSON.stringify(action))
      this.db.prepare('INSERT OR IGNORE INTO action_runs VALUES (?, ?)').run(action.id, action.runId)
      const stored = this.action(action.id)!
      if (stored.result) {
        this.db.prepare("UPDATE incidents SET body = json_set(body, '$.externalKey', ?) WHERE fingerprint = ? AND run_id = ?")
          .run(stored.result.key, action.fingerprint, action.runId)
      }
      this.db.exec('COMMIT')
      return stored
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  action(id: string) {
    const row = this.db.prepare('SELECT body FROM actions WHERE id = ?').get(id)
    return row ? actionSchema.parse(JSON.parse(String(row.body))) : undefined
  }

  actions(runId: string) {
    return this.db.prepare('SELECT id FROM action_runs WHERE run_id = ?').all(runId).map(row => this.action(String(row.id))!)
  }

  claim(action: Action) {
    const pending = { ...action, status: 'pending' }
    return this.db.prepare("UPDATE actions SET body = ? WHERE id = ? AND json_extract(body, '$.status') = 'proposed'")
      .run(JSON.stringify(pending), action.id).changes === 1
  }

  complete(action: Action, result: NonNullable<Action['result']>) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('UPDATE actions SET body = ? WHERE id = ?').run(JSON.stringify({ ...action, status: 'published', result }), action.id)
      this.db.prepare("UPDATE incidents SET body = json_set(body, '$.externalKey', ?) WHERE fingerprint = ? AND run_id IN (SELECT run_id FROM action_runs WHERE id = ?)")
        .run(result.key, action.fingerprint, action.id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  recordExecution(runId: string, rows: Observation[], execution: unknown, scope: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of rows) this.saveObservation(row)
      this.checkpoint(runId, 'execution', execution)
      this.checkpoint(runId, 'executionScope', scope)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  checkpoint(runId: string, name: string, body: unknown) {
    this.db.prepare('INSERT OR REPLACE INTO checkpoints VALUES (?, ?, ?)').run(runId, name, JSON.stringify(body))
  }

  load(runId: string, name: string): unknown {
    const row = this.db.prepare('SELECT body FROM checkpoints WHERE run_id = ? AND name = ?').get(runId, name)
    return row ? JSON.parse(String(row.body)) as unknown : undefined
  }

  decision(runId: string, body: unknown) {
    this.db.prepare('INSERT INTO decisions VALUES (?, ?)').run(runId, JSON.stringify(body))
  }

  decisions(runId: string): unknown[] {
    return this.db.prepare('SELECT body FROM decisions WHERE run_id = ? ORDER BY rowid').all(runId)
      .map(row => JSON.parse(String(row.body)) as unknown)
  }
}
