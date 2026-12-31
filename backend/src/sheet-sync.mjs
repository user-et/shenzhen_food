/**
 * Pure Web Standard incremental Tencent Docs auto-sync engine.
 *
 * Zero `node:*` imports — works identically in Cloudflare Workers (D1 + R2),
 * Cloudflare Pages Functions, and Node.js (SQLite).
 *
 * Guarantees (closing #55/#56/#62 P1/P2 audit items):
 * - Unchanged document content (`source_content_hash` match) executes 0 DB writes
 *   (1 D1 SELECT total).
 * - Statement 0 of the atomic write batch is a compare-and-swap (CAS) guard on
 *   `app_meta.source_content_hash` so concurrent writers (e.g. two Worker isolates
 *   or Worker + GH Actions) atomically roll back with 409 `sync_conflict` instead
 *   of stacking conflicting writes.
 * - `sort_order` updates ALWAYS write absolute values (`CASE id WHEN ? THEN ?`),
 *   never relative `sort_order + ?` deltas.
 * - Previously `hidden` source shops automatically revive to `active` when they
 *   reappear in the source sheet; only `status = 'merged'` (and its `merged_into`)
 *   is preserved across syncs. Non-merged shops upsert BEFORE `BRAND_ALIASES`
 *   `merged` stubs to satisfy FK constraints.
 * - Mass-hide safety threshold blocks accidental deletion of >25% (and >10 rows)
 *   of active source shops or recommendations unless `force: true` is passed.
 * - Removes deleted `SOURCE_APP_META_KEYS` (such as cleared `summary_note`) while
 *   retaining runtime keys (`last_sync_*`).
 * - Budget guard verifies TOTAL write batch length (including CAS + app_meta)
 *   against `DEFAULT_D1_MAX_WRITE_STATEMENTS = 37` (1 session SELECT + 1 hash
 *   SELECT + 11 diff SELECTs + <=37 writes = <=50 total D1 queries) BEFORE any write.
 * - Uses `formatUserRecommendationSearchText` and `formatShopBaseSearchText` from
 *   `database/lib/sheet-normalize.mjs` as the single source of truth for `search_text`.
 * - Preserves all community, guest, review, source-review, WeChat, and audit tables
 *   and never logs, stores, or returns `TENCENT_DOCS_COOKIE`.
 */
import { DEFAULT_DOC_ID, fetchSheetSnapshot } from '../../database/lib/sheet-fetch-web.mjs'
import {
  SOURCE_APP_META_KEYS,
  formatShopBaseSearchText,
  formatUserRecommendationSearchText,
  normalizeSheetToV2,
} from '../../database/lib/sheet-normalize.mjs'
import { chunkArray as chunk } from './repository-sql.mjs'

export const SNAPSHOT_PREFIX = 'snapshots/'
export const LATEST_META_KEY = 'snapshots/latest-meta.json'
// 1 auth/session SELECT + 1 hash SELECT + 11 diff SELECTs + 37 writes = 50 D1 queries max.
export const DEFAULT_D1_MAX_WRITE_STATEMENTS = 37

const DOC_ID_RE = /^[A-Za-z0-9_-]{8,64}$/
const MAX_PARAMS_PER_STATEMENT = 95

const activeSyncLocks = new Set()
const runtimeStatusCache = new Map()

function syncError(status, code, message, details = null) {
  const error = new Error(message)
  error.status = status
  error.code = code
  error.expose = true
  if (details) error.details = details
  return error
}

export function isValidDocId(value) {
  return typeof value === 'string' && DOC_ID_RE.test(value.trim())
}

export function isSyncInProgress(lockKey = 'default') {
  return activeSyncLocks.has(lockKey)
}

function zeroSummary() {
  return {
    shops: { inserted: 0, updated: 0, hidden: 0, revived: 0 },
    recommendations: { inserted: 0, updated: 0, hidden: 0 },
    reports: { inserted: 0, updated: 0, hidden: 0 },
    referenceTablesUpdated: 0,
    statementCount: 0,
  }
}

function sameVal(a, b) {
  return (a ?? null) === (b ?? null)
}

function rowsDiffer(a, b, fields) {
  if (!a || !b) return true
  for (const field of fields) {
    if (!sameVal(a[field], b[field])) return true
  }
  return false
}

function buildMultiRowUpsert(table, columns, rows, conflictTarget, updateClauses) {
  if (rows.length === 0) return []
  const maxRows = Math.max(1, Math.floor(MAX_PARAMS_PER_STATEMENT / columns.length))
  const colList = columns.map((c) => `"${c}"`).join(', ')
  const rowPlaceholder = `(${columns.map(() => '?').join(', ')})`
  const updateClause = updateClauses.length > 0
    ? `ON CONFLICT(${conflictTarget}) DO UPDATE SET ${updateClauses.join(', ')}`
    : `ON CONFLICT(${conflictTarget}) DO NOTHING`

  const statements = []
  for (const batch of chunk(rows, maxRows)) {
    const placeholders = batch.map(() => rowPlaceholder).join(', ')
    const params = []
    for (const row of batch) {
      for (const col of columns) params.push(row[col] ?? null)
    }
    statements.push({
      sql: `INSERT INTO "${table}" (${colList}) VALUES ${placeholders} ${updateClause}`,
      params,
      mode: 'run',
    })
  }
  return statements
}

function buildChunkedDeleteById(table, pkColumn, ids) {
  if (ids.length === 0) return []
  const statements = []
  for (const batch of chunk(ids, 50)) {
    statements.push({
      sql: `DELETE FROM "${table}" WHERE "${pkColumn}" IN (${batch.map(() => '?').join(',')})`,
      params: batch,
      mode: 'run',
    })
  }
  return statements
}

function buildChunkedHide(table, ids, updatedAt) {
  if (ids.length === 0) return []
  const statements = []
  for (const batch of chunk(ids, 50)) {
    statements.push({
      sql: `UPDATE "${table}" SET status = 'hidden', updated_at = ? WHERE id IN (${batch.map(() => '?').join(',')})`,
      params: [updatedAt, ...batch],
      mode: 'run',
    })
  }
  return statements
}

/**
 * Write ABSOLUTE `sort_order` values (never relative deltas) using parameterized
 * `CASE id WHEN ? THEN ? ... END WHERE id IN (...)` (<= 31 rows = 94 params <= 95).
 */
function buildAbsoluteSortOrderUpdates(table, rows, updatedAt) {
  if (rows.length === 0) return []
  const statements = []
  for (const batch of chunk(rows, 31)) {
    const whenClauses = batch.map(() => 'WHEN ? THEN ?').join(' ')
    const inPlaceholders = batch.map(() => '?').join(',')
    const params = []
    for (const item of batch) {
      params.push(item.id, item.sort_order)
    }
    params.push(updatedAt)
    for (const item of batch) {
      params.push(item.id)
    }
    statements.push({
      sql: `UPDATE "${table}" SET sort_order = CASE id ${whenClauses} ELSE sort_order END, updated_at = ? WHERE id IN (${inPlaceholders})`,
      params,
      mode: 'run',
    })
  }
  return statements
}

/**
 * Atomic compare-and-swap (CAS) statement placed at index 0 of the write batch.
 * If another process changed `app_meta.source_content_hash` since our read,
 * `SELECT 'source_content_hash', NULL` produces 1 row and violates `app_meta.value NOT NULL`,
 * aborting and rolling back the entire D1/SQLite batch transaction with 0 partial writes.
 */
function buildHashCasGuardStatement(expectedHash) {
  if (expectedHash === null || expectedHash === undefined) {
    return {
      sql: `
        INSERT INTO app_meta(key, value)
        SELECT 'source_content_hash', NULL
        WHERE EXISTS (SELECT 1 FROM app_meta WHERE key = 'source_content_hash')
      `,
      params: [],
      mode: 'run',
    }
  }
  return {
    sql: `
      INSERT INTO app_meta(key, value)
      SELECT 'source_content_hash', NULL
      WHERE EXISTS (
        SELECT 1 FROM app_meta
        WHERE key = 'source_content_hash' AND value <> ?
      )
    `,
    params: [expectedHash],
    mode: 'run',
  }
}

function isCasConflictError(error) {
  const msg = String(error?.message ?? '')
  return /NOT NULL constraint failed:\s*app_meta\.value/i.test(msg)
    || /UNIQUE constraint failed:\s*app_meta\.key/i.test(msg)
}

function diffKeyedReferenceTable({ table, pk, columns, incoming, existingRows }) {
  const existingByPk = new Map(existingRows.map((row) => [row[pk], row]))
  const incomingPks = new Set()
  const toUpsert = []

  for (const row of incoming) {
    incomingPks.add(row[pk])
    const prev = existingByPk.get(row[pk])
    if (!prev || rowsDiffer(prev, row, columns)) {
      toUpsert.push(row)
    }
  }

  const toDelete = []
  for (const prev of existingRows) {
    if (!incomingPks.has(prev[pk])) toDelete.push(prev[pk])
  }

  if (toUpsert.length === 0 && toDelete.length === 0) {
    return { changed: false, statements: [] }
  }

  const updateClauses = columns
    .filter((c) => c !== pk)
    .map((c) => `"${c}" = excluded."${c}"`)
  const statements = [
    ...buildChunkedDeleteById(table, pk, toDelete),
    ...buildMultiRowUpsert(table, columns, toUpsert, `"${pk}"`, updateClauses),
  ]
  return { changed: true, statements }
}

function diffAboutNotes(incoming, existingRows) {
  const sameLength = incoming.length === existingRows.length
  let identical = sameLength
  if (identical) {
    for (let i = 0; i < incoming.length; i += 1) {
      if (
        incoming[i].kind !== existingRows[i].kind
        || incoming[i].position !== existingRows[i].position
        || incoming[i].payload !== existingRows[i].payload
      ) {
        identical = false
        break
      }
    }
  }
  if (identical) return { changed: false, statements: [] }

  const statements = [{ sql: 'DELETE FROM about_notes', params: [], mode: 'run' }]
  const maxRows = Math.floor(MAX_PARAMS_PER_STATEMENT / 3)
  for (const batch of chunk(incoming, maxRows)) {
    const placeholders = batch.map(() => '(?, ?, ?)').join(', ')
    const params = []
    for (const row of batch) {
      params.push(row.kind, row.position, row.payload)
    }
    statements.push({
      sql: `INSERT INTO about_notes(kind, position, payload) VALUES ${placeholders}`,
      params,
      mode: 'run',
    })
  }
  return { changed: true, statements }
}

async function readR2LatestMeta(r2) {
  if (!r2 || typeof r2.get !== 'function') return null
  try {
    const obj = await r2.get(LATEST_META_KEY)
    if (!obj) return null
    const parsed = await obj.json()
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function writeR2Json(r2, key, data) {
  if (!r2 || typeof r2.put !== 'function') return false
  try {
    await r2.put(key, JSON.stringify(data), {
      httpMetadata: {
        contentType: 'application/json; charset=utf-8',
        cacheControl: 'no-store',
      },
    })
    return true
  } catch {
    return false
  }
}

function formatSnapshotKey(date) {
  const stamp = date.toISOString().replace(/[-:.]/g, '')
  return `${SNAPSHOT_PREFIX}sheet-${stamp}.json`
}

/**
 * Return current sync status and configuration capabilities (never exposes secrets).
 */
export async function getSyncStatus(adapter, {
  r2 = null,
  docId = DEFAULT_DOC_ID,
  autoSyncEnabled = false,
  intervalHours = null,
  cookieConfigured = false,
  lockKey = 'default',
} = {}) {
  const metaRows = await adapter.all(`
    SELECT key, value FROM app_meta
    WHERE key IN (
      'doc_id', 'source_content_hash', 'imported_at',
      'last_sync_at', 'last_sync_status', 'last_sync_summary'
    )
  `)
  const meta = Object.fromEntries(metaRows.map((row) => [row.key, row.value]))
  const r2Meta = await readR2LatestMeta(r2)
  const memMeta = runtimeStatusCache.get(lockKey) ?? null

  let lastSummary = null
  if (meta.last_sync_summary) {
    try { lastSummary = JSON.parse(meta.last_sync_summary) } catch { /* ignore */ }
  }
  if (!lastSummary && r2Meta?.lastSummary) lastSummary = r2Meta.lastSummary
  if (!lastSummary && memMeta?.lastSummary) lastSummary = memMeta.lastSummary

  const lastSyncedAt = meta.last_sync_at || r2Meta?.lastSyncedAt || meta.imported_at || null
  const lastCheckedAt = memMeta?.lastCheckedAt || r2Meta?.lastCheckedAt || lastSyncedAt || null
  const lastStatus = memMeta?.lastStatus || r2Meta?.lastStatus || meta.last_sync_status || null
  const lastError = memMeta?.lastError ?? r2Meta?.lastError ?? null

  return {
    docId: docId || meta.doc_id || DEFAULT_DOC_ID,
    autoSyncEnabled: Boolean(autoSyncEnabled),
    intervalHours: Number.isFinite(intervalHours) ? intervalHours : null,
    inProgress: activeSyncLocks.has(lockKey),
    sourceContentHash: meta.source_content_hash || null,
    lastCheckedAt,
    lastSyncedAt,
    lastStatus,
    lastSummary,
    lastError,
    r2Configured: Boolean(r2 && typeof r2.put === 'function'),
    cookieConfigured: Boolean(cookieConfigured),
  }
}

/**
 * Fetch (or accept) a Tencent Docs snapshot, compare its canonical `contentHash`
 * against `app_meta.source_content_hash`, and apply minimal incremental diff SQL.
 */
export async function syncSheetToDatabase(adapter, {
  docId = DEFAULT_DOC_ID,
  cookie = '',
  snapshot = null,
  force = false,
  fetchImpl = globalThis.fetch,
  timeoutMs = 30_000,
  r2 = null,
  lockKey = 'default',
  maxStatements = adapter?.dialect === 'd1' ? DEFAULT_D1_MAX_WRITE_STATEMENTS : Infinity,
  beforeWrite = null,
  now = new Date(),
  allowMissingTabs = false,
} = {}) {
  const resolvedDocId = String(docId || DEFAULT_DOC_ID).trim()
  if (!snapshot && !isValidDocId(resolvedDocId)) {
    throw syncError(400, 'invalid_doc_id', '无效的腾讯文档 ID')
  }
  if (activeSyncLocks.has(lockKey)) {
    throw syncError(409, 'sync_in_progress', '同步任务正在进行中，请稍候')
  }

  activeSyncLocks.add(lockKey)
  const checkedAt = now.toISOString()

  try {
    const rawSnapshot = snapshot ?? await fetchSheetSnapshot({
      docId: resolvedDocId,
      cookie,
      fetchImpl,
      timeoutMs,
    })

    const normalized = await normalizeSheetToV2(rawSnapshot, {
      importedAt: checkedAt,
      allowMissingTabs,
    })
    const contentHash = normalized.contentHash

    // 1 single D1 SELECT to check whether source content actually changed.
    const existingHashRow = await adapter.first(
      "SELECT value FROM app_meta WHERE key = 'source_content_hash'",
    )
    const existingHash = existingHashRow?.value ?? null

    if (!force && existingHash && existingHash === contentHash) {
      const prevMeta = (await readR2LatestMeta(r2)) ?? runtimeStatusCache.get(lockKey) ?? {}
      const updatedMeta = {
        ...prevMeta,
        docId: rawSnapshot.docId || resolvedDocId,
        sourceContentHash: contentHash,
        lastCheckedAt: checkedAt,
        lastStatus: 'unchanged',
        lastError: null,
      }
      runtimeStatusCache.set(lockKey, updatedMeta)
      await writeR2Json(r2, LATEST_META_KEY, updatedMeta)
      return {
        status: 'unchanged',
        changed: false,
        skipped: true,
        docId: rawSnapshot.docId || resolvedDocId,
        contentHash,
        checkedAt,
        syncedAt: prevMeta.lastSyncedAt ?? null,
        summary: zeroSummary(),
        r2SnapshotKey: null,
      }
    }

    // Content changed (or forced): read current source state in 1 batched call (11 SELECTs).
    const [
      appMetaBatch,
      categoriesBatch,
      districtsBatch,
      sourceTabsBatch,
      tipsBatch,
      actionsBatch,
      likesBatch,
      aboutNotesBatch,
      shopsBatch,
      recsBatch,
      reportsBatch,
    ] = await adapter.batch([
      { sql: 'SELECT key, value FROM app_meta', mode: 'all' },
      { sql: 'SELECT key, label, description, sort_order FROM categories', mode: 'all' },
      { sql: 'SELECT name, sort_order, kind FROM districts', mode: 'all' },
      { sql: 'SELECT id, name, kind, cells, rows FROM source_tabs', mode: 'all' },
      { sql: 'SELECT id, source_row, method, name, icon, example, description, raw FROM tips', mode: 'all' },
      { sql: 'SELECT id, store, action, district, source_row, matched_place_id, raw FROM actions', mode: 'all' },
      { sql: 'SELECT id, name, normalized_name, district, likes, source_row FROM likes_entries', mode: 'all' },
      { sql: 'SELECT kind, position, payload FROM about_notes ORDER BY id ASC', mode: 'all' },
      {
        sql: `
          SELECT id, name, normalized_name, district, address, category, scope, brand,
                 search_text, sort_order, status, merged_into, origin
          FROM shops
        `,
        mode: 'all',
      },
      {
        sql: `
          SELECT id, shop_id, origin, recommender_name, source_tab, source_row,
                 item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
                 source_feedback_count, source_praise, source_criticism,
                 source_likes_sheet, source_likes_log, source_checkins,
                 sort_order, raw, status
          FROM recommendations
        `,
        mode: 'all',
      },
      {
        sql: `
          SELECT id, origin, target_kind, shop_id, target_label, target_normalized,
                 name, normalized_name, address, avoid_dishes, reporter_user_id,
                 reporter_name, image, feedback, extra, source_tab, source_row, raw, status
          FROM reports
        `,
        mode: 'all',
      },
    ])

    const existingAppMeta = new Map(appMetaBatch.results.map((r) => [r.key, r.value]))
    const expectedHashAtRead = existingAppMeta.get('source_content_hash') ?? null
    const existingShops = new Map(shopsBatch.results.map((r) => [r.id, r]))
    const existingRecs = new Map(recsBatch.results.map((r) => [r.id, r]))
    const existingReports = new Map(reportsBatch.results.map((r) => [r.id, r]))

    // Group surviving published user recommendations and reports by shop_id.
    const userRecsByShop = new Map()
    const userPublishedReportShops = new Set()
    for (const rec of recsBatch.results) {
      if (rec.origin === 'user' && rec.status === 'published') {
        const list = userRecsByShop.get(rec.shop_id) ?? []
        list.push(rec)
        userRecsByShop.set(rec.shop_id, list)
      }
    }
    for (const rep of reportsBatch.results) {
      if (rep.origin === 'user' && rep.status === 'published' && rep.shop_id) {
        userPublishedReportShops.add(rep.shop_id)
      }
    }

    // Validate no sheet ID collides with a community-origin row.
    for (const [rows, existingMap, label] of [
      [normalized.shops, existingShops, '源店铺'],
      [normalized.recommendations, existingRecs, '源推荐'],
      [normalized.reports, existingReports, '源避雷'],
    ]) {
      for (const item of rows) {
        const prev = existingMap.get(item.id)
        if (prev && prev.origin !== 'sheet') {
          throw syncError(409, 'id_conflict', `${label} id 与社区记录冲突：${item.id}`)
        }
      }
    }

    const summary = zeroSummary()

    // 1. Diff shops (incorporating user recommendations via single-source helper,
    //    reviving previously hidden source shops, preserving `merged` status, and
    //    splitting non-merged vs BRAND_ALIASES merged stubs for FK order).
    const incomingShopIds = new Set()
    const nonMergedShopsToUpsert = []
    const mergedStubsToUpsert = []
    const shopSortUpdates = []
    const SHOP_CONTENT_FIELDS = [
      'name', 'normalized_name', 'district', 'address', 'category',
      'scope', 'brand', 'search_text',
    ]

    for (const shop of normalized.shops) {
      incomingShopIds.add(shop.id)
      const userRecs = userRecsByShop.get(shop.id) ?? []
      const userExtras = userRecs
        .map((r) => formatUserRecommendationSearchText(r, shop.category))
        .filter(Boolean)
      const effectiveSearchText = userExtras.length > 0
        ? [shop.search_text || '', ...userExtras].filter(Boolean).join(' | ')
        : shop.search_text

      const nextRow = { ...shop, search_text: effectiveSearchText, updated_at: checkedAt }
      const targetList = nextRow.status === 'merged' ? mergedStubsToUpsert : nonMergedShopsToUpsert
      const prev = existingShops.get(shop.id)
      if (!prev) {
        targetList.push(nextRow)
        summary.shops.inserted += 1
      } else {
        const needsRevive = prev.status === 'hidden' && nextRow.status !== 'hidden'
        const statusOrMergeChanged = prev.status !== 'merged'
          && (!sameVal(prev.status, nextRow.status) || !sameVal(prev.merged_into, nextRow.merged_into))
        const contentChanged = rowsDiffer(prev, nextRow, SHOP_CONTENT_FIELDS)
        if (needsRevive || statusOrMergeChanged || contentChanged) {
          targetList.push(nextRow)
          if (needsRevive) summary.shops.revived += 1
          if (contentChanged || statusOrMergeChanged) summary.shops.updated += 1
        } else if (!sameVal(prev.sort_order, nextRow.sort_order)) {
          shopSortUpdates.push({ id: shop.id, sort_order: nextRow.sort_order })
        }
      }
    }

    // 2. Diff recommendations (absolute sort_order updates; hide removed).
    const incomingRecIds = new Set()
    const recsToUpsert = []
    const recSortUpdates = []
    const REC_CONTENT_FIELDS = [
      'shop_id', 'recommender_name', 'source_tab', 'source_row',
      'item', 'address', 'dishes', 'price', 'notes', 'good_notes', 'bad_notes', 'extra_notes',
      'source_feedback_count', 'source_praise', 'source_criticism',
      'source_likes_sheet', 'source_likes_log', 'source_checkins',
      'raw', 'status',
    ]
    for (const rec of normalized.recommendations) {
      incomingRecIds.add(rec.id)
      const nextRow = { ...rec, status: 'published', updated_at: checkedAt }
      const prev = existingRecs.get(rec.id)
      if (!prev) {
        recsToUpsert.push(nextRow)
        summary.recommendations.inserted += 1
      } else if (rowsDiffer(prev, nextRow, REC_CONTENT_FIELDS)) {
        recsToUpsert.push(nextRow)
        summary.recommendations.updated += 1
      } else if (!sameVal(prev.sort_order, nextRow.sort_order)) {
        recSortUpdates.push({ id: rec.id, sort_order: nextRow.sort_order })
      }
    }
    const recsToHide = []
    let existingPublishedSheetRecs = 0
    for (const prev of recsBatch.results) {
      if (prev.origin === 'sheet' && prev.status === 'published') {
        existingPublishedSheetRecs += 1
        if (!incomingRecIds.has(prev.id)) recsToHide.push(prev.id)
      }
    }
    summary.recommendations.hidden = recsToHide.length

    // 3. Diff reports (upsert changed/new; hide removed source reports).
    const incomingReportIds = new Set()
    const reportsToUpsert = []
    const REPORT_DIFF_FIELDS = [
      'target_kind', 'shop_id', 'target_label', 'target_normalized',
      'name', 'normalized_name', 'address', 'avoid_dishes', 'reporter_user_id',
      'reporter_name', 'image', 'feedback', 'extra', 'source_tab', 'source_row', 'raw', 'status',
    ]
    for (const rep of normalized.reports) {
      incomingReportIds.add(rep.id)
      const nextRow = { ...rep, status: 'published', updated_at: checkedAt }
      const prev = existingReports.get(rep.id)
      if (!prev) {
        reportsToUpsert.push(nextRow)
        summary.reports.inserted += 1
      } else if (rowsDiffer(prev, nextRow, REPORT_DIFF_FIELDS)) {
        reportsToUpsert.push(nextRow)
        summary.reports.updated += 1
      }
    }
    const reportsToHide = []
    for (const prev of reportsBatch.results) {
      if (prev.origin === 'sheet' && prev.status === 'published' && !incomingReportIds.has(prev.id)) {
        reportsToHide.push(prev.id)
      }
    }
    summary.reports.hidden = reportsToHide.length

    // 4. Identify orphaned source shops to hide and disappeared source shops with user recs to reindex.
    const shopsToHide = []
    const orphanSearchUpdates = []
    let existingActiveSheetShops = 0
    for (const prev of shopsBatch.results) {
      if (prev.origin !== 'sheet') continue
      if (prev.status === 'active') existingActiveSheetShops += 1
      if (incomingShopIds.has(prev.id)) continue
      const survivingUserRecs = userRecsByShop.get(prev.id) ?? []
      const hasUserReports = userPublishedReportShops.has(prev.id)
      if (survivingUserRecs.length === 0 && !hasUserReports) {
        if (prev.status === 'active') shopsToHide.push(prev.id)
      } else if (survivingUserRecs.length > 0) {
        const base = formatShopBaseSearchText(prev)
        const extras = survivingUserRecs
          .map((r) => formatUserRecommendationSearchText(r, prev.category))
          .filter(Boolean)
        const rebuiltSearch = [base, ...extras].filter(Boolean).join(' | ')
        if (rebuiltSearch !== prev.search_text) {
          orphanSearchUpdates.push({ id: prev.id, search_text: rebuiltSearch })
        }
      }
    }
    summary.shops.hidden = shopsToHide.length

    // Mass-hide safety guard (prevents incomplete upstream fetch or renamed tab from wiping visibility).
    if (!force) {
      const shopHideThreshold = Math.max(10, Math.ceil(existingActiveSheetShops * 0.25))
      const recHideThreshold = Math.max(10, Math.ceil(existingPublishedSheetRecs * 0.25))
      const massShopHide = existingActiveSheetShops >= 10 && shopsToHide.length > shopHideThreshold
      const massRecHide = existingPublishedSheetRecs >= 10 && recsToHide.length > recHideThreshold
      if (massShopHide || massRecHide) {
        throw syncError(
          422,
          'sync_mass_hide_blocked',
          `检测到异常大面积隐藏（将隐藏 ${shopsToHide.length} 家源店铺、${recsToHide.length} 条源推荐），已中止写入；如确认源表确实大量删除请传 force=true 执行`,
          {
            shopsToHide: shopsToHide.length,
            existingActiveSheetShops,
            recsToHide: recsToHide.length,
            existingPublishedSheetRecs,
          },
        )
      }
    }

    // 5. Diff all 7 reference tables (0 SQL emitted for unchanged tables).
    const keyedRefSpecs = [
      ['categories', 'key', ['key', 'label', 'description', 'sort_order'], normalized.categories, categoriesBatch.results],
      ['districts', 'name', ['name', 'sort_order', 'kind'], normalized.districts, districtsBatch.results],
      ['source_tabs', 'id', ['id', 'name', 'kind', 'cells', 'rows'], normalized.sourceTabs, sourceTabsBatch.results],
      ['tips', 'id', ['id', 'source_row', 'method', 'name', 'icon', 'example', 'description', 'raw'], normalized.tips, tipsBatch.results],
      ['actions', 'id', ['id', 'store', 'action', 'district', 'source_row', 'matched_place_id', 'raw'], normalized.actions, actionsBatch.results],
      ['likes_entries', 'id', ['id', 'name', 'normalized_name', 'district', 'likes', 'source_row'], normalized.likesEntries, likesBatch.results],
    ]
    const refDiffs = [
      ...keyedRefSpecs.map(([table, pk, columns, incoming, existingRows]) =>
        diffKeyedReferenceTable({ table, pk, columns, incoming, existingRows })),
      diffAboutNotes(normalized.aboutNotes, aboutNotesBatch.results),
    ]
    const refStatements = []
    for (const diff of refDiffs) {
      if (diff.changed) {
        summary.referenceTablesUpdated += 1
        refStatements.push(...diff.statements)
      }
    }

    // 6. Assemble atomic write batch (index 0 = CAS guard!).
    const writeStatements = []

    // Statement 0: atomic cross-process CAS guard on app_meta.source_content_hash.
    writeStatements.push(buildHashCasGuardStatement(expectedHashAtRead))

    // Hide disappeared source recs/reports BEFORE upserts to avoid (source_tab, source_row) unique collision.
    writeStatements.push(...buildChunkedHide('recommendations', recsToHide, checkedAt))
    writeStatements.push(...buildChunkedHide('reports', reportsToHide, checkedAt))

    // Upsert non-merged shops FIRST, then BRAND_ALIASES merged stubs (satisfies FK merged_into -> shops.id).
    // Conflict rule revives previously hidden source shops back to active while preserving merged shops!
    const SHOP_COLUMNS = [
      'id', 'name', 'normalized_name', 'district', 'address', 'category',
      'scope', 'brand', 'search_text', 'sort_order', 'status', 'merged_into',
      'origin', 'created_by_user_id', 'created_at', 'updated_at',
    ]
    const SHOP_UPDATE_CLAUSES = [
      '"name" = excluded."name"',
      '"normalized_name" = excluded."normalized_name"',
      '"district" = excluded."district"',
      '"address" = excluded."address"',
      '"category" = excluded."category"',
      '"scope" = excluded."scope"',
      '"brand" = excluded."brand"',
      '"search_text" = excluded."search_text"',
      '"sort_order" = excluded."sort_order"',
      '"status" = CASE WHEN "shops"."status" = \'merged\' THEN \'merged\' ELSE excluded."status" END',
      '"merged_into" = CASE WHEN "shops"."status" = \'merged\' THEN "shops"."merged_into" ELSE excluded."merged_into" END',
      '"updated_at" = excluded."updated_at"',
    ]
    writeStatements.push(...buildMultiRowUpsert('shops', SHOP_COLUMNS, nonMergedShopsToUpsert, 'id', SHOP_UPDATE_CLAUSES))
    writeStatements.push(...buildMultiRowUpsert('shops', SHOP_COLUMNS, mergedStubsToUpsert, 'id', SHOP_UPDATE_CLAUSES))
    writeStatements.push(...buildAbsoluteSortOrderUpdates('shops', shopSortUpdates, checkedAt))

    const REC_COLUMNS = [
      'id', 'shop_id', 'origin', 'user_id', 'recommender_name', 'source_tab',
      'source_row', 'item', 'address', 'dishes', 'price', 'notes', 'good_notes',
      'bad_notes', 'extra_notes', 'source_feedback_count', 'source_praise',
      'source_criticism', 'source_likes_sheet', 'source_likes_log',
      'source_checkins', 'sort_order', 'raw', 'status', 'created_at',
      'updated_at', 'published_at',
    ]
    const REC_UPDATE_CLAUSES = [
      'shop_id', 'recommender_name', 'source_tab', 'source_row',
      'item', 'address', 'dishes', 'price', 'notes', 'good_notes',
      'bad_notes', 'extra_notes', 'source_feedback_count', 'source_praise',
      'source_criticism', 'source_likes_sheet', 'source_likes_log',
      'source_checkins', 'sort_order', 'raw', 'status', 'updated_at',
    ].map((c) => `"${c}" = excluded."${c}"`)
    writeStatements.push(...buildMultiRowUpsert('recommendations', REC_COLUMNS, recsToUpsert, 'id', REC_UPDATE_CLAUSES))
    writeStatements.push(...buildAbsoluteSortOrderUpdates('recommendations', recSortUpdates, checkedAt))

    const REPORT_COLUMNS = [
      'id', 'origin', 'target_kind', 'shop_id', 'target_label', 'target_normalized',
      'name', 'normalized_name', 'address', 'avoid_dishes', 'reporter_user_id',
      'reporter_name', 'image', 'feedback', 'extra', 'source_tab', 'source_row',
      'raw', 'status', 'created_at', 'updated_at', 'published_at',
    ]
    const REPORT_UPDATE_CLAUSES = [
      'target_kind', 'shop_id', 'target_label', 'target_normalized',
      'name', 'normalized_name', 'address', 'avoid_dishes', 'reporter_user_id',
      'reporter_name', 'image', 'feedback', 'extra', 'source_tab', 'source_row',
      'raw', 'status', 'updated_at',
    ].map((c) => `"${c}" = excluded."${c}"`)
    writeStatements.push(...buildMultiRowUpsert('reports', REPORT_COLUMNS, reportsToUpsert, 'id', REPORT_UPDATE_CLAUSES))

    writeStatements.push(...buildChunkedHide('shops', shopsToHide, checkedAt))
    for (const upd of orphanSearchUpdates) {
      writeStatements.push({
        sql: 'UPDATE shops SET search_text = ?, updated_at = ? WHERE id = ?',
        params: [upd.search_text, checkedAt, upd.id],
        mode: 'run',
      })
    }

    writeStatements.push(...refStatements)

    // Delete managed source app_meta keys that were removed from the source sheet (e.g. cleared summary_note).
    const incomingMetaMap = new Map(normalized.appMeta.map((row) => [row.key, row.value]))
    const removedMetaKeys = SOURCE_APP_META_KEYS.filter(
      (key) => existingAppMeta.has(key) && !incomingMetaMap.has(key),
    )
    if (removedMetaKeys.length > 0) {
      writeStatements.push(...buildChunkedDeleteById('app_meta', 'key', removedMetaKeys))
    }

    // Build app_meta upsert (always last).
    const metaUpdates = new Map()
    for (const entry of normalized.appMeta) {
      if (existingAppMeta.get(entry.key) !== entry.value) {
        metaUpdates.set(entry.key, entry.value)
      }
    }
    metaUpdates.set('source_content_hash', contentHash)
    metaUpdates.set('last_sync_at', checkedAt)
    metaUpdates.set('last_sync_status', 'synced')
    const prevCatalogVersion = Number.parseInt(existingAppMeta.get('catalog_version') ?? '0', 10)
    metaUpdates.set('catalog_version', String((Number.isFinite(prevCatalogVersion) ? prevCatalogVersion : 0) + 1))
    const projectedStatementCount = writeStatements.length + 1
    summary.statementCount = projectedStatementCount
    metaUpdates.set('last_sync_summary', JSON.stringify(summary))
    const finalAppMeta = [...metaUpdates.entries()].map(([key, value]) => ({ key, value }))
    writeStatements.push(...buildMultiRowUpsert('app_meta', ['key', 'value'], finalAppMeta, 'key', ['"value" = excluded."value"']))
    summary.statementCount = writeStatements.length

    // Budget guard AFTER CAS + all writes + app_meta are included (0 partial writes!).
    if (Number.isFinite(maxStatements) && writeStatements.length > maxStatements) {
      throw syncError(
        422,
        'sync_batch_too_large',
        `单次增量变更需要 ${writeStatements.length} 条写语句，超出当前 D1 查询预算（上限 ${maxStatements}）；请通过 GitHub Actions 或本地 pnpm d1:export + wrangler d1 execute 完成全量同步`,
        {
          requiredStatements: writeStatements.length,
          maxStatements,
          readStatements: 12,
          totalStatements: 12 + writeStatements.length,
        },
      )
    }

    if (typeof beforeWrite === 'function') {
      await beforeWrite({ docId: rawSnapshot.docId || resolvedDocId, contentHash, summary })
    }

    try {
      await adapter.batch(writeStatements)
    } catch (batchError) {
      if (isCasConflictError(batchError)) {
        throw syncError(
          409,
          'sync_conflict',
          '同步期间源数据已被其他任务更新，已中止本次写入以防数据错乱，请重试',
        )
      }
      throw batchError
    }

    // Optional R2 archival (best-effort; never fail committed DB sync).
    let r2SnapshotKey = null
    if (r2 && typeof r2.put === 'function') {
      const candidateKey = formatSnapshotKey(now)
      const saved = await writeR2Json(r2, candidateKey, rawSnapshot)
      if (saved) r2SnapshotKey = candidateKey
    }

    const latestMeta = {
      docId: rawSnapshot.docId || resolvedDocId,
      sourceContentHash: contentHash,
      lastCheckedAt: checkedAt,
      lastSyncedAt: checkedAt,
      lastStatus: 'synced',
      lastSummary: summary,
      lastError: null,
      snapshotKey: r2SnapshotKey,
    }
    runtimeStatusCache.set(lockKey, latestMeta)
    await writeR2Json(r2, LATEST_META_KEY, latestMeta)

    return {
      status: 'synced',
      changed: true,
      skipped: false,
      docId: rawSnapshot.docId || resolvedDocId,
      contentHash,
      checkedAt,
      syncedAt: checkedAt,
      summary,
      r2SnapshotKey,
    }
  } catch (error) {
    const prevMeta = runtimeStatusCache.get(lockKey) ?? {}
    runtimeStatusCache.set(lockKey, {
      ...prevMeta,
      docId: resolvedDocId,
      lastCheckedAt: checkedAt,
      lastStatus: 'error',
      lastError: error?.message ?? '同步失败',
    })
    throw error
  } finally {
    activeSyncLocks.delete(lockKey)
  }
}
