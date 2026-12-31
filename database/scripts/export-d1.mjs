/**
 * Export idempotent Cloudflare D1 initialization & incremental source-sync SQL
 * from either the Tencent Docs JSON snapshot (`--source`, projected in memory
 * via `normalizeSheetSnapshotSync`) or an existing local v2 SQLite DB (`--db`).
 *
 * Guarantees D1 compatibility & Route 2 invariants:
 * - Zero BEGIN / COMMIT / ROLLBACK / PRAGMA / sqlite_sequence statements
 * - Every statement strictly single-line and < 80,000 bytes (D1 limit: 100 KB)
 * - Upserts `app_meta` (excluding local `catalog_version`), deletes removed
 *   source-owned `app_meta` keys, and atomically increments remote `catalog_version`
 * - Emits non-merged shops BEFORE `BRAND_ALIASES` merged stubs, resurrects
 *   reappearing hidden shops while preserving `status = 'merged'`
 * - Supports `--if-changed`, `--previous-hash`, and `--hash-file`
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { hasFlag, parseFlag } from '../lib/cli-args.mjs'
import { TABLE_COLUMNS, TABLE_ORDER_BY } from '../lib/backup-format.mjs'
import {
  canonicalSourceContentJson,
  compareCodePoints,
  normalizeSheetSnapshotSync,
  SOURCE_APP_META_KEYS,
} from '../lib/sheet-normalize.mjs'
import { assertD1StatementSafe, quotedIdent, sqlLiteral } from '../lib/sql-format.mjs'
import { DEFAULT_SOURCE, sha256HexSync } from './_sqlite.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_OUT = resolve(HERE, '../data/d1-sync.sql')

const REPLACE_SOURCE_TABLES = [
  ['categories', 'categories'],
  ['districts', 'districts'],
  ['source_tabs', 'sourceTabs'],
  ['tips', 'tips'],
  ['actions', 'actions'],
  ['likes_entries', 'likesEntries'],
  ['about_notes', 'aboutNotes'],
]

function buildInsertStatement(table, columns, row) {
  const colsSql = columns.map(quotedIdent).join(', ')
  const valsSql = columns.map((col) => sqlLiteral(row[col])).join(', ')
  return assertD1StatementSafe(`INSERT INTO ${quotedIdent(table)} (${colsSql}) VALUES (${valsSql});`)
}

function userRecTermsSubquery() {
  const categoryExpr = 'CASE "shops"."category" WHEN \'food\' THEN \'美食\' WHEN \'drink\' THEN \'饮品 甜品\' WHEN \'snack\' THEN \'零食饮料\' WHEN \'entertainment\' THEN \'休闲娱乐\' ELSE \'\' END'
  const notesPart = (col) => `CASE WHEN json_valid(r.${quotedIdent(col)}) THEN COALESCE((SELECT GROUP_CONCAT(value, ' | ') FROM json_each(r.${quotedIdent(col)}) WHERE typeof(value) = 'text' AND TRIM(value) <> ''), '') ELSE '' END`
  const appendNonEmpty = (expr) => `CASE WHEN TRIM(COALESCE(${expr}, '')) <> '' THEN ' | ' || TRIM(${expr}) ELSE '' END`
  const dishPart = `CASE WHEN TRIM(COALESCE(r."item", '')) <> '' AND TRIM(COALESCE(r."dishes", '')) <> '' AND TRIM(r."item") <> TRIM(r."dishes") THEN ' | ' || TRIM(r."item") || ' | ' || TRIM(r."dishes") ELSE ${appendNonEmpty('COALESCE(NULLIF(TRIM(r."item"), \'\'), NULLIF(TRIM(r."dishes"), \'\'), \'\')')} END`
  return [
    "SELECT ' | ' || GROUP_CONCAT(term, ' | ') FROM (SELECT SUBSTR(",
    `${dishPart} || ${appendNonEmpty('r."price"')} || ${appendNonEmpty('r."recommender_name"')} || ${appendNonEmpty(categoryExpr)} || `,
    `${appendNonEmpty(notesPart('notes'))} || ${appendNonEmpty(notesPart('good_notes'))} || `,
    `${appendNonEmpty(notesPart('bad_notes'))} || ${appendNonEmpty(notesPart('extra_notes'))}, 4) AS term `,
    'FROM "recommendations" r WHERE r."shop_id" = "shops"."id" AND r."origin" = \'user\' AND r."status" = \'published\') WHERE term <> \'\'',
  ].join('')
}

function readSourceDataFromSqlite(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const readAll = (table, where = '') => {
      const cols = TABLE_COLUMNS[table].map(quotedIdent).join(', ')
      return db.prepare(`SELECT ${cols} FROM ${quotedIdent(table)} ${where} ORDER BY ${TABLE_ORDER_BY[table]}`).all()
    }
    const data = {
      appMeta: readAll('app_meta'),
      categories: readAll('categories'),
      districts: readAll('districts'),
      sourceTabs: readAll('source_tabs'),
      tips: readAll('tips'),
      actions: readAll('actions'),
      likesEntries: readAll('likes_entries'),
      aboutNotes: readAll('about_notes'),
      shops: readAll('shops', "WHERE origin = 'sheet'"),
      recommendations: readAll('recommendations', "WHERE origin = 'sheet' AND status = 'published'"),
      reports: readAll('reports', "WHERE origin = 'sheet' AND status = 'published'"),
    }
    const stored = db.prepare("SELECT value FROM app_meta WHERE key = 'source_content_hash'").get()?.value
    const contentHash = stored && /^[0-9a-f]{64}$/.test(stored)
      ? stored
      : sha256HexSync(canonicalSourceContentJson(data))
    return { ...data, contentHash }
  } finally {
    db.close()
  }
}

function generateSyncStatements(data, syncTs, contentHash) {
  const statements = []
  const push = (sql) => statements.push(assertD1StatementSafe(sql))

  // 1. Sync source-owned app_meta keys (never overwrite remote catalog_version).
  const metaMap = new Map(data.appMeta.map((row) => [row.key, row.value]))
  metaMap.delete('catalog_version')
  metaMap.set('source_content_hash', contentHash)
  for (const [key, value] of [...metaMap.entries()].sort((a, b) => compareCodePoints(a[0], b[0]))) {
    push(`INSERT INTO "app_meta" ("key", "value") VALUES (${sqlLiteral(key)}, ${sqlLiteral(value)}) ON CONFLICT("key") DO UPDATE SET "value" = excluded."value";`)
  }
  for (const key of SOURCE_APP_META_KEYS) {
    if (!metaMap.has(key)) push(`DELETE FROM "app_meta" WHERE "key" = ${sqlLiteral(key)};`)
  }

  // 2. Replace pure reference/source-only tables.
  for (const [table, prop] of REPLACE_SOURCE_TABLES) {
    const columns = TABLE_COLUMNS[table]
    push(`DELETE FROM ${quotedIdent(table)};`)
    for (const row of data[prop]) statements.push(buildInsertStatement(table, columns, row))
  }

  // 3. Upsert source shops: non-merged first, then BRAND_ALIASES merged stubs.
  const shopCols = TABLE_COLUMNS.shops
  const orderedShops = [
    ...data.shops.filter((row) => row.status !== 'merged').sort((a, b) => compareCodePoints(a.id, b.id)),
    ...data.shops.filter((row) => row.status === 'merged').sort((a, b) => compareCodePoints(a.id, b.id)),
  ]
  for (const row of orderedShops) {
    const stamped = { ...row, created_at: row.created_at || syncTs, updated_at: syncTs }
    push(
      `INSERT INTO "shops" (${shopCols.map(quotedIdent).join(', ')}) VALUES (${shopCols.map((c) => sqlLiteral(stamped[c])).join(', ')}) `
      + 'ON CONFLICT("id") DO UPDATE SET '
      + '"name" = excluded."name", "normalized_name" = excluded."normalized_name", "district" = excluded."district", '
      + '"address" = excluded."address", "category" = excluded."category", "scope" = excluded."scope", '
      + '"brand" = excluded."brand", "search_text" = excluded."search_text", "sort_order" = excluded."sort_order", '
      + '"status" = CASE WHEN "shops"."status" = \'merged\' THEN \'merged\' ELSE excluded."status" END, '
      + '"merged_into" = CASE WHEN "shops"."status" = \'merged\' THEN "shops"."merged_into" ELSE excluded."merged_into" END, '
      + '"updated_at" = excluded."updated_at" WHERE "shops"."origin" = \'sheet\';',
    )
  }

  // 4-5. Hide existing published sheet recommendations & reports, then upsert active rows.
  const emitPublishedUpsert = (table, rows, immutableCols) => {
    push(`UPDATE ${quotedIdent(table)} SET "status" = 'hidden', "updated_at" = ${sqlLiteral(syncTs)} WHERE "origin" = 'sheet' AND "status" = 'published';`)
    const cols = TABLE_COLUMNS[table]
    const colsSql = cols.map(quotedIdent).join(', ')
    const setSql = cols
      .filter((col) => !immutableCols.has(col))
      .map((col) => `${quotedIdent(col)} = excluded.${quotedIdent(col)}`)
      .join(', ')
    for (const row of [...rows].sort((a, b) => compareCodePoints(a.id, b.id))) {
      const stamped = { ...row, status: 'published', created_at: row.created_at || syncTs, updated_at: syncTs }
      push(
        `INSERT INTO ${quotedIdent(table)} (${colsSql}) VALUES (${cols.map((c) => sqlLiteral(stamped[c])).join(', ')}) `
        + `ON CONFLICT("id") DO UPDATE SET ${setSql}, "status" = 'published', "updated_at" = excluded."updated_at" `
        + `WHERE ${quotedIdent(table)}."origin" = 'sheet';`,
      )
    }
  }
  emitPublishedUpsert('recommendations', data.recommendations, new Set(['id', 'origin', 'user_id', 'status', 'created_at', 'updated_at', 'published_at']))
  emitPublishedUpsert('reports', data.reports, new Set(['id', 'origin', 'status', 'created_at', 'updated_at', 'published_at']))

  // 6-8. Hide orphan source shops and refresh search_text for shops with published user recommendations.
  push(
    `UPDATE "shops" SET "status" = 'hidden', "updated_at" = ${sqlLiteral(syncTs)} `
    + `WHERE "origin" = 'sheet' AND "status" = 'active' AND "updated_at" <> ${sqlLiteral(syncTs)} `
    + 'AND NOT EXISTS (SELECT 1 FROM "recommendations" r WHERE r."shop_id" = "shops"."id" AND r."status" = \'published\') '
    + 'AND NOT EXISTS (SELECT 1 FROM "reports" rp WHERE rp."shop_id" = "shops"."id" AND rp."status" = \'published\');',
  )
  const userTerms = userRecTermsSubquery()
  push(
    'UPDATE "shops" SET "search_text" = LOWER(TRIM(COALESCE("name", \'\') '
    + '|| CASE WHEN COALESCE("district", \'\') <> \'\' THEN \' | \' || "district" ELSE \'\' END '
    + '|| CASE WHEN COALESCE("address", \'\') <> \'\' THEN \' | \' || "address" ELSE \'\' END '
    + '|| CASE "category" WHEN \'food\' THEN \' | 美食\' WHEN \'drink\' THEN \' | 饮品 甜品\' WHEN \'snack\' THEN \' | 零食饮料\' WHEN \'entertainment\' THEN \' | 休闲娱乐\' ELSE \'\' END '
    + `|| COALESCE((${userTerms}), ''))) WHERE "origin" = 'sheet' AND "status" = 'active' AND "updated_at" <> ${sqlLiteral(syncTs)} `
    + 'AND EXISTS (SELECT 1 FROM "recommendations" r WHERE r."shop_id" = "shops"."id" AND r."origin" = \'user\' AND r."status" = \'published\');',
  )
  push(
    `UPDATE "shops" SET "search_text" = LOWER("search_text" || COALESCE((${userTerms}), '')) `
    + `WHERE "origin" = 'sheet' AND "updated_at" = ${sqlLiteral(syncTs)} `
    + 'AND EXISTS (SELECT 1 FROM "recommendations" r WHERE r."shop_id" = "shops"."id" AND r."origin" = \'user\' AND r."status" = \'published\');',
  )

  // 9. Atomically bump remote catalog_version so warm Cloudflare Worker isolates refresh immediately.
  push(
    'INSERT INTO "app_meta" ("key", "value") VALUES (\'catalog_version\', \'1\') '
    + 'ON CONFLICT("key") DO UPDATE SET "value" = CAST(COALESCE(CAST(NULLIF("value", \'\') AS INTEGER), 0) + 1 AS TEXT);',
  )

  return {
    statements,
    counts: {
      shops: data.shops.filter((row) => row.status === 'active').length,
      totalShops: data.shops.length,
      aliasStubShops: data.shops.filter((row) => row.status === 'merged').length,
      recommendations: data.recommendations.length,
      reports: data.reports.length,
    },
  }
}

export function exportD1Sql(options = {}) {
  const syncTs = options.syncTs || new Date().toISOString()
  let data
  if (options.dbPath) {
    const resolvedDb = resolve(options.dbPath)
    if (!existsSync(resolvedDb)) throw new Error(`源 SQLite 数据库不存在：${resolvedDb}`)
    data = readSourceDataFromSqlite(resolvedDb)
  } else {
    const sourcePath = resolve(options.sourcePath ?? DEFAULT_SOURCE)
    if (!existsSync(sourcePath)) {
      throw new Error(`源快照不存在：${sourcePath}。请先运行 pnpm fetch:sheet 或指定 --source / --db。`)
    }
    data = normalizeSheetSnapshotSync(JSON.parse(readFileSync(sourcePath, 'utf8')), {
      importedAt: syncTs,
      allowMissingTabs: options.allowMissingTabs,
      sha256Hex: sha256HexSync,
    })
  }

  const contentHash = data.contentHash
  let previousHash = options.previousHash ? String(options.previousHash).trim() : null
  const resolvedHashFile = options.hashFile ? resolve(options.hashFile) : null
  if (!previousHash && resolvedHashFile && existsSync(resolvedHashFile)) {
    previousHash = readFileSync(resolvedHashFile, 'utf8').trim() || null
  }

  const counts = {
    shops: data.shops.filter((row) => row.status === 'active').length,
    totalShops: data.shops.length,
    aliasStubShops: data.shops.filter((row) => row.status === 'merged').length,
    recommendations: data.recommendations.length,
    reports: data.reports.length,
  }
  const unchanged = Boolean(previousHash && previousHash === contentHash)
  if (options.ifChanged && unchanged) {
    return { changed: false, skipped: true, contentHash, sql: '', statements: [], statementCount: 0, bytes: 0, syncTs, counts, outPath: null }
  }

  const { statements } = generateSyncStatements(data, syncTs, contentHash)
  const header = [
    '-- szms Cloudflare D1 idempotent source sync SQL',
    `-- generated_at: ${syncTs}`,
    `-- source_content_hash: ${contentHash}`,
    '-- Safe for empty D1 or live D1 with community/guest data (preserves users/invites/auth/reviews/votes/checkins/moderation_log).',
    '-- Apply with: npx wrangler d1 execute <DB_NAME> --remote --file=<this-file>',
  ]
  const sql = `${header.join('\n')}\n${statements.join('\n')}\n`

  if (options.outPath) {
    const resolvedOut = resolve(options.outPath)
    mkdirSync(dirname(resolvedOut), { recursive: true })
    writeFileSync(resolvedOut, sql, 'utf8')
  }
  if (resolvedHashFile) {
    mkdirSync(dirname(resolvedHashFile), { recursive: true })
    writeFileSync(resolvedHashFile, `${contentHash}\n`, 'utf8')
  }

  return {
    changed: !unchanged,
    skipped: false,
    contentHash,
    sql,
    statements,
    statementCount: statements.length,
    bytes: Buffer.byteLength(sql, 'utf8'),
    syncTs,
    counts,
    outPath: options.outPath ? resolve(options.outPath) : null,
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const toStdout = hasFlag(argv, '--stdout')
  const dbPath = parseFlag(argv, '--db', undefined)
  const sourcePath = parseFlag(argv, '--source', process.env.SZMS_SOURCE_PATH ?? DEFAULT_SOURCE)
  const outPath = toStdout ? null : parseFlag(argv, '--out', DEFAULT_OUT)
  const result = exportD1Sql({
    ...(dbPath ? { dbPath } : { sourcePath }),
    outPath,
    ifChanged: hasFlag(argv, '--if-changed'),
    previousHash: parseFlag(argv, '--previous-hash', null),
    hashFile: parseFlag(argv, '--hash-file', null),
  })
  if (result.skipped) {
    console.error(`源数据未变化（source_content_hash=${result.contentHash}），已跳过 D1 SQL 导出`)
  } else if (toStdout) {
    process.stdout.write(result.sql)
  } else {
    console.log('已生成 Cloudflare D1 增量同步 SQL：')
    console.log(`  contentHash=${result.contentHash}`)
    console.log(`  shops=${result.counts.shops} (total=${result.counts.totalShops}, mergedAlias=${result.counts.aliasStubShops}) recommendations=${result.counts.recommendations} reports=${result.counts.reports}`)
    console.log(`  statements=${result.statementCount} size=${(result.bytes / 1024).toFixed(1)} KB`)
    console.log(`  file=${result.outPath}`)
  }
}
