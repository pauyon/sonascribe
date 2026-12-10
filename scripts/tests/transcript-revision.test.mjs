import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { MIGRATIONS } from '../../src/main/db/migrations.ts'

test('upgrade adds monotonic revisions to an existing transcript', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    for (const migration of MIGRATIONS.filter((m) => m.version <= 14)) db.exec(migration.sql)
    db.prepare("INSERT INTO recordings (id, title, created_at, source) VALUES (?, ?, ?, ?)")
      .run('recording', 'Fixture', 0, 'recorded')
    db.prepare('INSERT INTO utterances (id, recording_id, start_ms, end_ms, text) VALUES (?, ?, ?, ?, ?)')
      .run('line', 'recording', 0, 100, 'First')
    db.exec(MIGRATIONS.find((m) => m.version === 15).sql)
    const revision = () => db.prepare('SELECT revision FROM transcript_revisions WHERE recording_id = ?')
      .get('recording')?.revision
    assert.equal(revision(), 0)
    db.prepare('UPDATE utterances SET text = ? WHERE id = ?').run('Second', 'line')
    assert.equal(revision(), 1)
    db.prepare('DELETE FROM utterances WHERE id = ?').run('line')
    assert.equal(revision(), 2)
    db.prepare('DELETE FROM recordings WHERE id = ?').run('recording')
    assert.equal(revision(), undefined)
  } finally {
    db.close()
  }
})
