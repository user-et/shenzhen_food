/**
 * Move old shop-level votes (`votes`, and pre-upstream `guest_votes` if present)
 * to recommendation-level voting (`recommendation_votes`,
 * `guest_recommendation_votes`, `legacy_shop_votes`), ensure `shop_checkins`,
 * covering indexes, status-scoped sheet unique indexes, and latest `shop_stats`.
 *
 * Extracts all DDL directly from `database/d1/0001_init.sql` (single source of truth).
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { backupDatabase } from './backup-db.mjs'
import {
  DEFAULT_D1_SCHEMA,
  DEFAULT_DB,
  extractInitStatements,
  extractViewDefinition,
  parseMigrationCliArgs,
  tableExists,
} from './_sqlite.mjs'

const VOTE_DDL_NAMES = [
  'recommendation_votes', 'idx_recommendation_votes_recommendation', 'idx_recommendation_votes_rec_value',
  'guest_recommendation_votes', 'idx_guest_recommendation_votes_rec',
  'legacy_shop_votes', 'idx_legacy_shop_votes_shop', 'idx_legacy_shop_votes_shop_value',
  'shop_checkins', 'idx_shop_checkins_shop', 'idx_shop_checkins_user',
  'idx_submissions_submitter_status',
]

export function extractShopStatsViewDefinition(schemaPath = DEFAULT_D1_SCHEMA) {
  return extractViewDefinition('shop_stats', schemaPath)
}

export function migrateVotes({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let db = new DatabaseSync(resolved)
  let hasOldVotes = false, hasOldGuestVotes = false, hasNewTables = false
  let hasCoveringIndexes = false, needsRecIdxUpdate = false, needsReportIdxUpdate = false, viewUpToDate = false

  try {
    db.exec('PRAGMA busy_timeout = 10000')
    if (!tableExists(db, 'shops') || !tableExists(db, 'recommendations')) {
      throw new Error(`目标数据库缺少 shops/recommendations 表，不是有效的 v2 运行库：${resolved}`)
    }
    hasOldVotes = tableExists(db, 'votes')
    hasOldGuestVotes = tableExists(db, 'guest_votes')
    hasNewTables = ['recommendation_votes', 'guest_recommendation_votes', 'legacy_shop_votes', 'shop_checkins']
      .every((name) => tableExists(db, name))

    const indexes = new Map(
      db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index'").all().map((row) => [row.name, row.sql ?? '']),
    )
    hasCoveringIndexes = [
      'idx_recommendation_votes_rec_value', 'idx_guest_recommendation_votes_rec',
      'idx_legacy_shop_votes_shop_value', 'idx_shop_checkins_shop', 'idx_submissions_submitter_status',
    ].every((name) => indexes.has(name))

    needsRecIdxUpdate = Boolean(indexes.get('ux_recommendations_sheet_row'))
      && !indexes.get('ux_recommendations_sheet_row').includes("status = 'published'")
    needsReportIdxUpdate = Boolean(indexes.get('ux_reports_sheet_row'))
      && !indexes.get('ux_reports_sheet_row').includes("status = 'published'")

    const viewSql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view' AND name = 'shop_stats'").get()?.sql ?? ''
    viewUpToDate = ['recommendation_votes', 'guest_recommendation_votes', 'legacy_shop_votes', 'legacy_like_count', 'site_checkin_count']
      .every((token) => viewSql.includes(token))
  } finally {
    db.close()
  }

  if (!hasOldVotes && !hasOldGuestVotes && hasNewTables && hasCoveringIndexes && !needsRecIdxUpdate && !needsReportIdxUpdate && viewUpToDate) {
    return { changed: false, backup: null }
  }

  const backupPath = backup ? backupDatabase({ dbPath: resolved, backupDir }).path : null
  db = new DatabaseSync(resolved)
  let inTransaction = false
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('BEGIN IMMEDIATE')
    inTransaction = true

    db.exec(extractInitStatements(VOTE_DDL_NAMES).join('\n'))
    db.exec('DROP VIEW IF EXISTS shop_stats')

    const publishedCount = db.prepare("SELECT COUNT(*) AS count FROM recommendations WHERE shop_id = ? AND status = 'published'")
    const solePublished = db.prepare("SELECT id FROM recommendations WHERE shop_id = ? AND status = 'published'")

    if (hasOldVotes) {
      const cols = new Set(db.prepare('PRAGMA table_info(votes)').all().map((c) => c.name))
      const oldVotes = db.prepare(`
        SELECT user_id, shop_id, ${cols.has('value') ? 'value' : '1'} AS value,
               ${cols.has('recommendation_id') ? 'recommendation_id' : 'NULL'} AS recommendation_id,
               ${cols.has('created_at') ? 'created_at' : 'NULL'} AS created_at
        FROM votes ORDER BY user_id ASC, shop_id ASC
      `).all()
      const insertRecVote = db.prepare('INSERT OR IGNORE INTO recommendation_votes(user_id, recommendation_id, value, created_at) VALUES (?, ?, ?, ?)')
      const insertLegacy = db.prepare('INSERT OR IGNORE INTO legacy_shop_votes(user_id, shop_id, value, created_at) VALUES (?, ?, ?, ?)')
      const recById = db.prepare('SELECT id FROM recommendations WHERE id = ?')

      for (const row of oldVotes) {
        const value = Number(row.value) === -1 ? -1 : 1
        const createdAt = row.created_at || new Date().toISOString()
        const tagged = row.recommendation_id && recById.get(row.recommendation_id)
        if (tagged) insertRecVote.run(row.user_id, tagged.id, value, createdAt)
        else if (publishedCount.get(row.shop_id).count === 1) insertRecVote.run(row.user_id, solePublished.get(row.shop_id).id, value, createdAt)
        else insertLegacy.run(row.user_id, row.shop_id, value, createdAt)
      }
      db.exec('DROP TABLE votes')
    }

    if (hasOldGuestVotes) {
      const insertGuest = db.prepare('INSERT OR IGNORE INTO guest_recommendation_votes(guest_hash, recommendation_id, value, created_at) VALUES (?, ?, ?, ?)')
      for (const row of db.prepare('SELECT guest_hash, shop_id, value, created_at FROM guest_votes ORDER BY guest_hash ASC, shop_id ASC').all()) {
        if (publishedCount.get(row.shop_id).count === 1) {
          insertGuest.run(row.guest_hash, solePublished.get(row.shop_id).id, Number(row.value) === -1 ? -1 : 1, row.created_at || new Date().toISOString())
        }
      }
      db.exec('DROP TABLE guest_votes')
    }

    if (needsRecIdxUpdate) {
      db.exec('DROP INDEX IF EXISTS ux_recommendations_sheet_row')
      db.exec(extractInitStatements(['ux_recommendations_sheet_row']).join('\n'))
    }
    if (needsReportIdxUpdate) {
      db.exec('DROP INDEX IF EXISTS ux_reports_sheet_row')
      db.exec(extractInitStatements(['ux_reports_sheet_row']).join('\n'))
    }

    db.exec(extractShopStatsViewDefinition())
    db.exec('COMMIT')
    inTransaction = false

    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`迁移后完整性检查失败：${integrity}`)
  } catch (error) {
    if (inTransaction) { try { db.exec('ROLLBACK') } catch { /* ignore */ } }
    throw error
  } finally {
    db.close()
  }
  return { changed: true, backup: backupPath }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const result = migrateVotes(parseMigrationCliArgs(process.argv.slice(2)))
    console.log(result.changed ? `推荐级投票与互动表迁移完成；备份：${result.backup ?? '已跳过'}` : '投票与互动表已是最新结构，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
