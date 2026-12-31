/**
 * Offline Cloudflare R2 <-> D1 / local SQLite logical JSON backup & restore tool.
 *
 * Uses the shared pure-Web format in `../lib/backup-format.mjs` (25 v2 tables +
 * SHA-256 integrity digest), matching the Worker R2 backup artifact format.
 *
 * CLI subcommands:
 *   export  --db <sqlite> --out <backup.json>
 *   verify  --in <backup.json>
 *   to-sql  --in <backup.json> [--out <restore.sql> | --stdout]
 *   restore --in <backup.json> --db <target.sqlite>
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import {
  buildBackupPayload,
  TABLE_COLUMNS,
  TABLE_DELETE_ORDER,
  TABLE_INSERT_ORDER,
  TABLE_ORDER_BY,
  verifyBackupPayload,
} from '../lib/backup-format.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'
import { assertD1StatementSafe, quotedIdent, sqlLiteral } from '../lib/sql-format.mjs'
import { DEFAULT_D1_SCHEMA, DEFAULT_DB } from './_sqlite.mjs'

/**
 * Export all 25 v2 tables from a local SQLite database into the shared R2
 * logical JSON backup payload.
 * @param {string} dbPath
 * @param {{ source?: 'd1'|'sqlite', createdAt?: string }} [options]
 */
export async function exportSqliteToBackupPayload(dbPath, options = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  const db = new DatabaseSync(resolved, { readOnly: true })
  const tables = {}
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    for (const table of TABLE_INSERT_ORDER) {
      const columns = TABLE_COLUMNS[table]
      const colSql = columns.map(quotedIdent).join(', ')
      const rows = db.prepare(
        `SELECT ${colSql} FROM ${quotedIdent(table)} ORDER BY ${TABLE_ORDER_BY[table]}`,
      ).all()
      tables[table] = rows.map((row) => ({ ...row }))
    }
  } finally {
    db.close()
  }

  return buildBackupPayload({
    tables,
    source: options.source ?? 'sqlite',
    createdAt: options.createdAt,
  })
}

/**
 * Convert a verified R2 logical JSON backup payload into D1-compatible full
 * restore SQL (no BEGIN/COMMIT/PRAGMA/sqlite_sequence, every statement < 80 KB,
 * FK-safe delete & insert ordering including 2-pass `shops.merged_into` handling).
 * @param {any} payload
 */
export async function backupPayloadToD1Sql(payload) {
  const check = await verifyBackupPayload(payload)
  if (!check.ok) {
    throw new Error(`备份校验失败：${check.errors.join('；')}`)
  }

  const statements = []
  const push = (sql) => statements.push(assertD1StatementSafe(sql))

  // 1. Delete existing rows in FK-safe reverse order. Clear self-referential
  //    `shops.merged_into` first so deleting `shops` never trips FKs.
  for (const table of TABLE_DELETE_ORDER) {
    if (table === 'shops') {
      push('UPDATE "shops" SET "status" = \'hidden\', "merged_into" = NULL WHERE "status" = \'merged\';')
    }
    push(`DELETE FROM ${quotedIdent(table)};`)
  }

  // 2. Insert rows in FK-safe dependency order. For `shops`, insert merged rows
  //    first with temporary `status = 'hidden', merged_into = NULL` (satisfying
  //    both CHECK and always-on FK constraints), then restore merged links in pass 2.
  const mergedShops = []
  for (const table of TABLE_INSERT_ORDER) {
    const columns = TABLE_COLUMNS[table]
    const colsSql = columns.map(quotedIdent).join(', ')
    const rows = payload.tables[table] ?? []

    for (const row of rows) {
      let effectiveRow = row
      if (table === 'shops' && row.status === 'merged' && row.merged_into) {
        mergedShops.push({ id: row.id, merged_into: row.merged_into })
        effectiveRow = { ...row, status: 'hidden', merged_into: null }
      }
      const valsSql = columns.map((col) => sqlLiteral(effectiveRow[col])).join(', ')
      push(`INSERT INTO ${quotedIdent(table)} (${colsSql}) VALUES (${valsSql});`)
    }

    if (table === 'shops' && mergedShops.length > 0) {
      for (const item of mergedShops) {
        push(
          `UPDATE "shops" SET "status" = 'merged', "merged_into" = ${sqlLiteral(item.merged_into)} `
          + `WHERE "id" = ${sqlLiteral(item.id)};`,
        )
      }
    }
  }

  const header = [
    '-- szms Cloudflare D1 logical restore SQL (25 tables)',
    `-- backup_created_at: ${payload.createdAt}`,
    `-- tables_sha256: ${payload.integrity.tablesSha256}`,
    '-- WARNING: Replaces all data in the target D1 database. Apply only to an empty or intended restore target.',
  ]
  return {
    sql: `${header.join('\n')}\n${statements.join('\n')}\n`,
    statements,
    statementCount: statements.length,
    counts: check.counts,
    tablesSha256: check.tablesSha256,
  }
}

/**
 * Restore a verified R2 logical JSON backup payload into a local SQLite database.
 * Atomically builds a verified shadow DB first, checks integrity + foreign keys,
 * then renames into `dbPath`.
 */
export async function restoreBackupToSqlite(payload, dbPath, options = {}) {
  const { statements, counts, tablesSha256 } = await backupPayloadToD1Sql(payload)
  const resolvedDb = resolve(dbPath)
  const schemaPath = resolve(options.schemaPath ?? DEFAULT_D1_SCHEMA)
  mkdirSync(dirname(resolvedDb), { recursive: true })

  const stagingDir = mkdtempSync(join(dirname(resolvedDb), '.szms-restore-'))
  const shadowPath = join(stagingDir, 'restored.sqlite')
  let db = null
  let inTransaction = false
  try {
    db = new DatabaseSync(shadowPath)
    db.exec('PRAGMA journal_mode = WAL')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(readFileSync(schemaPath, 'utf8'))
    db.exec('BEGIN IMMEDIATE')
    inTransaction = true
    for (const stmt of statements) {
      db.exec(stmt)
    }
    db.exec('COMMIT')
    inTransaction = false

    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`恢复后完整性检查失败：${integrity}`)
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all()
    if (fkViolations.length > 0) {
      throw new Error(`恢复后外键校验失败：${JSON.stringify(fkViolations.slice(0, 3))}`)
    }
    db.close()
    db = null

    rmSync(`${resolvedDb}-wal`, { force: true })
    rmSync(`${resolvedDb}-shm`, { force: true })
    renameSync(shadowPath, resolvedDb)

    return { dbPath: resolvedDb, counts, tablesSha256 }
  } catch (error) {
    if (inTransaction) {
      try { db?.exec('ROLLBACK') } catch { /* ignore */ }
    }
    throw error
  } finally {
    try { db?.close() } catch { /* ignore */ }
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const command = argv[0]
  const rest = argv.slice(1)

  if (command === 'export') {
    const dbPath = parseFlag(rest, '--db', process.env.SZMS_DB_PATH ?? DEFAULT_DB)
    const outPath = parseFlag(rest, '--out', null)
    const payload = await exportSqliteToBackupPayload(dbPath)
    const json = `${JSON.stringify(payload, null, 2)}\n`
    if (outPath) {
      const resolvedOut = resolve(outPath)
      mkdirSync(dirname(resolvedOut), { recursive: true })
      writeFileSync(resolvedOut, json, 'utf8')
      console.log(`已导出逻辑 JSON 备份：${resolvedOut}`)
      console.log(`  tablesSha256=${payload.integrity.tablesSha256}`)
    } else {
      process.stdout.write(json)
    }
  } else if (command === 'verify') {
    const inPath = parseFlag(rest, '--in', null)
    if (!inPath) throw new Error('verify 需要 --in <backup.json>')
    const payload = JSON.parse(readFileSync(resolve(inPath), 'utf8'))
    const result = await verifyBackupPayload(payload)
    if (!result.ok) {
      console.error('备份校验失败：')
      for (const err of result.errors) console.error(`  - ${err}`)
      process.exitCode = 1
    } else {
      console.log('备份校验通过')
      console.log(`  tablesSha256=${result.tablesSha256}`)
      console.log(`  shops=${result.counts.shops} recommendations=${result.counts.recommendations} reports=${result.counts.reports} users=${result.counts.users} rec_votes=${result.counts.recommendation_votes} guest_votes=${result.counts.guest_recommendation_votes} checkins=${result.counts.shop_checkins} reviews=${result.counts.shop_reviews}`)
    }
  } else if (command === 'to-sql') {
    const inPath = parseFlag(rest, '--in', null)
    if (!inPath) throw new Error('to-sql 需要 --in <backup.json>')
    const toStdout = hasFlag(rest, '--stdout')
    const outPath = toStdout ? null : parseFlag(rest, '--out', null)
    const payload = JSON.parse(readFileSync(resolve(inPath), 'utf8'))
    const result = await backupPayloadToD1Sql(payload)
    if (outPath) {
      const resolvedOut = resolve(outPath)
      mkdirSync(dirname(resolvedOut), { recursive: true })
      writeFileSync(resolvedOut, result.sql, 'utf8')
      console.log(`已生成 D1 恢复 SQL：${resolvedOut}（${result.statementCount} 条语句）`)
    } else {
      process.stdout.write(result.sql)
    }
  } else if (command === 'restore') {
    const inPath = parseFlag(rest, '--in', null)
    const dbPath = parseFlag(rest, '--db', null)
    if (!inPath || !dbPath) throw new Error('restore 需要 --in <backup.json> --db <target.sqlite>')
    const payload = JSON.parse(readFileSync(resolve(inPath), 'utf8'))
    const result = await restoreBackupToSqlite(payload, dbPath)
    console.log(`已从逻辑备份恢复本地 SQLite：${result.dbPath}`)
    console.log(`  tablesSha256=${result.tablesSha256}`)
  } else {
    console.error('用法：node database/scripts/d1-backup.mjs <export|verify|to-sql|restore> ...')
    process.exitCode = 1
  }
}
