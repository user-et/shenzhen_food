/**
 * Build the v2 runtime database directly from the source snapshot using
 * `normalizeSheetSnapshotSync` (`database/lib/sheet-normalize.mjs`) and the
 * single schema source of truth (`database/d1/0001_init.sql`).
 *
 * Refuses to overwrite a database that already contains community, user-origin,
 * or guest interaction data (fail-closed on lock or I/O errors).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { TABLE_COLUMNS } from '../lib/backup-format.mjs'
import { normalizeSheetSnapshotSync } from '../lib/sheet-normalize.mjs'
import {
  DEFAULT_D1_SCHEMA,
  DEFAULT_DB,
  DEFAULT_SOURCE,
  insertTableRows,
  sha256HexSync,
} from './_sqlite.mjs'

const COMMUNITY_TABLES = [
  'users', 'invite_codes', 'auth_identities', 'oauth_states', 'sessions',
  'submissions', 'recommendation_votes', 'guest_recommendation_votes',
  'legacy_shop_votes', 'votes', 'guest_votes', 'shop_checkins', 'shop_reviews',
  'source_commenter_accounts', 'source_reviews', 'moderation_log',
]

/**
 * Fail-closed check for existing community, user-origin, or guest interaction
 * data. Only empty or provably non-SQLite files are treated as replaceable;
 * lock conflicts (`SQLITE_BUSY`) and I/O errors are rethrown so a live DB is
 * never silently destroyed.
 */
export function hasCommunityData(dbPath) {
  if (!existsSync(dbPath) || statSync(dbPath).size === 0) return false
  let db
  let inTx = false
  try {
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA busy_timeout = 5000')
    // Acquire a write lock so WAL-mode concurrent writers trigger SQLITE_BUSY
    // instead of letting a read-only snapshot miss uncommitted community writes.
    db.exec('BEGIN IMMEDIATE')
    inTx = true
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    )
    for (const table of COMMUNITY_TABLES) {
      if (tables.has(table) && db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() !== undefined) return true
    }
    for (const table of ['shops', 'recommendations', 'reports']) {
      if (!tables.has(table)) continue
      const cols = db.prepare(`PRAGMA table_info("${table}")`).all().map((col) => col.name)
      if (!cols.includes('origin')) continue
      if (db.prepare(`SELECT 1 FROM "${table}" WHERE origin IN ('user', 'admin') LIMIT 1`).get() !== undefined) return true
    }
    return false
  } catch (error) {
    const message = String(error?.message ?? '')
    const code = String(error?.errcode ?? error?.code ?? '')
    if (/file is not a database|not a database/i.test(message) || code === '26' || code === 'SQLITE_NOTADB') {
      return false
    }
    throw new Error(`无法检查目标数据库是否包含社区数据（已拒绝覆盖以保护数据）：${message}`, { cause: error })
  } finally {
    if (inTx) { try { db?.exec('ROLLBACK') } catch { /* ignore */ } }
    try { db?.close() } catch { /* ignore */ }
  }
}

/**
 * @param {{sourcePath?: string, schemaPath?: string, dbPath?: string, allowMissingTabs?: boolean}} options
 */
export function buildV2Database(options = {}) {
  const sourcePath = resolve(options.sourcePath ?? DEFAULT_SOURCE)
  const schemaPath = resolve(options.schemaPath ?? DEFAULT_D1_SCHEMA)
  const dbPath = resolve(options.dbPath ?? DEFAULT_DB)

  if (!existsSync(sourcePath)) {
    throw new Error(`找不到源快照文件：${sourcePath}。请先运行 pnpm fetch:sheet 拉取快照或传入有效的 sourcePath。`)
  }
  if (hasCommunityData(dbPath)) {
    throw new Error(
      '目标数据库已经包含用户/社区数据，不能用 build-v2 整库重建；请改用 pnpm sync:db（database/scripts/import-source.mjs）执行增量同步。',
    )
  }

  const rawSource = JSON.parse(readFileSync(sourcePath, 'utf8'))
  const normalized = normalizeSheetSnapshotSync(rawSource, {
    allowMissingTabs: options.allowMissingTabs,
    sha256Hex: sha256HexSync,
  })
  const schemaSql = readFileSync(schemaPath, 'utf8')

  mkdirSync(dirname(dbPath), { recursive: true })
  const stagingDir = mkdtempSync(join(dirname(dbPath), '.szms-v2-build-'))
  const shadowPath = join(stagingDir, 'v2.sqlite')
  let shadow = null
  let inTransaction = false

  try {
    shadow = new DatabaseSync(shadowPath)
    shadow.exec('PRAGMA journal_mode = WAL')
    shadow.exec('PRAGMA foreign_keys = ON')
    shadow.exec(schemaSql)
    shadow.exec('BEGIN IMMEDIATE')
    inTransaction = true

    const tableData = [
      ['app_meta', normalized.appMeta],
      ['categories', normalized.categories],
      ['districts', normalized.districts],
      ['source_tabs', normalized.sourceTabs],
      ['tips', normalized.tips],
      ['actions', normalized.actions],
      ['likes_entries', normalized.likesEntries],
      ['about_notes', normalized.aboutNotes],
      ['shops', normalized.shops],
      ['recommendations', normalized.recommendations],
      ['reports', normalized.reports],
    ]
    for (const [table, rows] of tableData) {
      insertTableRows(shadow, table, TABLE_COLUMNS[table], rows)
    }

    shadow.exec('COMMIT')
    inTransaction = false
    shadow.close()
    shadow = null

    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
    renameSync(shadowPath, dbPath)

    return {
      shops: normalized.counts.shops,
      totalShops: normalized.counts.totalShops,
      aliasStubShops: normalized.counts.aliasStubShops,
      recommendations: normalized.counts.recommendations,
      reports: normalized.counts.reports,
      blackOnlyShops: normalized.counts.blackOnlyShops,
      brandShops: normalized.counts.brandShops,
      contentHash: normalized.contentHash,
    }
  } catch (error) {
    if (inTransaction) { try { shadow?.exec('ROLLBACK') } catch { /* ignore */ } }
    throw error
  } finally {
    try { shadow?.close() } catch { /* ignore */ }
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = buildV2Database()
  console.log('已构建 v2 数据库：')
  console.log(`  shops=${result.shops} (active, brand=${result.brandShops}, blackOnly=${result.blackOnlyShops}, mergedAlias=${result.aliasStubShops})`)
  console.log(`  recommendations=${result.recommendations} reports=${result.reports}`)
  console.log(`  contentHash=${result.contentHash}`)
  console.log(`  file=${DEFAULT_DB}`)
}
