/**
 * Incrementally import a source snapshot into the running v2 database.
 *
 * Source-derived rows are upserted by their stable ids; source rows that
 * disappear are hidden, never deleted. Community tables (users, invites,
 * sessions, submissions, votes, moderation_log) and user-origin content are
 * not touched. A shadow source-only build is created first and merged in a
 * single transaction.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from './build-v2.mjs'
import { backupDatabase } from './backup-db.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = resolve(HERE, '../source/sheet-data.json')
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')

const SOURCE_TABLES = [
  'app_meta', 'categories', 'districts', 'source_tabs',
  'tips', 'actions', 'likes_entries', 'about_notes',
]

function nowIso() {
  return new Date().toISOString()
}

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

function jsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function quoted(identifier) {
  return `"${String(identifier).replace(/"/g, '""')}"`
}

function insertRow(db, table, row) {
  const columns = Object.keys(row)
  const sql = `INSERT INTO ${quoted(table)} (${columns.map(quoted).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  db.prepare(sql).run(...columns.map((column) => row[column]))
}

function recommendationSearchText(row) {
  return normalizeText([
    row.item || row.dishes || '',
    row.price,
    ...jsonArray(row.notes),
    ...jsonArray(row.good_notes),
    ...jsonArray(row.bad_notes),
    ...jsonArray(row.extra_notes),
  ].filter(Boolean).join(' | '))
}

function syncSource(runtime, shadow) {
  runtime.exec('BEGIN IMMEDIATE')
  try {
    // Reference content is a pure projection of the source snapshot.
    for (const table of SOURCE_TABLES) {
      runtime.exec(`DELETE FROM ${quoted(table)}`)
      const rows = shadow.prepare(`SELECT * FROM ${quoted(table)}`).all()
      for (const row of rows) insertRow(runtime, table, row)
    }

    const stats = { shops: { inserted: 0, updated: 0 }, recommendations: { inserted: 0, updated: 0, hidden: 0 }, reports: { inserted: 0, updated: 0, hidden: 0 } }
    const now = nowIso()

    // Canonical source shops: stable ids, upsert, preserve created_at/origin.
    const shadowShops = shadow.prepare('SELECT * FROM shops').all()
    for (const row of shadowShops) {
      const existing = runtime.prepare('SELECT origin FROM shops WHERE id = ?').get(row.id)
      if (existing && existing.origin !== 'sheet') {
        throw new Error(`源店铺 id 与社区店铺冲突：${row.id}`)
      }
      if (existing) {
        runtime.prepare(`
          UPDATE shops SET
            name = ?, normalized_name = ?, district = ?, address = ?, category = ?,
            scope = ?, brand = ?, search_text = ?, sort_order = ?, status = ?,
            merged_into = ?, updated_at = ?
          WHERE id = ?
        `).run(
          row.name, row.normalized_name, row.district, row.address, row.category,
          row.scope, row.brand, row.search_text, row.sort_order, row.status,
          row.merged_into, now, row.id,
        )
        stats.shops.updated += 1
      } else {
        insertRow(runtime, 'shops', row)
        stats.shops.inserted += 1
      }
    }

    // Source recommendations: upsert; removed source rows become hidden.
    const shadowRecs = shadow.prepare('SELECT * FROM recommendations').all()
    const shadowRecIds = new Set(shadowRecs.map((row) => row.id))
    for (const row of shadowRecs) {
      const existing = runtime.prepare('SELECT origin FROM recommendations WHERE id = ?').get(row.id)
      if (existing && existing.origin !== 'sheet') {
        throw new Error(`源推荐 id 与社区推荐冲突：${row.id}`)
      }
      if (existing) {
        runtime.prepare(`
          UPDATE recommendations SET
            shop_id = ?, recommender_name = ?, source_tab = ?, source_row = ?,
            item = ?, address = ?, dishes = ?, price = ?, notes = ?, good_notes = ?,
            bad_notes = ?, extra_notes = ?, source_feedback_count = ?, source_praise = ?,
            source_criticism = ?, source_likes_sheet = ?, source_likes_log = ?, source_checkins = ?,
            sort_order = ?, raw = ?, status = 'published', updated_at = ?
          WHERE id = ?
        `).run(
          row.shop_id, row.recommender_name, row.source_tab, row.source_row,
          row.item, row.address, row.dishes, row.price, row.notes, row.good_notes,
          row.bad_notes, row.extra_notes, row.source_feedback_count, row.source_praise,
          row.source_criticism, row.source_likes_sheet, row.source_likes_log, row.source_checkins,
          row.sort_order, row.raw, now, row.id,
        )
        stats.recommendations.updated += 1
      } else {
        insertRow(runtime, 'recommendations', row)
        stats.recommendations.inserted += 1
      }
    }
    const hideRec = runtime.prepare("UPDATE recommendations SET status = 'hidden', updated_at = ? WHERE id = ?")
    for (const row of runtime.prepare("SELECT id FROM recommendations WHERE origin = 'sheet' AND status = 'published'").all()) {
      if (!shadowRecIds.has(row.id)) {
        hideRec.run(now, row.id)
        stats.recommendations.hidden += 1
      }
    }

    // Source reports: same upsert-and-hide lifecycle.
    const shadowReports = shadow.prepare('SELECT * FROM reports').all()
    const shadowReportIds = new Set(shadowReports.map((row) => row.id))
    for (const row of shadowReports) {
      const existing = runtime.prepare('SELECT origin FROM reports WHERE id = ?').get(row.id)
      if (existing && existing.origin !== 'sheet') {
        throw new Error(`源避雷 id 与社区避雷冲突：${row.id}`)
      }
      if (existing) {
        runtime.prepare(`
          UPDATE reports SET
            target_kind = ?, shop_id = ?, target_label = ?, target_normalized = ?,
            name = ?, normalized_name = ?, address = ?, avoid_dishes = ?,
            reporter_user_id = ?, reporter_name = ?, image = ?, feedback = ?, extra = ?,
            source_tab = ?, source_row = ?, raw = ?, status = 'published', updated_at = ?
          WHERE id = ?
        `).run(
          row.target_kind, row.shop_id, row.target_label, row.target_normalized,
          row.name, row.normalized_name, row.address, row.avoid_dishes,
          row.reporter_user_id, row.reporter_name, row.image, row.feedback, row.extra,
          row.source_tab, row.source_row, row.raw, now, row.id,
        )
        stats.reports.updated += 1
      } else {
        insertRow(runtime, 'reports', row)
        stats.reports.inserted += 1
      }
    }
    const hideReport = runtime.prepare("UPDATE reports SET status = 'hidden', updated_at = ? WHERE id = ?")
    for (const row of runtime.prepare("SELECT id FROM reports WHERE origin = 'sheet' AND status = 'published'").all()) {
      if (!shadowReportIds.has(row.id)) {
        hideReport.run(now, row.id)
        stats.reports.hidden += 1
      }
    }

    // Keep source-shop search text aligned with the current source, but keep
    // user-origin recommendations searchable by appending their terms again.
    const userRecs = runtime.prepare(`
      SELECT item, dishes, price, notes, good_notes, bad_notes, extra_notes
      FROM recommendations
      WHERE shop_id = ? AND origin = 'user' AND status = 'published'
    `)
    const updateSearch = runtime.prepare('UPDATE shops SET search_text = ? WHERE id = ?')
    for (const row of shadowShops) {
      const extras = userRecs.all(row.id).map(recommendationSearchText).filter(Boolean)
      if (extras.length === 0) continue
      const base = row.search_text || ''
      const merged = [base, ...extras].filter(Boolean).join(' | ')
      updateSearch.run(merged, row.id)
    }

    runtime.exec('COMMIT')
    return stats
  } catch (error) {
    try { runtime.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  }
}

/**
 * @param {{sourcePath?: string, dbPath?: string, backup?: boolean, backupDir?: string, keepDays?: number}} options
 */
export function importSourceDatabase(options = {}) {
  const sourcePath = resolve(options.sourcePath ?? DEFAULT_SOURCE)
  const dbPath = resolve(options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB)
  if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}。首次部署请先运行 pnpm build:db。`)

  let backup = null
  if (options.backup !== false) {
    backup = backupDatabase({
      dbPath,
      backupDir: options.backupDir,
      keepDays: options.keepDays,
    })
  }

  const workDir = mkdtempSync(join(tmpdir(), 'szms-import-'))
  const shadowPath = join(workDir, 'shadow.sqlite')
  let shadow = null
  let runtime = null
  try {
    buildV2Database({ sourcePath, dbPath: shadowPath })
    shadow = new DatabaseSync(shadowPath, { readOnly: true })
    runtime = new DatabaseSync(dbPath)
    runtime.exec('PRAGMA busy_timeout = 10000')
    runtime.exec('PRAGMA journal_mode = WAL')
    runtime.exec('PRAGMA foreign_keys = ON')
    const stats = syncSource(runtime, shadow)
    return { ...stats, backup: backup?.path ?? null }
  } finally {
    try { runtime?.close() } catch { /* ignore */ }
    try { shadow?.close() } catch { /* ignore */ }
    rmSync(workDir, { recursive: true, force: true })
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const arg = (name, fallback) => {
    const index = process.argv.indexOf(name)
    return index >= 0 ? process.argv[index + 1] ?? fallback : fallback
  }
  const result = importSourceDatabase({
    sourcePath: arg('--source', process.env.SZMS_SOURCE_PATH ?? DEFAULT_SOURCE),
    dbPath: arg('--db', process.env.SZMS_DB_PATH ?? DEFAULT_DB),
    backup: !process.argv.includes('--no-backup'),
  })
  console.log('源数据增量同步完成（社区/用户数据保留）')
  console.log(`  店铺：新增 ${result.shops.inserted} / 更新 ${result.shops.updated}`)
  console.log(`  推荐：新增 ${result.recommendations.inserted} / 更新 ${result.recommendations.updated} / 隐藏 ${result.recommendations.hidden}`)
  console.log(`  避雷：新增 ${result.reports.inserted} / 更新 ${result.reports.updated} / 隐藏 ${result.reports.hidden}`)
  if (result.backup) console.log(`  导入前备份：${result.backup}`)
}
