/**
 * Incrementally import a source snapshot into the running v2 database directly
 * from `normalizeSheetSnapshotSync` (zero temp shadow SQLite DB).
 *
 * Preserves all community, guest, review, WeChat, and audit tables plus
 * user-origin content; resurrects previously hidden source shops when they
 * reappear (preserving `status = 'merged'`), cleans deleted source-owned
 * `app_meta` keys, rebuilds `source_reviews`, enforces mass-hide protection,
 * supports `--if-changed` zero-write skip, and atomically bumps `catalog_version`.
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'
import { extractSourceFollowups } from './source-reviews.mjs'
import { TABLE_COLUMNS } from '../lib/backup-format.mjs'
import { hasFlag, parseFlag } from '../lib/cli-args.mjs'
import {
  formatShopBaseSearchText,
  formatUserRecommendationSearchText,
  normalizeSheetSnapshotSync,
  SOURCE_APP_META_KEYS,
} from '../lib/sheet-normalize.mjs'
import {
  bumpCatalogVersion,
  DEFAULT_DB,
  DEFAULT_SOURCE,
  insertTableRows,
  quotedIdent,
  sha256HexSync,
} from './_sqlite.mjs'

const REPLACE_SOURCE_TABLES = [
  ['categories', 'categories'],
  ['districts', 'districts'],
  ['source_tabs', 'sourceTabs'],
  ['tips', 'tips'],
  ['actions', 'actions'],
  ['likes_entries', 'likesEntries'],
  ['about_notes', 'aboutNotes'],
]

function checkMassHideGuard(db, nextRecIds, { force = false, maxHideRatio = 0.2, minHideThreshold = 20 } = {}) {
  if (force) return
  const published = db.prepare("SELECT id FROM recommendations WHERE origin = 'sheet' AND status = 'published'").all()
  if (published.length === 0) return
  let newlyHidden = 0
  for (const row of published) {
    if (!nextRecIds.has(row.id)) newlyHidden += 1
  }
  if (newlyHidden > minHideThreshold && newlyHidden / published.length > maxHideRatio) {
    throw new Error(
      `大面积隐藏保护已中止同步：本次将隐藏 ${newlyHidden}/${published.length} 条源推荐（超过阈值 ${minHideThreshold} 条且 ${(maxHideRatio * 100).toFixed(0)}%）；请确认快照完整后如确需执行再传 --force。`,
    )
  }
}

const REC_IMMUTABLE = new Set(['id', 'origin', 'user_id', 'status', 'created_at', 'updated_at', 'published_at'])
const REPORT_IMMUTABLE = new Set(['id', 'origin', 'status', 'created_at', 'updated_at', 'published_at'])

function syncSheetEntityTable(runtime, { table, rows, immutableCols, conflictLabel, now }) {
  const nextIds = new Set(rows.map((row) => row.id))
  let hidden = 0, updated = 0, inserted = 0
  const hideStmt = runtime.prepare(`UPDATE ${quotedIdent(table)} SET status = 'hidden', updated_at = ? WHERE id = ?`)
  for (const row of runtime.prepare(`SELECT id FROM ${quotedIdent(table)} WHERE origin = 'sheet' AND status = 'published'`).all()) {
    if (!nextIds.has(row.id)) { hideStmt.run(now, row.id); hidden += 1 }
  }
  const updateCols = TABLE_COLUMNS[table].filter((col) => !immutableCols.has(col))
  const selectStmt = runtime.prepare(`SELECT origin FROM ${quotedIdent(table)} WHERE id = ?`)
  const updateStmt = runtime.prepare(
    `UPDATE ${quotedIdent(table)} SET ${updateCols.map((c) => `${quotedIdent(c)} = ?`).join(', ')}, status = 'published', updated_at = ? WHERE id = ?`,
  )
  const toInsert = []
  for (const row of rows) {
    const existing = selectStmt.get(row.id)
    if (existing && existing.origin !== 'sheet') throw new Error(`源${conflictLabel} id 与社区${conflictLabel}冲突：${row.id}`)
    if (existing) {
      updateStmt.run(...updateCols.map((c) => row[c] ?? null), now, row.id)
      updated += 1
    } else {
      toInsert.push(row)
      inserted += 1
    }
  }
  insertTableRows(runtime, table, TABLE_COLUMNS[table], toInsert)
  return { inserted, updated, hidden }
}

function syncSource(runtime, normalized, { sourcePath, force = false, maxHideRatio = 0.2, minHideThreshold = 20 } = {}) {
  const nextRecIds = new Set(normalized.recommendations.map((row) => row.id))
  checkMassHideGuard(runtime, nextRecIds, { force, maxHideRatio, minHideThreshold })

  runtime.exec('BEGIN IMMEDIATE')
  try {
    const incomingMetaKeys = new Set(normalized.appMeta.map((row) => row.key))
    const upsertMeta = runtime.prepare('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)')
    for (const row of normalized.appMeta) upsertMeta.run(row.key, row.value)
    const deleteMeta = runtime.prepare('DELETE FROM app_meta WHERE key = ?')
    for (const key of SOURCE_APP_META_KEYS) {
      if (!incomingMetaKeys.has(key)) deleteMeta.run(key)
    }

    for (const [table, prop] of REPLACE_SOURCE_TABLES) {
      runtime.exec(`DELETE FROM ${quotedIdent(table)}`)
      insertTableRows(runtime, table, TABLE_COLUMNS[table], normalized[prop])
    }

    const stats = {
      shops: { inserted: 0, updated: 0, resurrected: 0, hidden: 0 },
      recommendations: { inserted: 0, updated: 0, hidden: 0 },
      reports: { inserted: 0, updated: 0, hidden: 0 },
    }
    const now = new Date().toISOString()

    // Non-merged shops first, then BRAND_ALIASES merged stubs so FK `merged_into` holds.
    const orderedShops = [
      ...normalized.shops.filter((row) => row.status !== 'merged'),
      ...normalized.shops.filter((row) => row.status === 'merged'),
    ]
    const nextShopIds = new Set(normalized.shops.map((row) => row.id))
    const selectShop = runtime.prepare('SELECT origin, status, merged_into FROM shops WHERE id = ?')
    const updateShop = runtime.prepare(`
      UPDATE shops SET
        name = ?, normalized_name = ?, district = ?, address = ?, category = ?,
        scope = ?, brand = ?, search_text = ?, sort_order = ?,
        status = CASE WHEN status = 'merged' THEN 'merged' ELSE ? END,
        merged_into = CASE WHEN status = 'merged' THEN merged_into ELSE ? END,
        updated_at = ?
      WHERE id = ?
    `)
    const shopsToInsert = []
    for (const row of orderedShops) {
      const existing = selectShop.get(row.id)
      if (existing && existing.origin !== 'sheet') throw new Error(`源店铺 id 与社区店铺冲突：${row.id}`)
      if (existing) {
        updateShop.run(
          row.name, row.normalized_name, row.district, row.address, row.category,
          row.scope, row.brand, row.search_text, row.sort_order,
          row.status, row.merged_into ?? null, now, row.id,
        )
        stats.shops.updated += 1
        if (existing.status === 'hidden' && row.status === 'active') stats.shops.resurrected += 1
      } else {
        shopsToInsert.push(row)
        stats.shops.inserted += 1
      }
    }
    insertTableRows(runtime, 'shops', TABLE_COLUMNS.shops, shopsToInsert)

    stats.recommendations = syncSheetEntityTable(runtime, {
      table: 'recommendations', rows: normalized.recommendations, immutableCols: REC_IMMUTABLE, conflictLabel: '推荐', now,
    })

    const runtimeTables = new Set(runtime.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name))
    stats.sourceReviews = (runtimeTables.has('source_commenter_accounts') && runtimeTables.has('source_reviews'))
      ? { extracted: extractSourceFollowups(runtime, { sourcePath }).reviews }
      : { extracted: 0 }

    stats.reports = syncSheetEntityTable(runtime, {
      table: 'reports', rows: normalized.reports, immutableCols: REPORT_IMMUTABLE, conflictLabel: '避雷', now,
    })

    // Hide disappeared orphan source shops; rebuild search_text for user-kept shops.
    const hasPublishedRec = runtime.prepare("SELECT 1 FROM recommendations WHERE shop_id = ? AND status = 'published' LIMIT 1")
    const hasPublishedReport = runtime.prepare("SELECT 1 FROM reports WHERE shop_id = ? AND status = 'published' LIMIT 1")
    const hideShop = runtime.prepare("UPDATE shops SET status = 'hidden', updated_at = ? WHERE id = ?")
    const userRecs = runtime.prepare(`
      SELECT item, dishes, price, recommender_name, notes, good_notes, bad_notes, extra_notes
      FROM recommendations WHERE shop_id = ? AND origin = 'user' AND status = 'published'
    `)
    const updateSearch = runtime.prepare('UPDATE shops SET search_text = ? WHERE id = ?')

    for (const shop of runtime.prepare("SELECT id, name, district, address, category FROM shops WHERE origin = 'sheet' AND status = 'active'").all()) {
      if (nextShopIds.has(shop.id)) continue
      const stillHasRec = hasPublishedRec.get(shop.id) !== undefined
      const stillHasReport = hasPublishedReport.get(shop.id) !== undefined
      if (!stillHasRec && !stillHasReport) {
        hideShop.run(now, shop.id)
        stats.shops.hidden += 1
      } else if (stillHasRec) {
        const extras = userRecs.all(shop.id).map((rec) => formatUserRecommendationSearchText(rec, shop.category)).filter(Boolean)
        updateSearch.run([formatShopBaseSearchText(shop), ...extras].filter(Boolean).join(' | '), shop.id)
      }
    }

    for (const row of normalized.shops) {
      const extras = userRecs.all(row.id).map((rec) => formatUserRecommendationSearchText(rec, row.category)).filter(Boolean)
      if (extras.length > 0) updateSearch.run([row.search_text || '', ...extras].filter(Boolean).join(' | '), row.id)
    }

    bumpCatalogVersion(runtime)
    runtime.exec('COMMIT')
    return stats
  } catch (error) {
    try { runtime.exec('ROLLBACK') } catch { /* ignore */ }
    throw error
  }
}

export function importSourceDatabase(options = {}) {
  const sourcePath = resolve(options.sourcePath ?? DEFAULT_SOURCE)
  const dbPath = resolve(options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB)
  const ifChanged = Boolean(options.ifChanged)
  if (!existsSync(sourcePath)) throw new Error(`源快照不存在：${sourcePath}。请先运行 pnpm fetch:sheet。`)
  if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}。首次部署请先运行 pnpm build:db。`)

  const rawSource = JSON.parse(readFileSync(sourcePath, 'utf8'))
  const normalized = normalizeSheetSnapshotSync(rawSource, {
    allowMissingTabs: options.allowMissingTabs,
    sha256Hex: sha256HexSync,
  })
  const contentHash = normalized.contentHash
  const nextRecIds = new Set(normalized.recommendations.map((row) => row.id))

  let previousHash = null
  const reader = new DatabaseSync(dbPath, { readOnly: true })
  try {
    reader.exec('PRAGMA busy_timeout = 10000')
    previousHash = reader.prepare("SELECT value FROM app_meta WHERE key = 'source_content_hash'").get()?.value ?? null
    if (!(ifChanged && previousHash && previousHash === contentHash)) {
      checkMassHideGuard(reader, nextRecIds, {
        force: Boolean(options.force),
        maxHideRatio: options.maxHideRatio ?? 0.2,
        minHideThreshold: options.minHideThreshold ?? 20,
      })
    }
  } finally {
    reader.close()
  }

  if (ifChanged && previousHash && previousHash === contentHash) {
    return {
      changed: false,
      skipped: true,
      contentHash,
      shops: { inserted: 0, updated: 0, resurrected: 0, hidden: 0 },
      recommendations: { inserted: 0, updated: 0, hidden: 0 },
      reports: { inserted: 0, updated: 0, hidden: 0 },
      sourceReviews: { extracted: 0 },
      backup: null,
    }
  }

  const backup = options.backup !== false
    ? backupDatabase({ dbPath, backupDir: options.backupDir, keepDays: options.keepDays })
    : null

  const runtime = new DatabaseSync(dbPath)
  try {
    runtime.exec('PRAGMA busy_timeout = 10000')
    runtime.exec('PRAGMA journal_mode = WAL')
    runtime.exec('PRAGMA foreign_keys = ON')
    const stats = syncSource(runtime, normalized, {
      sourcePath,
      force: Boolean(options.force),
      maxHideRatio: options.maxHideRatio ?? 0.2,
      minHideThreshold: options.minHideThreshold ?? 20,
    })
    return { changed: previousHash !== contentHash, skipped: false, contentHash, ...stats, backup: backup?.path ?? null }
  } finally {
    try { runtime.close() } catch { /* ignore */ }
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const result = importSourceDatabase({
    sourcePath: parseFlag(argv, '--source', process.env.SZMS_SOURCE_PATH ?? DEFAULT_SOURCE),
    dbPath: parseFlag(argv, '--db', process.env.SZMS_DB_PATH ?? DEFAULT_DB),
    backup: !hasFlag(argv, '--no-backup'),
    ifChanged: hasFlag(argv, '--if-changed'),
    force: hasFlag(argv, '--force'),
  })
  if (result.skipped) {
    console.log(`源数据未变化（source_content_hash=${result.contentHash}），已跳过备份与写库`)
  } else {
    console.log('源数据增量同步完成（社区/用户/游客数据保留）')
    console.log(`  contentHash=${result.contentHash}`)
    console.log(`  店铺：新增 ${result.shops.inserted} / 更新 ${result.shops.updated} / 复活 ${result.shops.resurrected} / 隐藏 ${result.shops.hidden}`)
    console.log(`  推荐：新增 ${result.recommendations.inserted} / 更新 ${result.recommendations.updated} / 隐藏 ${result.recommendations.hidden}`)
    console.log(`  避雷：新增 ${result.reports.inserted} / 更新 ${result.reports.updated} / 隐藏 ${result.reports.hidden}`)
    console.log(`  原表追评：提取 ${result.sourceReviews?.extracted ?? 0} 条`)
    if (result.backup) console.log(`  导入前备份：${result.backup}`)
  }
}
