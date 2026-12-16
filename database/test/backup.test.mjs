import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../scripts/build-v2.mjs'
import { backupDatabase } from '../scripts/backup-db.mjs'
import { createCommunityStore } from '../../backend/src/community.mjs'

const sourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))

test('backups are consistent, include community data, and pruning keeps recent files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-backup-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const backupDir = join(dir, 'backups')
  try {
    buildV2Database({ sourcePath, dbPath })
    const store = createCommunityStore(dbPath)
    try {
      store.createUserWithCode({ displayName: '管理员', role: 'admin', label: '备份测试' })
    } finally {
      store.close()
    }

    const runtime = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(runtime.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    runtime.close()

    const first = backupDatabase({ dbPath, backupDir, keepDays: 30 })
    assert.ok(existsSync(first.path))
    const backup = new DatabaseSync(first.path, { readOnly: true })
    assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1)
    assert.equal(backup.prepare("SELECT COUNT(*) AS n FROM shops WHERE origin = 'sheet'").get().n, 288)
    backup.close()

    // Old matching backup files are pruned; unrelated files are left alone.
    const oldBackup = join(backupDir, 'szms-20200101T000000Z.sqlite')
    writeFileSync(oldBackup, 'old')
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    utimesSync(oldBackup, oldDate, oldDate)
    const unrelated = join(backupDir, 'do-not-delete.txt')
    writeFileSync(unrelated, 'keep')
    const second = backupDatabase({ dbPath, backupDir, keepDays: 30 })
    assert.ok(existsSync(second.path))
    assert.equal(existsSync(oldBackup), false)
    assert.equal(existsSync(unrelated), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('server can schedule automatic backups', async () => {
  const { readdirSync } = await import('node:fs')
  const { createServer } = await import('../../backend/src/server.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'szms-auto-backup-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const backupDir = join(dir, 'auto-backups')
  const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))
  buildV2Database({ sourcePath, dbPath })
  const server = createServer({ dbPath, frontendDir, backupDir, backupIntervalMs: 50 })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  try {
    const started = Date.now()
    while (Date.now() - started < 2000) {
      if (existsSync(backupDir) && readdirSync(backupDir).some((name) => name.endsWith('.sqlite'))) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    assert.fail('automatic backup did not appear')
  } finally {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
