/**
 * Shared Node-only SQLite / migration / DDL helpers for `database/scripts/*.mjs`.
 * Kept inside `database/scripts/` (never imported by `database/lib/` or Cloudflare Workers).
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const DEFAULT_SOURCE = resolve(HERE, '../source/sheet-data.json')
export const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')
export const DEFAULT_D1_SCHEMA = resolve(HERE, '../d1/0001_init.sql')

export const sha256HexSync = (text) => createHash('sha256').update(String(text)).digest('hex')
export const quotedIdent = (name) => `"${String(name).replace(/"/g, '""')}"`

export function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name))
}

export function insertTableRows(db, table, columns, rows) {
  if (!rows || rows.length === 0) return
  const colsSql = columns.map(quotedIdent).join(', ')
  const placeholders = columns.map(() => '?').join(', ')
  const stmt = db.prepare(`INSERT INTO ${quotedIdent(table)} (${colsSql}) VALUES (${placeholders})`)
  for (const row of rows) {
    stmt.run(...columns.map((col) => row[col] ?? null))
  }
}

/**
 * Extract named `CREATE TABLE` / `CREATE [UNIQUE] INDEX` / `CREATE VIEW`
 * statements directly from `database/d1/0001_init.sql` (single DDL source of truth).
 */
export function extractInitStatements(names, schemaPath = DEFAULT_D1_SCHEMA) {
  const sql = readFileSync(schemaPath, 'utf8')
  const wanted = new Set(names)
  const matched = new Set()
  const stmts = []
  const re = /CREATE\s+(?:TABLE|UNIQUE\s+INDEX|INDEX|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([a-zA-Z0-9_]+)[\s\S]*?;/g
  for (const match of sql.matchAll(re)) {
    if (wanted.has(match[1])) {
      matched.add(match[1])
      stmts.push(match[0].trim())
    }
  }
  const missing = [...wanted].filter((name) => !matched.has(name))
  if (missing.length > 0) {
    throw new Error(`在 ${schemaPath} 中未找到以下 DDL 对象：${missing.join(', ')}`)
  }
  return stmts
}

export function extractViewDefinition(viewName = 'shop_stats', schemaPath = DEFAULT_D1_SCHEMA) {
  const schema = readFileSync(schemaPath, 'utf8')
  const re = new RegExp(`CREATE VIEW(?:\\s+IF\\s+NOT\\s+EXISTS)?\\s+${viewName}[\\s\\S]*?;(?:\\r?\\n|$)`)
  const match = schema.match(re)
  if (!match) throw new Error(`找不到 ${viewName} 视图定义`)
  return match[0].trimEnd().replace(/;$/, '')
}

/** Atomically increment `app_meta.catalog_version` inside the caller's transaction. */
export function bumpCatalogVersion(db) {
  db.exec(`
    INSERT INTO app_meta(key, value) VALUES ('catalog_version', '1')
    ON CONFLICT(key) DO UPDATE SET
      value = CAST(COALESCE(CAST(NULLIF(value, '') AS INTEGER), 0) + 1 AS TEXT)
  `)
}

/** Parse standard `[--db <path> | <path>] [--no-backup]` migration CLI arguments. */
export function parseMigrationCliArgs(argv) {
  const flagDb = parseFlag(argv, '--db', undefined)
  const positionalDb = argv.find((token) => !token.startsWith('--'))
  return {
    dbPath: flagDb ?? positionalDb ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB,
    backup: !hasFlag(argv, '--no-backup'),
  }
}

/** Shared idempotent additive migration runner with pre-write backup & integrity check. */
export function runAdditiveMigration({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir, requiredTables, ddlNames }) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let complete = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    complete = requiredTables.every((name) => tables.has(name))
  } finally {
    db.close()
  }
  if (complete) return { changed: false, backup: null }

  const ddl = extractInitStatements(ddlNames).join('\n')
  const backupPath = backup ? backupDatabase({ dbPath: resolved, backupDir }).path : null
  db = new DatabaseSync(resolved)
  let inTx = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    inTx = true
    db.exec(ddl)
    db.exec('COMMIT')
    inTx = false
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`迁移后完整性检查失败：${integrity}`)
  } catch (error) {
    if (inTx) { try { db.exec('ROLLBACK') } catch { /* ignore */ } }
    throw error
  } finally {
    db.close()
  }
  return { changed: true, backup: backupPath }
}
