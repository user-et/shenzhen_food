/**
 * Add the binary 夯/拉 vote value and the site_dislike_count view field.
 * Idempotent: safe to run on an already migrated runtime database.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')
const SCHEMA_PATH = resolve(HERE, '../schema-v2.sql')

function viewDefinition() {
  const schema = readFileSync(SCHEMA_PATH, 'utf8')
  const match = schema.match(/CREATE VIEW shop_stats[\s\S]*?;\n/)
  if (!match) throw new Error('找不到 shop_stats 视图定义')
  return match[0].trimEnd().replace(/;$/, '')
}

export function migrateVotes({ dbPath = DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let hasValue = false
  let hasDislikeColumn = false
  try {
    const columns = db.prepare('PRAGMA table_info(votes)').all()
    hasValue = columns.some((column) => column.name === 'value')
    const view = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'shop_stats'").get()
    hasDislikeColumn = Boolean(view?.sql?.includes('site_dislike_count'))
  } finally {
    db.close()
  }

  if (hasValue && hasDislikeColumn) return { changed: false, backup: null }

  let backupPath = null
  if (backup) {
    backupPath = backupDatabase({ dbPath: resolved, backupDir }).path
  }

  db = new DatabaseSync(resolved)
  try {
    db.exec('BEGIN IMMEDIATE')
    if (!hasValue) {
      db.exec('ALTER TABLE votes ADD COLUMN value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1))')
    }
    if (!hasDislikeColumn) {
      db.exec('DROP VIEW IF EXISTS shop_stats')
      db.exec(viewDefinition())
    }
    db.exec('COMMIT')
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`迁移后完整性检查失败：${integrity}`)
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* no active transaction */ }
    throw error
  } finally {
    db.close()
  }
  return { changed: true, backup: backupPath }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const result = migrateVotes({ dbPath: process.argv[2] })
    console.log(result.changed ? `votes 迁移完成；备份：${result.backup}` : 'votes 已是新结构，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
