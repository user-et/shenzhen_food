/**
 * Turn the extracted Tencent Docs snapshot into the site's v1 staging SQLite database.
 *
 * Reuses `parseSourceSnapshot` from `../lib/sheet-normalize.mjs` so v1 and v2
 * stay 100% identical in normalization rules without duplicating parsing code.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import {
  CATEGORY_INFO,
  matchKey,
  parseSourceSnapshot,
  searchKey,
  TIP_NAME_CORRECTIONS,
} from '../lib/sheet-normalize.mjs'
import { DEFAULT_SOURCE, insertTableRows } from './_sqlite.mjs'

export { CATEGORY_INFO, matchKey, searchKey, TIP_NAME_CORRECTIONS }

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SCHEMA = resolve(HERE, '../schema.sql')
const DEFAULT_DATABASE = resolve(HERE, '../data/shenzhen-food.sqlite')

/**
 * Build the v1 staging SQLite database from the extracted sheet snapshot.
 * @param {{sourcePath?: string, schemaPath?: string, dbPath?: string, allowMissingTabs?: boolean}} options
 */
export function buildDatabase(options = {}) {
  const sourcePath = options.sourcePath ?? DEFAULT_SOURCE
  const schemaPath = options.schemaPath ?? DEFAULT_SCHEMA
  const dbPath = options.dbPath ?? DEFAULT_DATABASE

  if (!existsSync(sourcePath)) {
    throw new Error(`找不到源快照文件：${sourcePath}。请先运行 pnpm fetch:sheet 拉取快照或传入有效的 sourcePath。`)
  }
  const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
  const schemaSql = readFileSync(schemaPath, 'utf8')
  const parsed = parseSourceSnapshot(source, { allowMissingTabs: options.allowMissingTabs })

  const warningCounts = new Map()
  for (const warning of parsed.warnings) {
    if (warning.normalized_name) {
      warningCounts.set(warning.normalized_name, (warningCounts.get(warning.normalized_name) ?? 0) + 1)
    }
  }
  const v1Places = parsed.places.map((place) => {
    const warningCount = place.normalized_name ? (warningCounts.get(place.normalized_name) ?? 0) : 0
    return { ...place, warned: warningCount > 0 ? 1 : 0, warning_count: warningCount }
  })

  mkdirSync(dirname(dbPath), { recursive: true })
  for (const suffix of ['', '-wal', '-shm']) rmSync(`${dbPath}${suffix}`, { force: true })

  const db = new DatabaseSync(dbPath)
  let inTransaction = false
  try {
    db.exec(schemaSql)
    db.exec('BEGIN')
    inTransaction = true

    const now = new Date().toISOString()
    const metaRows = [
      { key: 'title', value: source.title ?? '深圳焚诀' },
      { key: 'doc_id', value: source.docId ?? '' },
      { key: 'doc_url', value: `https://docs.qq.com/sheet/${source.docId ?? ''}` },
      { key: 'exported_at', value: source.exportedAt ?? '' },
      { key: 'imported_at', value: now },
      { key: 'source_file', value: 'database/source/sheet-data.json' },
      { key: 'schema_version', value: '1' },
      ...(parsed.summaryNote ? [{ key: 'summary_note', value: parsed.summaryNote }] : []),
      { key: 'quality_json', value: JSON.stringify(parsed.quality) },
    ]
    insertTableRows(db, 'app_meta', ['key', 'value'], metaRows)
    insertTableRows(db, 'districts', ['name', 'sort_order', 'kind'], parsed.districts)
    insertTableRows(db, 'categories', ['key', 'label', 'description', 'sort_order'], parsed.categories)
    insertTableRows(db, 'source_tabs', ['id', 'name', 'kind', 'cells', 'rows'], parsed.sourceTabs)
    insertTableRows(db, 'places', [
      'id', 'source_tab', 'source_row', 'category', 'district', 'name', 'normalized_name',
      'item', 'address', 'dishes', 'price', 'recommender', 'notes', 'good_notes', 'bad_notes',
      'extra_notes', 'feedback_count', 'praise', 'criticism', 'likes_sheet', 'likes_log',
      'likes', 'checkins', 'warned', 'warning_count', 'search_text', 'sort_order', 'raw',
    ], v1Places)
    insertTableRows(db, 'warnings', [
      'id', 'source_row', 'name', 'normalized_name', 'address', 'avoid_dishes',
      'reporter', 'image', 'feedback', 'extra', 'raw',
    ], parsed.warnings)
    insertTableRows(db, 'tips', ['id', 'source_row', 'method', 'name', 'icon', 'example', 'description', 'raw'], parsed.tips)
    insertTableRows(db, 'actions', ['id', 'store', 'action', 'district', 'source_row', 'matched_place_id', 'raw'], parsed.actions)
    insertTableRows(db, 'likes_entries', ['id', 'name', 'normalized_name', 'district', 'likes', 'source_row'], parsed.likesEntries)
    insertTableRows(db, 'about_notes', ['kind', 'position', 'payload'], parsed.aboutNotes)

    db.exec('COMMIT')
    inTransaction = false
    return {
      places: v1Places.length,
      warnings: parsed.warnings.length,
      tips: parsed.tips.length,
      actions: parsed.actions.length,
      likesEntries: parsed.likesEntries.length,
      notes: parsed.aboutNotes.length,
    }
  } catch (error) {
    if (inTransaction) { try { db.exec('ROLLBACK') } catch { /* ignore */ } }
    throw error
  } finally {
    try { db.close() } catch { /* ignore */ }
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = buildDatabase()
  console.log('已重建数据库：')
  console.log(`  places=${result.places} warnings=${result.warnings} tips=${result.tips} actions=${result.actions}`)
  console.log(`  likesEntries=${result.likesEntries} notes=${result.notes}`)
  console.log(`  file=${DEFAULT_DATABASE}`)
}
