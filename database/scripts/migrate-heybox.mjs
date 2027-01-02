/**
 * Extend `auth_identities` CHECK constraints to support Xiaoheihe miniapp
 * identities (`provider IN ('wechat', 'heybox')`, `channel IN ('service_account', 'website_app', 'miniapp')`).
 *
 * Idempotent: creates a pre-migration backup only when a change is needed,
 * rebuilds `auth_identities` only if its CHECK constraints lack `'heybox'`/`'miniapp'`,
 * and preserves all existing rows and indexes.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'
import {
  DEFAULT_DB,
  extractInitStatements,
  parseMigrationCliArgs,
  tableExists,
} from './_sqlite.mjs'

const AUTH_IDENTITY_COLUMNS = [
  'id', 'user_id', 'provider', 'channel', 'app_id', 'openid',
  'unionid', 'nickname', 'avatar_url', 'created_at', 'updated_at', 'last_login_at',
]
const AUTH_IDENTITY_INDEXES = ['idx_auth_identities_user', 'idx_auth_identities_unionid']

function hasHeyboxConstraints(tableSql) {
  if (typeof tableSql !== 'string') return false
  return /provider\s+IN\s*\([^)]*'heybox'/i.test(tableSql)
    && /channel\s+IN\s*\([^)]*'miniapp'/i.test(tableSql)
}

export function migrateHeybox({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let tablePresent = false
  let needsRebuild = false
  let missingIndexes = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    if (!tableExists(db, 'users')) {
      throw new Error(`目标数据库缺少 users 表，不是有效的 v2 运行库：${resolved}`)
    }
    const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auth_identities'").get()
    tablePresent = Boolean(row)
    needsRebuild = tablePresent && !hasHeyboxConstraints(row.sql)
    const indexes = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'auth_identities'")
        .all()
        .map((entry) => entry.name),
    )
    missingIndexes = AUTH_IDENTITY_INDEXES.some((name) => !indexes.has(name))
  } finally {
    db.close()
  }

  if (tablePresent && !needsRebuild && !missingIndexes) {
    return { changed: false, backup: null }
  }

  const backupPath = backup ? backupDatabase({ dbPath: resolved, backupDir }).path : null
  const [tableDdl] = extractInitStatements(['auth_identities'])
  const indexDdls = extractInitStatements(AUTH_IDENTITY_INDEXES).join('\n')

  db = new DatabaseSync(resolved)
  let inTx = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    inTx = true

    if (!tablePresent) {
      db.exec(`${tableDdl}\n${indexDdls}`)
    } else if (needsRebuild) {
      db.exec('DROP TABLE IF EXISTS auth_identities_legacy_heybox')
      db.exec('ALTER TABLE auth_identities RENAME TO auth_identities_legacy_heybox')
      db.exec(tableDdl)
      const cols = AUTH_IDENTITY_COLUMNS.join(', ')
      db.exec(`INSERT INTO auth_identities (${cols}) SELECT ${cols} FROM auth_identities_legacy_heybox`)
      db.exec('DROP TABLE auth_identities_legacy_heybox')
      db.exec(indexDdls)
    } else if (missingIndexes) {
      db.exec(indexDdls)
    }

    db.exec('COMMIT')
    inTx = false

    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`迁移后完整性检查失败：${integrity}`)
    const fkErrors = db.prepare('PRAGMA foreign_key_check').all()
    if (fkErrors.length > 0) throw new Error(`迁移后外键检查失败：${JSON.stringify(fkErrors)}`)
  } catch (error) {
    if (inTx) { try { db.exec('ROLLBACK') } catch { /* ignore */ } }
    throw error
  } finally {
    db.close()
  }
  return { changed: true, backup: backupPath }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const result = migrateHeybox(parseMigrationCliArgs(process.argv.slice(2)))
    console.log(result.changed ? `小黑盒身份表迁移完成；备份：${result.backup ?? '已跳过'}` : 'auth_identities 已支持小黑盒身份，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
