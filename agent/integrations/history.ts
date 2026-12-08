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
      CREATE INDEX IF NOT EXISTS observations_run ON observations(run_id);
      CREATE INDEX IF NOT EXISTS decisions_run ON decisions(run_id);
      CREATE TABLE IF NOT EXISTS test_results (
        observation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, check_id TEXT NOT NULL,
        status TEXT NOT NULL, comparable TEXT NOT NULL, attempt INTEGER NOT NULL, duration_ms REAL NOT NULL
      );
      CREATE INDEX IF NOT EXISTS test_results_run ON test_results(run_id);
      CREATE INDEX IF NOT EXISTS test_results_check ON test_results(check_id, comparable);
      CREATE TABLE IF NOT EXISTS history_migrations (name TEXT PRIMARY KEY);
      CREATE TRIGGER IF NOT EXISTS normalize_test_observation AFTER INSERT ON observations
      WHEN json_extract(NEW.body, '$.kind') IN ('test', 'replay') AND json_extract(NEW.body, '$.checkId') NOT LIKE 'eval.%'
      BEGIN
        INSERT OR REPLACE INTO test_results VALUES (
          NEW.id, NEW.run_id, json_extract(NEW.body, '$.checkId'), json_extract(NEW.body, '$.status'),
          json_extract(NEW.body, '$.comparable'), json_extract(NEW.body, '$.attempt'), json_extract(NEW.body, '$.durationMs')
        );
      END;
      INSERT OR IGNORE INTO test_results
        SELECT id, run_id, json_extract(body, '$.checkId'), json_extract(body, '$.status'),
          json_extract(body, '$.comparable'), json_extract(body, '$.attempt'), json_extract(body, '$.durationMs')
        FROM observations
        WHERE json_extract(body, '$.kind') IN ('test', 'replay') AND json_extract(body, '$.checkId') NOT LIKE 'eval.%'
          AND NOT EXISTS (SELECT 1 FROM history_migrations WHERE name = 'test-results-v1');
      INSERT OR IGNORE INTO history_migrations VALUES ('test-results-v1');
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

  flakeScores(run: Run) {
    if (run.head === 'working-tree') return []
    const rows = this.db.prepare(`
      WITH attempts AS (
        SELECT t.check_id, t.status, ROW_NUMBER() OVER (
          PARTITION BY t.check_id ORDER BY json_extract(r.body, '$.started') DESC, t.rowid DESC
        ) AS position
        FROM test_results t JOIN runs r ON r.id = t.run_id
        WHERE t.comparable = ? AND t.status IN ('pass', 'fail')
          AND json_extract(r.body, '$.repository') = ? AND json_extract(r.body, '$.head') = ?
          AND json_extract(r.body, '$.environment') = ? AND json_extract(r.body, '$.partition') = ?
          AND json_extract(r.body, '$.versions.impact') = ?
      )
      SELECT check_id, SUM(status = 'pass') AS passes, SUM(status = 'fail') AS failures
      FROM attempts WHERE position <= 40 GROUP BY check_id
      HAVING COUNT(*) >= 3 AND SUM(status = 'pass') > 0 AND SUM(status = 'fail') > 0
    `).all(run.scenario, run.repository, run.head, run.environment, run.partition, run.versions.impact)
    return rows.map(row => {
      const passes = Number(row.passes)
      const failures = Number(row.failures)
      return { checkId: String(row.check_id), passes, failures, score: 4 * passes * failures / (passes + failures) ** 2 }
    }).sort((a, b) => b.score - a.score)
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
