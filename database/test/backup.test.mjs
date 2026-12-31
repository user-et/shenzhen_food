import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../scripts/build-v2.mjs'
import { backupDatabase } from '../scripts/backup-db.mjs'
import { createCommunityStore } from '../../backend/src/community.mjs'

const fixturePath = fileURLToPath(new URL('./fixtures/minimal-sheet.json', import.meta.url))
const liveSourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))
const activeSourcePath = existsSync(liveSourcePath) ? liveSourcePath : fixturePath

test('backups are consistent, include community & guest data, and pruning keeps recent files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-backup-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const backupDir = join(dir, 'backups')
  try {
    const built = buildV2Database({ sourcePath: activeSourcePath, dbPath })
    const store = createCommunityStore(dbPath)
    try {
      await store.createUserWithCode({ displayName: '管理员', role: 'admin', label: '备份测试' })
    } finally {
      store.close()
    }

    const runtime = new DatabaseSync(dbPath)
    assert.equal(runtime.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    const firstShopId = runtime.prepare("SELECT id FROM shops WHERE origin = 'sheet' AND status = 'active' LIMIT 1").get().id
    const firstRecId = runtime.prepare("SELECT id FROM recommendations WHERE origin = 'sheet' LIMIT 1").get().id
    runtime.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('backup_guest', ?, 1)").run(firstRecId)
    runtime.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:backup_guest', ?, NULL)").run(firstShopId)
    runtime.close()

    const first = backupDatabase({ dbPath, backupDir, keepDays: 30 })
    assert.ok(existsSync(first.path))
    assert.ok(!readdirSync(backupDir).some((name) => name.endsWith('.tmp')), 'no temporary backup files left behind')

    const backup = new DatabaseSync(first.path, { readOnly: true })
    assert.equal(backup.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1)
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM guest_recommendation_votes').get().n, 1)
    assert.equal(backup.prepare('SELECT COUNT(*) AS n FROM shop_checkins').get().n, 1)
    assert.equal(backup.prepare("SELECT COUNT(*) AS n FROM shops WHERE origin = 'sheet'").get().n, built.totalShops)
    backup.close()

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

    assert.throws(() => backupDatabase({ dbPath, backupDir, keepDays: 'abc' }), /非负整数/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backupDatabase cleans up temporary file on failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-backup-fail-'))
  const badDbPath = join(dir, 'corrupt.sqlite')
  const backupDir = join(dir, 'backups')
  try {
    writeFileSync(badDbPath, 'this is not a valid sqlite database')
    assert.throws(() => backupDatabase({ dbPath: badDbPath, backupDir, keepDays: 30 }))
    const leftovers = existsSync(backupDir) ? readdirSync(backupDir) : []
    assert.deepEqual(leftovers, [], 'failed backup must not leave partial .sqlite or .tmp files')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('server can schedule automatic backups', async () => {
  const { createServer } = await import('../../backend/src/server.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'szms-auto-backup-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const backupDir = join(dir, 'auto-backups')
  const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))
  buildV2Database({ sourcePath: fixturePath, dbPath })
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
