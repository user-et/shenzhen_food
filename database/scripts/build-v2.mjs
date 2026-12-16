/**
 * Build the v2 runtime database from the source snapshot.
 *
 * Source rows are still normalized by build-db.mjs (kept as the legacy
 * snapshot builder), then split into canonical shops, recommendation rows and
 * reports. This builder is for the source-only stage: it refuses to overwrite
 * a database that already contains community/user data.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildDatabase } from './build-db.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_SOURCE = resolve(HERE, '../source/sheet-data.json')
const DEFAULT_LEGACY_SCHEMA = resolve(HERE, '../schema.sql')
const DEFAULT_SCHEMA = resolve(HERE, '../schema-v2.sql')
const DEFAULT_DATABASE = resolve(HERE, '../data/szms.sqlite')

const WARNING_SHEET = '黑榜避雷！！！'
const BROAD_REPORT_PREFIXES = [
  ['深圳所有', 'brand'],
  ['地铁站所有', 'area'],
]

function normalizeText(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

function stableId(prefix, value) {
  return `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 16)}`
}

function nullableText(value) {
  const text = String(value ?? '').trim()
  return text || null
}

function reportTargetKind(warning) {
  for (const [prefix, kind] of BROAD_REPORT_PREFIXES) {
    if (warning.name.startsWith(prefix)) return kind
  }
  return 'shop'
}

function hasCommunityData(dbPath) {
  if (!existsSync(dbPath)) return false
  let db
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((row) => row.name),
    )
    for (const table of ['users', 'invite_codes', 'sessions', 'submissions', 'votes', 'moderation_log']) {
      if (tables.has(table) && db.prepare(`SELECT 1 FROM "${table}" LIMIT 1`).get() !== undefined) return true
    }
    for (const table of ['shops', 'recommendations', 'reports']) {
      if (!tables.has(table)) continue
      const row = db.prepare(`SELECT 1 FROM "${table}" WHERE origin IN ('user', 'admin') LIMIT 1`).get()
      if (row !== undefined) return true
    }
    return false
  } catch {
    // A malformed/non-v2 file is not writable community data; the caller can
    // replace it with a fresh source build.
    return false
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/**
 * @param {{sourcePath?: string, schemaPath?: string, dbPath?: string}} options
 */
export function buildV2Database(options = {}) {
  const sourcePath = resolve(options.sourcePath ?? DEFAULT_SOURCE)
  const schemaPath = resolve(options.schemaPath ?? DEFAULT_SCHEMA)
  const dbPath = resolve(options.dbPath ?? DEFAULT_DATABASE)

  if (hasCommunityData(dbPath)) {
    throw new Error(
      '目标数据库已经包含用户/社区数据，不能用 build-v2 整库重建；请改用后续的阶段 B 导入/升级流程。',
    )
  }

  mkdirSync(dirname(dbPath), { recursive: true })
  const stagingDir = mkdtempSync(join(dirname(dbPath), '.szms-v2-build-'))
  const legacyPath = join(stagingDir, 'legacy.sqlite')
  const shadowPath = join(stagingDir, 'v2.sqlite')
  let legacy = null
  let shadow = null

  try {
    buildDatabase({ sourcePath, schemaPath: DEFAULT_LEGACY_SCHEMA, dbPath: legacyPath })
    legacy = new DatabaseSync(legacyPath, { readOnly: true })
    shadow = new DatabaseSync(shadowPath)
    shadow.exec(readFileSync(schemaPath, 'utf8'))
    shadow.exec('BEGIN IMMEDIATE')

    const importedAt = new Date().toISOString()

    // Copy source tables whose shape survives unchanged.
    for (const row of legacy.prepare('SELECT key, value FROM app_meta').all()) {
      shadow.prepare('INSERT OR REPLACE INTO app_meta(key, value) VALUES (?, ?)').run(row.key, row.value)
    }
    shadow.prepare("INSERT OR REPLACE INTO app_meta(key, value) VALUES ('schema_version', '2')").run()

    for (const row of legacy.prepare('SELECT key, label, description, sort_order FROM categories').all()) {
      shadow.prepare('INSERT INTO categories(key, label, description, sort_order) VALUES (?, ?, ?, ?)')
        .run(row.key, row.label, row.description, row.sort_order)
    }
    for (const row of legacy.prepare('SELECT name, sort_order, kind FROM districts').all()) {
      shadow.prepare('INSERT INTO districts(name, sort_order, kind) VALUES (?, ?, ?)')
        .run(row.name, row.sort_order, row.kind)
    }
    for (const row of legacy.prepare('SELECT id, name, kind, cells, rows FROM source_tabs').all()) {
      shadow.prepare('INSERT INTO source_tabs(id, name, kind, cells, rows) VALUES (?, ?, ?, ?, ?)')
        .run(row.id, row.name, row.kind, row.cells, row.rows)
    }
    for (const row of legacy.prepare(`
      SELECT id, source_row, method, name, icon, example, description, raw FROM tips
    `).all()) {
      shadow.prepare(`
        INSERT INTO tips(id, source_row, method, name, icon, example, description, raw)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.source_row, row.method, row.name, row.icon, row.example, row.description, row.raw)
    }
    for (const row of legacy.prepare(`
      SELECT id, store, action, district, source_row, matched_place_id, raw FROM actions
    `).all()) {
      shadow.prepare(`
        INSERT INTO actions(id, store, action, district, source_row, matched_place_id, raw)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(row.id, row.store, row.action, row.district, row.source_row, row.matched_place_id, row.raw)
    }
    for (const row of legacy.prepare(`
      SELECT id, name, normalized_name, district, likes, source_row FROM likes_entries
    `).all()) {
      shadow.prepare(`
        INSERT INTO likes_entries(id, name, normalized_name, district, likes, source_row)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(row.id, row.name, row.normalized_name, row.district, row.likes, row.source_row)
    }
    for (const row of legacy.prepare('SELECT kind, position, payload FROM about_notes ORDER BY id').all()) {
      shadow.prepare('INSERT INTO about_notes(kind, position, payload) VALUES (?, ?, ?)')
        .run(row.kind, row.position, row.payload)
    }

    const places = legacy.prepare('SELECT * FROM places ORDER BY sort_order ASC, id ASC').all()
    const insertShop = shadow.prepare(`
      INSERT INTO shops(
        id, name, normalized_name, district, address, category, scope, brand,
        search_text, sort_order, status, origin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 'sheet')
    `)
    const insertRecommendation = shadow.prepare(`
      INSERT INTO recommendations(
        id, shop_id, origin, user_id, recommender_name, source_tab, source_row,
        item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
        source_feedback_count, source_praise, source_criticism,
        source_likes_sheet, source_likes_log, source_checkins,
        sort_order, raw, status, published_at
      ) VALUES (
        ?, ?, 'sheet', NULL, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?,
        ?, ?, 'published', ?
      )
    `)

    const recommendationShops = new Map()
    const shopsByGroup = new Map()
    for (const place of places) {
      const address = String(place.address ?? '').trim()
      const brandLevel = (place.category === 'drink' || place.category === 'snack') && !address
      const groupKey = brandLevel
        ? `${place.category}|brand|${place.normalized_name}`
        : `${place.category}|branch|${place.normalized_name}|${place.district ?? ''}|${address}`
      let group = shopsByGroup.get(groupKey)
      if (!group) {
        group = { groupKey, brandLevel, rows: [] }
        shopsByGroup.set(groupKey, group)
      }
      group.rows.push(place)
    }

    for (const group of [...shopsByGroup.values()].sort((a, b) => a.rows[0].sort_order - b.rows[0].sort_order)) {
      const first = group.rows[0]
      const shopId = stableId('sheet-shop', group.groupKey)
      const name = first.name
      const address = group.brandLevel ? null : nullableText(first.address)
      const shop = {
        id: shopId,
        name,
        normalized_name: first.normalized_name,
        district: group.brandLevel ? null : (first.district || null),
        address,
        category: first.category,
        scope: group.brandLevel ? 'brand' : 'branch',
        brand: group.brandLevel ? name : null,
        search_text: normalizeText([
          name,
          ...group.rows.map((row) => row.search_text ?? ''),
        ].join(' | ')),
        sort_order: Math.min(...group.rows.map((row) => row.sort_order)),
        rows: group.rows,
      }
      recommendationShops.set(group.groupKey, shop)
      insertShop.run(
        shop.id, shop.name, shop.normalized_name, shop.district, shop.address,
        shop.category, shop.scope, shop.brand, shop.search_text, shop.sort_order,
      )
    }

    for (const group of shopsByGroup.values()) {
      const shop = recommendationShops.get(group.groupKey)
      for (const place of group.rows) {
        insertRecommendation.run(
          place.id,
          shop.id,
          nullableText(place.recommender),
          place.source_tab,
          place.source_row,
          place.item ?? null,
          nullableText(place.address),
          place.dishes ?? null,
          place.price ?? null,
          place.notes ?? '[]',
          place.good_notes ?? '[]',
          place.bad_notes ?? '[]',
          place.extra_notes ?? '[]',
          place.feedback_count ?? 0,
          place.praise ?? 0,
          place.criticism ?? 0,
          place.likes_sheet ?? 0,
          place.likes_log ?? 0,
          place.checkins ?? 0,
          place.sort_order ?? 0,
          place.raw ?? 'null',
          importedAt,
        )
      }
    }

    const warnings = legacy.prepare('SELECT * FROM warnings ORDER BY source_row ASC').all()
    const specificWarningGroups = new Map()
    for (const warning of warnings) {
      if (reportTargetKind(warning) !== 'shop') continue
      const groupKey = `${warning.normalized_name}|${String(warning.address ?? '').trim()}`
      let group = specificWarningGroups.get(groupKey)
      if (!group) {
        group = { groupKey, rows: [] }
        specificWarningGroups.set(groupKey, group)
      }
      group.rows.push(warning)
    }

    const warningShopByGroup = new Map()
    for (const group of [...specificWarningGroups.values()].sort((a, b) => a.rows[0].source_row - b.rows[0].source_row)) {
      const first = group.rows[0]
      const shopId = stableId('sheet-warning-shop', group.groupKey)
      const name = first.name
      const address = nullableText(first.address)
      const searchText = normalizeText([
        name,
        ...group.rows.flatMap((warning) => [
          warning.address, warning.avoid_dishes, warning.feedback, warning.reporter, warning.extra,
        ]),
      ].filter(Boolean).join(' | '))
      const shop = {
        id: shopId,
        name,
        normalized_name: first.normalized_name,
        district: null,
        address,
        category: null,
        scope: 'branch',
        brand: null,
        search_text: searchText,
        sort_order: 100000 + first.source_row,
      }
      warningShopByGroup.set(group.groupKey, shop)
      insertShop.run(
        shop.id, shop.name, shop.normalized_name, shop.district, shop.address,
        shop.category, shop.scope, shop.brand, shop.search_text, shop.sort_order,
      )
    }

    const insertReport = shadow.prepare(`
      INSERT INTO reports(
        id, origin, target_kind, shop_id, target_label, target_normalized,
        name, normalized_name, address, avoid_dishes, reporter_user_id, reporter_name,
        image, feedback, extra, source_tab, source_row, raw, status, published_at
      ) VALUES (
        ?, 'sheet', ?, ?, ?, ?,
        ?, ?, ?, ?, NULL, ?,
        ?, ?, ?, ?, ?, ?, 'published', ?
      )
    `)

    for (const warning of warnings) {
      const kind = reportTargetKind(warning)
      let shopId = null
      let targetLabel = warning.name
      if (kind === 'shop') {
        const groupKey = `${warning.normalized_name}|${String(warning.address ?? '').trim()}`
        const shop = warningShopByGroup.get(groupKey)
        shopId = shop.id
        targetLabel = shop.name
      }
      insertReport.run(
        warning.id,
        kind,
        shopId,
        targetLabel,
        warning.normalized_name,
        warning.name,
        warning.normalized_name,
        nullableText(warning.address),
        nullableText(warning.avoid_dishes),
        nullableText(warning.reporter),
        nullableText(warning.image),
        nullableText(warning.feedback),
        nullableText(warning.extra),
        WARNING_SHEET,
        warning.source_row,
        warning.raw ?? 'null',
        importedAt,
      )
    }

    shadow.exec('COMMIT')
    shadow.close()
    shadow = null
    legacy.close()
    legacy = null

    // Replace the target only after the shadow database is complete and valid.
    if (existsSync(dbPath)) rmSync(dbPath, { force: true })
    rmSync(`${dbPath}-wal`, { force: true })
    rmSync(`${dbPath}-shm`, { force: true })
    renameSync(shadowPath, dbPath)

    return {
      shops: shopsByGroup.size + specificWarningGroups.size,
      recommendations: places.length,
      reports: warnings.length,
      blackOnlyShops: specificWarningGroups.size,
      brandShops: [...shopsByGroup.values()].filter((group) => group.brandLevel).length,
    }
  } finally {
    try { shadow?.close() } catch { /* ignore */ }
    try { legacy?.close() } catch { /* ignore */ }
    rmSync(stagingDir, { recursive: true, force: true })
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const result = buildV2Database()
  console.log('已构建 v2 数据库：')
  console.log(`  shops=${result.shops} (brand=${result.brandShops}, blackOnly=${result.blackOnlyShops})`)
  console.log(`  recommendations=${result.recommendations} reports=${result.reports}`)
  console.log(`  file=${DEFAULT_DATABASE}`)
}
