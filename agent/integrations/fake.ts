import { DatabaseSync } from 'node:sqlite'
import type { Publisher } from '../workflow/publish.js'
import type { Action, Result } from '../workflow/records.js'

export class FakePublisher implements Publisher {
  private db: DatabaseSync

  constructor(path: string, private interrupt = false) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA busy_timeout = 5000; CREATE TABLE IF NOT EXISTS remote (sequence INTEGER PRIMARY KEY, id TEXT UNIQUE, operation TEXT)')
  }

  close() { this.db.close() }

  count() { return Number(this.db.prepare('SELECT COUNT(*) AS total FROM remote').get()?.total) }

  async find(action: Action): Promise<Result | undefined> {
    const row = this.db.prepare('SELECT sequence FROM remote WHERE id = ?').get(action.id)
    if (!row) return
    const key = action.operation === 'jira' ? `DEMO-${row.sequence}` : `PR-${row.sequence}`
    return { key, url: `https://example.invalid/qa/${key}` }
  }

  async create(action: Action): Promise<Result> {
    this.db.prepare('INSERT OR IGNORE INTO remote (id, operation) VALUES (?, ?)').run(action.id, action.operation)
    if (this.interrupt) {
      this.interrupt = false
      throw new Error('Simulated lost response after the external write')
    }
    return (await this.find(action))!
  }
}
