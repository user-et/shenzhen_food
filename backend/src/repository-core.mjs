/**
 * Async read-only repository operating on any DbAdapter (Cloudflare D1 or Node SQLite).
 * Zero node:* imports — safe for Cloudflare Workers and Pages Functions.
 *
 * Backed by the pre-indexed `catalog-cache.mjs` snapshot engine:
 * - On Node SQLite (`adapter.dataVersion` present): validates freshness on every
 *   read via synchronous `PRAGMA data_version` + local write counter (~2µs, 0 SQL
 *   on warm hits, instant invalidation on any local or external DB write).
 * - On Cloudflare D1 (`adapter.dataVersion === null`): uses an isolate-scoped
 *   plain-data `CatalogStore` validated via a single PK lookup on
 *   `app_meta.catalog_version` (bundled into the same `adapter.batch()` RPC as
 *   personal viewer overlay queries so personalized reads still use 1 D1 RPC).
 */
import {
  CATALOG_VERSION_QUERY,
  buildListItemsResult,
  createCatalogStore,
  encodeJsonPayload,
  getBootstrapPayload,
  getEncodedStatic,
  getMetaPayload,
  getOrEncodeDynamic,
  getRelatedEntries,
  getShopOptionsList,
  getStatsPayload,
  getTipsPayload,
  invalidateCatalogStore,
  loadCatalogSnapshot,
  queryItemDetail,
  queryRandomItem,
  querySuggest,
  queryWarnings,
  resolveCanonicalShopId,
  selectListItemsSlice,
} from './catalog-cache.mjs'
import {
  QUERY_CHUNK_SIZE,
  chunkArray,
  normalizeQuery,
  normalizeViewer,
} from './repository-sql.mjs'

function buildItemsCacheKey(params = {}) {
  const q = normalizeQuery(params.q ?? '')
  const category = params.category && params.category !== 'all' ? String(params.category) : ''
  const district = params.district ? String(params.district) : ''
  const recommender = params.recommender ? String(params.recommender) : ''
  const sort = typeof params.sort === 'string' ? params.sort : ''
  const pageSize = Math.min(60, Math.max(1, Number.parseInt(params.pageSize, 10) || 24))
  const page = Math.max(1, Number.parseInt(params.page, 10) || 1)
  return `${q}\0${category}\0${district}\0${recommender}\0${sort}\0${page}\0${pageSize}`
}

function buildCheckinStatements(actorKey, shopIds) {
  const uniqueIds = [...new Set(shopIds.filter(Boolean))]
  if (!actorKey || uniqueIds.length === 0) return []
  return chunkArray(uniqueIds, QUERY_CHUNK_SIZE).map((chunk) => ({
    sql: `SELECT shop_id FROM shop_checkins WHERE actor_key = ? AND shop_id IN (${chunk.map(() => '?').join(',')})`,
    params: [actorKey, ...chunk],
    mode: 'all',
  }))
}

function buildViewerVotesStatement(viewer, shopId) {
  if (!viewer.actorKey) return null
  if (viewer.userId) {
    return {
      sql: `
        SELECT rv.recommendation_id, rv.value
        FROM recommendation_votes rv
        JOIN recommendations r ON r.id = rv.recommendation_id
        WHERE rv.user_id = ? AND r.shop_id = ? AND r.status = 'published'
      `,
      params: [viewer.userId, shopId],
      mode: 'all',
    }
  }
  return {
    sql: `
      SELECT gv.recommendation_id, gv.value
      FROM guest_recommendation_votes gv
      JOIN recommendations r ON r.id = gv.recommendation_id
      WHERE gv.guest_hash = ? AND r.shop_id = ? AND r.status = 'published'
    `,
    params: [viewer.guestHash, shopId],
    mode: 'all',
  }
}

function buildMyReviewStatement(userId, shopId) {
  return {
    sql: `
      SELECT id, content, status, created_at, updated_at
      FROM shop_reviews
      WHERE shop_id = ? AND user_id = ?
    `,
    params: [shopId, userId],
    mode: 'all',
  }
}

function buildShopReviewsStatement(shopId) {
  return {
    sql: `
      SELECT r.id, r.content, r.created_at, r.updated_at, u.display_name AS user_name
      FROM shop_reviews r
      JOIN users u ON u.id = r.user_id
      WHERE r.shop_id = ? AND r.status = 'visible'
      ORDER BY r.updated_at DESC, r.id DESC
      LIMIT 100
    `,
    params: [shopId],
    mode: 'all',
  }
}

function mapReviewRows(rows) {
  return rows.map((review) => ({
    id: review.id,
    content: review.content,
    userName: review.user_name,
    createdAt: review.created_at,
    updatedAt: review.updated_at,
  }))
}

function mapMyReviewRow(row) {
  if (!row) return null
  return {
    id: row.id,
    content: row.content,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/**
 * @param {ReturnType<import('./db-adapter.mjs').createD1Adapter>} adapter
 * @param {{ catalogStore?: ReturnType<typeof createCatalogStore> }} [options]
 */
export function createAsyncRepository(adapter, options = {}) {
  const store = options.catalogStore ?? createCatalogStore()
  const hasSyncVersion = typeof adapter.dataVersion === 'function'

  function invalidate() {
    invalidateCatalogStore(store)
  }

  async function reloadSnapshot(expectedSyncVersion = null) {
    const snap = await loadCatalogSnapshot(adapter)
    if (hasSyncVersion) {
      const after = adapter.dataVersion()
      if (expectedSyncVersion === null || after === expectedSyncVersion) {
        store.version = after
        store.snapshot = snap
      }
    } else {
      store.version = snap.catalogVersion
      store.snapshot = snap
    }
    return snap
  }

  async function ensureSnapshot() {
    if (hasSyncVersion) {
      const version = adapter.dataVersion()
      if (store.snapshot && store.version === version) {
        return store.snapshot
      }
      return reloadSnapshot(version)
    }

    if (store.snapshot) {
      const row = await adapter.first(CATALOG_VERSION_QUERY)
      const remoteVersion = String(row?.value ?? '0:')
      if (remoteVersion === store.snapshot.catalogVersion) {
        return store.snapshot
      }
    }
    return reloadSnapshot()
  }

  function getWarmSnapshotSync() {
    if (!hasSyncVersion || !store.snapshot) return null
    return store.version === adapter.dataVersion() ? store.snapshot : null
  }

  async function ping() {
    const row = await adapter.first('SELECT 1 AS ok')
    return row?.ok === 1
  }

  async function fetchViewerCheckins(viewer, shopIds) {
    const checked = new Set()
    const statements = buildCheckinStatements(viewer.actorKey, shopIds)
    if (statements.length === 0) return checked
    const results = await adapter.batch(statements)
    for (const part of results) {
      for (const row of part.results) checked.add(row.shop_id)
    }
    return checked
  }

  async function fetchItemOverlay(snapshot, entry, viewer, { includeVersionCheck = false } = {}) {
    const shopId = entry.shopId
    const relatedIds = getRelatedEntries(snapshot, entry).map((rel) => rel.shopId)
    const statements = []
    let versionIdx = -1
    let checkinStart = -1
    let checkinCount = 0
    let votesIdx = -1
    let myReviewIdx = -1
    let reviewsIdx = -1

    if (includeVersionCheck) {
      versionIdx = statements.length
      statements.push({ sql: CATALOG_VERSION_QUERY, params: [], mode: 'all' })
    }
    if (viewer.actorKey) {
      const checkinStmts = buildCheckinStatements(viewer.actorKey, [shopId, ...relatedIds])
      checkinStart = statements.length
      checkinCount = checkinStmts.length
      statements.push(...checkinStmts)

      const votesStmt = buildViewerVotesStatement(viewer, shopId)
      if (votesStmt) {
        votesIdx = statements.length
        statements.push(votesStmt)
      }
    }
    if (viewer.userId) {
      myReviewIdx = statements.length
      statements.push(buildMyReviewStatement(viewer.userId, shopId))
    }
    if (snapshot.reviewsOverflow) {
      reviewsIdx = statements.length
      statements.push(buildShopReviewsStatement(shopId))
    }

    if (statements.length === 0) {
      return { stale: false, overlay: {} }
    }

    const batchResults = await adapter.batch(statements)
    if (versionIdx >= 0) {
      const remoteVersion = String(batchResults[versionIdx].results[0]?.value ?? '0:')
      if (remoteVersion !== snapshot.catalogVersion) {
        return { stale: true, overlay: null }
      }
    }

    const checkedShops = new Set()
    if (checkinStart >= 0) {
      for (let i = 0; i < checkinCount; i += 1) {
        for (const row of batchResults[checkinStart + i].results) {
          checkedShops.add(row.shop_id)
        }
      }
    }
    const viewerVotes = new Map()
    if (votesIdx >= 0) {
      for (const row of batchResults[votesIdx].results) {
        viewerVotes.set(row.recommendation_id, row.value)
      }
    }
    const myReview = myReviewIdx >= 0 ? mapMyReviewRow(batchResults[myReviewIdx].results[0] ?? null) : null
    const overrideReviews = reviewsIdx >= 0 ? mapReviewRows(batchResults[reviewsIdx].results) : null

    return {
      stale: false,
      overlay: { checkedShops, viewerVotes, myReview, overrideReviews },
    }
  }

  async function listItems(params = {}, viewerInput = null) {
    const viewer = normalizeViewer(viewerInput)
    if (!viewer.actorKey) {
      const snapshot = await ensureSnapshot()
      return buildListItemsResult(selectListItemsSlice(snapshot, params), null)
    }

    if (!hasSyncVersion && store.snapshot) {
      const cachedSnap = store.snapshot
      const selection = selectListItemsSlice(cachedSnap, params)
      const shopIds = selection.slice.map((entry) => entry.shopId)
      const checkinStmts = buildCheckinStatements(viewer.actorKey, shopIds)
      const batchResults = await adapter.batch([
        { sql: CATALOG_VERSION_QUERY, params: [], mode: 'all' },
        ...checkinStmts,
      ])
      const remoteVersion = String(batchResults[0].results[0]?.value ?? '0:')
      if (remoteVersion === cachedSnap.catalogVersion) {
        const checkedShops = new Set()
        for (let i = 1; i < batchResults.length; i += 1) {
          for (const row of batchResults[i].results) checkedShops.add(row.shop_id)
        }
        return buildListItemsResult(selection, checkedShops)
      }
      const freshSnap = await reloadSnapshot()
      const freshSelection = selectListItemsSlice(freshSnap, params)
      const checkedShops = await fetchViewerCheckins(viewer, freshSelection.slice.map((entry) => entry.shopId))
      return buildListItemsResult(freshSelection, checkedShops)
    }

    const snapshot = await ensureSnapshot()
    const selection = selectListItemsSlice(snapshot, params)
    const checkedShops = await fetchViewerCheckins(viewer, selection.slice.map((entry) => entry.shopId))
    return buildListItemsResult(selection, checkedShops)
  }

  async function randomItem(params = {}) {
    const snapshot = await ensureSnapshot()
    return queryRandomItem(snapshot, params)
  }

  function tryRandomItemSync(params = {}) {
    const snapshot = getWarmSnapshotSync()
    if (!snapshot) return { hit: false, value: null }
    return { hit: true, value: queryRandomItem(snapshot, params) }
  }

  async function listShopOptions() {
    const snapshot = await ensureSnapshot()
    return getShopOptionsList(snapshot)
  }

  async function getItem(id, viewerInput = null) {
    const viewer = normalizeViewer(viewerInput)

    if (!hasSyncVersion && store.snapshot && viewer.actorKey) {
      const cachedSnap = store.snapshot
      const shopId = resolveCanonicalShopId(cachedSnap, id)
      const entry = cachedSnap.shopsById.get(shopId)
      if (entry) {
        const { stale, overlay } = await fetchItemOverlay(cachedSnap, entry, viewer, { includeVersionCheck: true })
        if (!stale) {
          return queryItemDetail(cachedSnap, shopId, overlay)
        }
        const freshSnap = await reloadSnapshot()
        const freshShopId = resolveCanonicalShopId(freshSnap, id)
        const freshEntry = freshSnap.shopsById.get(freshShopId)
        if (!freshEntry) return null
        const freshOverlay = await fetchItemOverlay(freshSnap, freshEntry, viewer)
        return queryItemDetail(freshSnap, freshShopId, freshOverlay.overlay)
      }
    }

    const snapshot = await ensureSnapshot()
    const shopId = resolveCanonicalShopId(snapshot, id)
    const entry = snapshot.shopsById.get(shopId)
    if (!entry) return null

    if (!viewer.actorKey && !snapshot.reviewsOverflow) {
      return queryItemDetail(snapshot, shopId)
    }

    const { overlay } = await fetchItemOverlay(snapshot, entry, viewer)
    return queryItemDetail(snapshot, shopId, overlay)
  }

  async function suggest(q, limit = 6) {
    const snapshot = await ensureSnapshot()
    return querySuggest(snapshot, q, limit)
  }

  async function listWarnings(q = '') {
    const snapshot = await ensureSnapshot()
    return queryWarnings(snapshot, q)
  }

  async function listTips() {
    const snapshot = await ensureSnapshot()
    return getTipsPayload(snapshot)
  }

  async function getMeta() {
    const snapshot = await ensureSnapshot()
    return getMetaPayload(snapshot)
  }

  async function getStats() {
    const snapshot = await ensureSnapshot()
    return getStatsPayload(snapshot)
  }

  async function getBootstrap() {
    const snapshot = await ensureSnapshot()
    return getBootstrapPayload(snapshot)
  }

  function resolveEncodedFromSnapshot(snapshot, kind, param) {
    switch (kind) {
      case 'meta':
      case 'stats':
      case 'tips':
      case 'bootstrap':
      case 'shopOptions':
        return getEncodedStatic(snapshot, kind)
      case 'warnings': {
        const normQ = normalizeQuery(param ?? '')
        if (!normQ) return getEncodedStatic(snapshot, 'warnings')
        return getOrEncodeDynamic(snapshot, `warnings:${normQ}`, () => queryWarnings(snapshot, param))
      }
      case 'items': {
        const key = `items:${buildItemsCacheKey(param)}`
        return getOrEncodeDynamic(snapshot, key, () => buildListItemsResult(selectListItemsSlice(snapshot, param), null))
      }
      case 'suggest': {
        const normQ = normalizeQuery(param?.q ?? '')
        const lim = Math.min(10, Math.max(1, Number.parseInt(param?.limit, 10) || 6))
        const key = `suggest:${normQ}:${lim}`
        return getOrEncodeDynamic(snapshot, key, () => querySuggest(snapshot, param?.q ?? '', lim))
      }
      case 'item': {
        if (snapshot.reviewsOverflow) return undefined
        const shopId = resolveCanonicalShopId(snapshot, param)
        if (!snapshot.shopsById.has(shopId)) return null
        return getOrEncodeDynamic(snapshot, `item:${shopId}`, () => queryItemDetail(snapshot, shopId))
      }
      default:
        return undefined
    }
  }

  function tryGetEncodedPublicSync(kind, param = null) {
    const snapshot = getWarmSnapshotSync()
    if (!snapshot) return { hit: false, encoded: null }
    const encoded = resolveEncodedFromSnapshot(snapshot, kind, param)
    if (encoded === undefined) return { hit: false, encoded: null }
    return { hit: true, encoded }
  }

  async function getEncodedPublic(kind, param = null) {
    const snapshot = await ensureSnapshot()
    const encoded = resolveEncodedFromSnapshot(snapshot, kind, param)
    if (encoded !== undefined) return encoded
    if (kind === 'item') {
      const detail = await getItem(param, null)
      return detail ? encodeJsonPayload(detail) : null
    }
    return null
  }

  return {
    close: () => {
      invalidate()
      adapter.close()
    },
    invalidate,
    ping,
    listItems,
    randomItem,
    tryRandomItemSync,
    getItem,
    listShopOptions,
    getMeta,
    getStats,
    getBootstrap,
    suggest,
    listWarnings,
    listTips,
    tryGetEncodedPublicSync,
    getEncodedPublic,
  }
}
