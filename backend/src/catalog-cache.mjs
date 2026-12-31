/**
 * Pure Web Standard in-memory pre-indexed catalog engine shared by Node SQLite
 * and Cloudflare Workers + D1.
 *
 * Zero `node:*` imports.
 *
 * Replaces repeated correlated-subquery scans over the `shop_stats` SQL view
 * (16 subqueries per shop row × 300 rows per query) with a single flat batched
 * snapshot load (`adapter.batch()`, 1 RPC, 0 correlated subqueries) and builds
 * lightweight O(1) indices with lazy per-endpoint serialization and lazy search
 * text normalization so cold starts stay ~2–4ms (comfortably under Cloudflare
 * Workers' 10ms free-tier CPU budget).
 *
 * Plain-data design: `CatalogStore` NEVER holds in-flight Promises or I/O
 * handles across requests, complying with Cloudflare Workers V8 isolate rules.
 */
import {
  RECOMMENDATION_SELECT,
  buildMetaResponse,
  buildStatsResponse,
  filterWarningRows,
  groupWarnings,
  normalizeQuery,
  parseJsonArray,
  recommendationName,
  splitQueryTerms,
  toRecommendation,
  toRecommendationBrief,
  toWarningReport,
} from './repository-sql.mjs'

const encoder = new TextEncoder()
const MAX_DYNAMIC_ENCODED_CACHE = 160
const SHOP_REVIEWS_PRELOAD_LIMIT = 2000

/**
 * Atomic catalog version increment statement intended to be appended to any
 * catalog-mutating `adapter.batch([...])` transaction.
 */
export const BUMP_CATALOG_VERSION_STMT = Object.freeze({
  sql: `
    INSERT INTO app_meta(key, value)
    VALUES ('catalog_version', '1')
    ON CONFLICT(key) DO UPDATE SET
      value = CAST(COALESCE(CAST(NULLIF(value, '') AS INTEGER), 0) + 1 AS TEXT)
  `,
  params: [],
  mode: 'run',
})

export const CATALOG_VERSION_QUERY =
  "SELECT COALESCE((SELECT value FROM app_meta WHERE key = 'catalog_version'), '0') || ':' || COALESCE((SELECT value FROM app_meta WHERE key = 'source_content_hash'), '') AS value"

/**
 * Fast synchronous dual-32-bit FNV-1a weak ETag over UTF-8 bytes.
 * Weak ETag (`W/"..."`) is RFC 9110 valid across `identity`/`gzip`/`br`.
 *
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function computeWeakEtag(bytes) {
  let h1 = 0x811c9dc5
  let h2 = 0x9e3779b1
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]
    h1 ^= b
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= (b + (i & 0xff)) & 0xff
    h2 = Math.imul(h2, 0x85ebca6b)
  }
  return `W/"${bytes.length.toString(16)}-${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}"`
}

/**
 * RFC 9110 weak-comparison `If-None-Match` matcher.
 */
export function matchesIfNoneMatch(headerValue, etag) {
  if (!headerValue || !etag) return false
  const target = String(etag).trim().replace(/^W\//, '')
  if (!target) return false
  for (const part of String(headerValue).split(',')) {
    const tag = part.trim()
    if (!tag) continue
    if (tag === '*' || tag.replace(/^W\//, '') === target) return true
  }
  return false
}

export function encodeJsonPayload(value) {
  const bytes = encoder.encode(JSON.stringify(value))
  return { bytes, etag: computeWeakEtag(bytes) }
}

export function createCatalogStore() {
  return {
    version: null,
    snapshot: null,
  }
}

export function invalidateCatalogStore(store) {
  if (!store) return
  store.version = null
  store.snapshot = null
}

function cmpText(a, b) {
  const sa = String(a ?? '')
  const sb = String(b ?? '')
  return sa < sb ? -1 : sa > sb ? 1 : 0
}

function foldAscii(value) {
  return String(value ?? '').replace(/[A-Z]/g, (ch) => ch.toLowerCase())
}

function normalizedSearchText(...parts) {
  return parts
    .flat()
    .filter((part) => part !== null && part !== undefined && String(part).trim() !== '')
    .join(' | ')
    .normalize('NFKC')
    .toLowerCase()
}

function cmpNullableSourceRowAsc(a, b) {
  const aNull = a.source_row === null || a.source_row === undefined
  const bNull = b.source_row === null || b.source_row === undefined
  if (aNull !== bNull) return aNull ? -1 : 1
  if (!aNull && a.source_row !== b.source_row) return a.source_row - b.source_row
  return cmpText(a.id, b.id)
}

function pushMapList(map, key, value) {
  let list = map.get(key)
  if (!list) { list = []; map.set(key, list) }
  list.push(value)
  return list
}

function ensureRecFulls(entry) {
  if (entry.recFulls) return entry.recFulls
  entry.recFulls = entry.recs.map((rec, idx) => toRecommendation(rec, {
    siteLikes: entry.recBriefs[idx].siteLikes,
    siteDislikes: entry.recBriefs[idx].siteDislikes,
    myVote: 0,
  }))
  return entry.recFulls
}

function ensureMatchTexts(entry) {
  if (entry.shopMatchText === null) {
    entry.shopMatchText = normalizedSearchText(entry.name, entry.categoryLabel, entry.district, entry.address)
  }
  if (entry.recSearchTexts === null) {
    const fulls = ensureRecFulls(entry)
    entry.recSearchTexts = entry.recs.map((rec, i) => normalizedSearchText(
      rec.recommender_name,
      rec.item,
      rec.dishes,
      rec.price,
      rec.address,
      rec.source_tab,
      fulls[i].notes,
      fulls[i].goodNotes,
      fulls[i].badNotes,
      fulls[i].extraNotes,
    ))
  }
}

function matchEntryRecommendations(entry, terms) {
  if (terms.length === 0 || entry.recs.length === 0) return []
  ensureMatchTexts(entry)
  const specificTerms = terms.filter((term) => !entry.shopMatchText.includes(term))
  if (specificTerms.length === 0) return []
  const allTerms = []
  const anyTerm = []
  for (let i = 0; i < entry.recs.length; i += 1) {
    const haystack = entry.recSearchTexts[i]
    let all = true
    let any = false
    for (let j = 0; j < specificTerms.length; j += 1) {
      if (haystack.includes(specificTerms[j])) any = true
      else all = false
    }
    if (all) allTerms.push(entry.recs[i])
    else if (any) anyTerm.push(entry.recs[i])
  }
  return allTerms.length > 0 ? allTerms : anyTerm
}

function snippetFromRawRow(rec) {
  for (const field of ['notes', 'extra_notes', 'good_notes', 'bad_notes']) {
    const raw = rec[field]
    if (!raw || raw === '[]') continue
    const arr = parseJsonArray(raw)
    for (let i = 0; i < arr.length; i += 1) {
      const text = arr[i]
      if (typeof text === 'string' && text.trim()) {
        const flat = text.replace(/\s+/g, ' ').trim()
        return flat.length > 150 ? `${flat.slice(0, 150)}…` : flat
      }
    }
  }
  return ''
}

const CATALOG_LOAD_STATEMENTS = Object.freeze([
  { sql: 'SELECT key, value FROM app_meta', params: [], mode: 'all' },
  { sql: 'SELECT key, label, description, sort_order FROM categories ORDER BY sort_order ASC', params: [], mode: 'all' },
  { sql: 'SELECT name, kind, sort_order FROM districts ORDER BY sort_order ASC', params: [], mode: 'all' },
  { sql: 'SELECT id, name, kind, cells, rows FROM source_tabs ORDER BY rowid ASC', params: [], mode: 'all' },
  { sql: 'SELECT kind, position, payload FROM about_notes ORDER BY kind, position', params: [], mode: 'all' },
  { sql: 'SELECT id, source_row, method, name, icon, example, description FROM tips ORDER BY source_row ASC', params: [], mode: 'all' },
  { sql: 'SELECT COUNT(*) AS n FROM actions', params: [], mode: 'all' },
  { sql: 'SELECT id, store, action, district, source_row, matched_place_id FROM actions ORDER BY source_row DESC LIMIT 6', params: [], mode: 'all' },
  {
    sql: `
      SELECT id, name, category, district, address, scope, sort_order, search_text, status, merged_into
      FROM shops
      WHERE status IN ('active', 'merged')
      ORDER BY sort_order ASC, id ASC
    `,
    params: [],
    mode: 'all',
  },
  {
    sql: `
      SELECT ${RECOMMENDATION_SELECT}
      FROM recommendations
      WHERE status = 'published'
      ORDER BY sort_order ASC, id ASC
    `,
    params: [],
    mode: 'all',
  },
  {
    sql: `
      SELECT id, target_kind, shop_id, target_label, target_normalized,
             name, normalized_name, address, avoid_dishes, reporter_name,
             image, feedback, extra, source_row
      FROM reports
      WHERE status = 'published'
      ORDER BY COALESCE(source_row, 999999) ASC, id ASC
    `,
    params: [],
    mode: 'all',
  },
  {
    sql: `
      SELECT recommendation_id,
             SUM(CASE WHEN value = 1 THEN 1 ELSE 0 END) AS likes,
             SUM(CASE WHEN value = -1 THEN 1 ELSE 0 END) AS dislikes
      FROM recommendation_votes
      GROUP BY recommendation_id
    `,
    params: [],
    mode: 'all',
  },
  {
    sql: `
      SELECT recommendation_id,
             SUM(CASE WHEN value = 1 THEN 1 ELSE 0 END) AS likes,
             SUM(CASE WHEN value = -1 THEN 1 ELSE 0 END) AS dislikes
      FROM guest_recommendation_votes
      GROUP BY recommendation_id
    `,
    params: [],
    mode: 'all',
  },
  {
    sql: `
      SELECT shop_id,
             SUM(CASE WHEN value = 1 THEN 1 ELSE 0 END) AS likes,
             SUM(CASE WHEN value = -1 THEN 1 ELSE 0 END) AS dislikes
      FROM legacy_shop_votes
      GROUP BY shop_id
    `,
    params: [],
    mode: 'all',
  },
  {
    sql: 'SELECT shop_id, COUNT(*) AS n FROM shop_checkins GROUP BY shop_id',
    params: [],
    mode: 'all',
  },
  {
    sql: `
      SELECT r.id, r.shop_id, r.content, r.created_at, r.updated_at, u.display_name AS user_name
      FROM shop_reviews r
      JOIN users u ON u.id = r.user_id
      WHERE r.status = 'visible'
      ORDER BY r.updated_at DESC, r.id DESC
      LIMIT ${SHOP_REVIEWS_PRELOAD_LIMIT}
    `,
    params: [],
    mode: 'all',
  },
  {
    sql: `
      SELECT sr.id, sr.shop_id, sr.content, sr.recommendation_id, sr.author_name, sr.created_at,
             u.display_name AS user_name, r.sort_order AS recommendation_sort
      FROM source_reviews sr
      JOIN users u ON u.id = sr.user_id
      JOIN recommendations r ON r.id = sr.recommendation_id
      WHERE r.status = 'published'
      ORDER BY r.sort_order ASC, sr.id ASC
    `,
    params: [],
    mode: 'all',
  },
])

const cmpDefault = (a, b) => (a.sortOrder - b.sortOrder) || cmpText(a.shopId, b.shopId)

export function getSortedEntries(snapshot, sortKey) {
  const key = typeof sortKey === 'string' && Object.hasOwn(snapshot.sortComparators, sortKey)
    ? sortKey
    : 'default'
  let list = snapshot.bySort[key]
  if (list) return list
  list = [...snapshot.bySort.default].sort(snapshot.sortComparators[key])
  snapshot.bySort[key] = list
  return list
}

export function getRelatedEntries(snapshot, entry) {
  if (entry.relatedEntries) return entry.relatedEntries
  const pool = entry.district
    ? (snapshot.byCategoryDistrict.get(`${entry.category}\0${entry.district}`) ?? [])
    : (snapshot.byCategory.get(entry.category) ?? [])
  const related = []
  for (let i = 0; i < pool.length && related.length < 4; i += 1) {
    if (pool[i].shopId !== entry.shopId) related.push(pool[i])
  }
  entry.relatedEntries = related
  return related
}

export function getDetailItem(entry) {
  if (entry.detailItem) return entry.detailItem
  const recFulls = ensureRecFulls(entry)
  const primaryFull = recFulls[0] ?? null
  let sheet = 0
  let actionLog = 0
  for (let i = 0; i < recFulls.length; i += 1) {
    sheet += recFulls[i].likesBreakdown.sheet
    actionLog += recFulls[i].likesBreakdown.actionLog
  }
  entry.detailItem = {
    ...entry.summary,
    notes: primaryFull?.notes ?? [],
    goodNotes: primaryFull?.goodNotes ?? [],
    badNotes: primaryFull?.badNotes ?? [],
    extraNotes: primaryFull?.extraNotes ?? [],
    likesBreakdown: {
      sheet,
      actionLog,
      site: entry.siteLikeCount,
    },
  }
  return entry.detailItem
}

export function getMetaPayload(snapshot) {
  if (!snapshot.cache.meta) {
    snapshot.cache.meta = buildMetaResponse({
      metaMap: snapshot.raw.metaMap,
      shopTotals: snapshot.raw.shopTotals,
      warningTotals: snapshot.raw.warningTotals,
      tipsCount: snapshot.raw.tipsList.length,
      contributorTotal: snapshot.raw.recommenders.length,
      categoryRows: snapshot.raw.categoryRows,
      districtRows: snapshot.raw.districtRows,
      tabs: snapshot.raw.sourceTabs,
      recommenders: snapshot.raw.recommenders,
    })
  }
  return snapshot.cache.meta
}

export function getStatsPayload(snapshot) {
  if (!snapshot.cache.stats) {
    const stats = buildStatsResponse({
      metaMap: snapshot.raw.metaMap,
      aboutRows: snapshot.raw.aboutNotes,
      shopTotals: snapshot.raw.shopTotals,
      warningTotals: snapshot.raw.warningTotals,
      contributorTotal: snapshot.raw.recommenders.length,
      tipsCount: snapshot.raw.tipsList.length,
      actionsCount: snapshot.raw.actionsCount,
      categoryRows: snapshot.raw.categoryRows,
      districtRows: snapshot.raw.districtRows,
      topContributors: snapshot.raw.recommenders.slice(0, 10),
      topLikedRows: [],
      recentActionRows: snapshot.raw.recentActions,
    })
    stats.topLiked = getSortedEntries(snapshot, 'praise').slice(0, 8).map((entry) => entry.summary)
    snapshot.cache.stats = stats
  }
  return snapshot.cache.stats
}

export function getTipsPayload(snapshot) {
  if (!snapshot.cache.tips) {
    snapshot.cache.tips = { tips: snapshot.raw.tipsList, total: snapshot.raw.tipsList.length }
  }
  return snapshot.cache.tips
}

export function getWarningsPayload(snapshot) {
  if (!snapshot.cache.warnings) {
    const groups = groupWarnings(snapshot.warningRows)
    snapshot.cache.warnings = {
      groups,
      totalReports: snapshot.warningRows.length,
      totalGroups: groups.length,
    }
  }
  return snapshot.cache.warnings
}

export function getShopOptionsList(snapshot) {
  if (!snapshot.cache.shopOptions) {
    snapshot.cache.shopOptions = snapshot.bySort.default.map((entry) => ({
      id: entry.shopId,
      name: entry.name,
      category: entry.category,
      district: entry.district,
      scope: entry.scope,
    }))
  }
  return snapshot.cache.shopOptions
}

export function getBootstrapPayload(snapshot) {
  if (!snapshot.cache.bootstrap) {
    snapshot.cache.bootstrap = {
      meta: getMetaPayload(snapshot),
      stats: getStatsPayload(snapshot),
      tips: getTipsPayload(snapshot),
      warnings: getWarningsPayload(snapshot),
    }
  }
  return snapshot.cache.bootstrap
}

export function getEncodedStatic(snapshot, kind) {
  let hit = snapshot.encoded[kind]
  if (hit) return hit
  let data
  switch (kind) {
    case 'meta': data = getMetaPayload(snapshot); break
    case 'stats': data = getStatsPayload(snapshot); break
    case 'tips': data = getTipsPayload(snapshot); break
    case 'warnings': data = getWarningsPayload(snapshot); break
    case 'bootstrap': data = getBootstrapPayload(snapshot); break
    case 'shopOptions': data = { shops: getShopOptionsList(snapshot) }; break
    default: return null
  }
  hit = encodeJsonPayload(data)
  snapshot.encoded[kind] = hit
  return hit
}

/**
 * Load all active public catalog data in ONE batched round-trip (`adapter.batch`)
 * and build fast in-memory indices. Expensive derived structures (sorts, search
 * text normalization, JSON encodings) are materialized lazily and cached on the
 * snapshot so cold-start CPU remains minimal (~2–3ms).
 */
export async function loadCatalogSnapshot(adapter) {
  const [
    appMetaRes,
    categoriesRes,
    districtsRes,
    sourceTabsRes,
    aboutNotesRes,
    tipsRes,
    actionsCountRes,
    recentActionsRes,
    shopsRes,
    recsRes,
    reportsRes,
    userVotesRes,
    guestVotesRes,
    legacyVotesRes,
    checkinsRes,
    reviewsRes,
    sourceReviewsRes,
  ] = await adapter.batch(CATALOG_LOAD_STATEMENTS)

  const metaMap = Object.fromEntries(appMetaRes.results.map((row) => [row.key, row.value]))
  const catalogVersion = `${metaMap.catalog_version ?? '0'}:${metaMap.source_content_hash ?? ''}`
  const categoryLabelByKey = new Map(categoriesRes.results.map((row) => [row.key, row.label]))

  const recVotes = new Map()
  for (const batch of [userVotesRes.results, guestVotesRes.results]) {
    for (let i = 0; i < batch.length; i += 1) {
      const row = batch[i]
      const entry = recVotes.get(row.recommendation_id)
      if (entry) {
        entry.likes += Number(row.likes ?? 0)
        entry.dislikes += Number(row.dislikes ?? 0)
      } else {
        recVotes.set(row.recommendation_id, {
          likes: Number(row.likes ?? 0),
          dislikes: Number(row.dislikes ?? 0),
        })
      }
    }
  }

  const legacyVotesByShop = new Map()
  for (let i = 0; i < legacyVotesRes.results.length; i += 1) {
    const row = legacyVotesRes.results[i]
    legacyVotesByShop.set(row.shop_id, {
      likes: Number(row.likes ?? 0),
      dislikes: Number(row.dislikes ?? 0),
    })
  }

  const siteCheckinsByShop = new Map()
  for (let i = 0; i < checkinsRes.results.length; i += 1) {
    const row = checkinsRes.results[i]
    siteCheckinsByShop.set(row.shop_id, Number(row.n ?? 0))
  }

  const recsByShop = new Map()
  const recIdToShopId = new Map()
  for (let i = 0; i < recsRes.results.length; i += 1) {
    const rec = recsRes.results[i]
    recIdToShopId.set(rec.id, rec.shop_id)
    pushMapList(recsByShop, rec.shop_id, rec)
  }

  const warningRows = reportsRes.results
  const reportsByShop = new Map()
  const warningGroupKeys = new Set()
  for (let i = 0; i < warningRows.length; i += 1) {
    const rep = warningRows[i]
    warningGroupKeys.add(
      rep.target_kind === 'shop' ? `shop:${rep.shop_id}` : `${rep.target_kind}:${rep.target_normalized}`,
    )
    if (rep.shop_id) pushMapList(reportsByShop, rep.shop_id, rep)
  }
  for (const list of reportsByShop.values()) {
    if (list.length > 1) list.sort(cmpNullableSourceRowAsc)
  }

  const reviewsOverflow = reviewsRes.results.length >= SHOP_REVIEWS_PRELOAD_LIMIT
  const reviewsByShop = new Map()
  for (let i = 0; i < reviewsRes.results.length; i += 1) {
    const row = reviewsRes.results[i]
    const list = reviewsByShop.get(row.shop_id)
    if (list && list.length >= 100) continue
    pushMapList(reviewsByShop, row.shop_id, {
      id: row.id,
      content: row.content,
      userName: row.user_name,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })
  }

  const sourceReviewsByShop = new Map()
  for (let i = 0; i < sourceReviewsRes.results.length; i += 1) {
    const row = sourceReviewsRes.results[i]
    pushMapList(sourceReviewsByShop, row.shop_id, {
      id: row.id,
      content: row.content,
      recommendationId: row.recommendation_id,
      userName: row.user_name,
      authorName: row.author_name,
      createdAt: row.created_at,
    })
  }

  const mergedInto = new Map()
  const shopsById = new Map()
  const activeEntries = []
  const byCategory = new Map()
  const byDistrict = new Map()
  const byCategoryDistrict = new Map()
  const categoryCounts = new Map()
  const districtCounts = new Map()
  const recommenderCounts = new Map()

  const shopTotals = {
    places: 0,
    shops: 0,
    black_only: 0,
    recommendations: 0,
    likes: 0,
    source_likes: 0,
    site_likes: 0,
    site_dislikes: 0,
    site_checkins: 0,
    checkins: 0,
    praise: 0,
    criticism: 0,
  }

  for (let i = 0; i < shopsRes.results.length; i += 1) {
    const shop = shopsRes.results[i]
    if (shop.status === 'merged') {
      if (shop.merged_into) mergedInto.set(shop.id, shop.merged_into)
      continue
    }
    if (shop.status !== 'active') continue

    shopTotals.shops += 1
    const shopRecs = recsByShop.get(shop.id) ?? []
    const shopReports = reportsByShop.get(shop.id) ?? []
    const recCount = shopRecs.length
    const reportCount = shopReports.length

    if (recCount === 0) {
      if (reportCount > 0) shopTotals.black_only += 1
      continue
    }

    const legacy = legacyVotesByShop.get(shop.id)
    const legacyLikes = legacy?.likes ?? 0
    const legacyDislikes = legacy?.dislikes ?? 0
    const siteCheckinCount = siteCheckinsByShop.get(shop.id) ?? 0
    let siteLikeCount = legacyLikes
    let siteDislikeCount = legacyDislikes
    let sourceLikeCount = 0
    let praiseCount = 0
    let criticismCount = 0
    let feedbackCount = 0
    let checkinCount = 0
    const recommenderSet = new Set()
    const recBriefs = new Array(recCount)

    for (let j = 0; j < recCount; j += 1) {
      const rec = shopRecs[j]
      const rv = recVotes.get(rec.id)
      const rLikes = rv?.likes ?? 0
      const rDislikes = rv?.dislikes ?? 0
      siteLikeCount += rLikes
      siteDislikeCount += rDislikes
      sourceLikeCount += (rec.source_likes_sheet ?? 0) + (rec.source_likes_log ?? 0)
      praiseCount += rec.source_praise ?? 0
      criticismCount += rec.source_criticism ?? 0
      feedbackCount += rec.source_feedback_count ?? 0
      checkinCount += rec.source_checkins ?? 0

      if (rec.recommender_name && rec.recommender_name.trim() !== '') {
        recommenderSet.add(rec.recommender_name)
        recommenderCounts.set(rec.recommender_name, (recommenderCounts.get(rec.recommender_name) ?? 0) + 1)
      }

      recBriefs[j] = toRecommendationBrief(rec, { siteLikes: rLikes, siteDislikes: rDislikes })
    }

    const primary = shopRecs[0]
    const categoryLabel = categoryLabelByKey.get(shop.category) ?? null
    const district = shop.district || null
    const summary = {
      id: shop.id,
      name: shop.name,
      category: shop.category,
      district,
      scope: shop.scope,
      item: primary.item || null,
      address: shop.address || null,
      dishes: primary.dishes || null,
      price: primary.price || null,
      recommender: primary.recommender_name || null,
      likes: sourceLikeCount + siteLikeCount,
      sourceLikes: sourceLikeCount,
      siteLikes: siteLikeCount,
      siteDislikes: siteDislikeCount,
      siteCheckins: siteCheckinCount,
      legacyLikes,
      legacyDislikes,
      praise: praiseCount,
      criticism: criticismCount,
      checkins: checkinCount,
      feedbackCount,
      warned: reportCount > 0,
      warningCount: reportCount,
      recommendationCount: recCount,
      snippet: snippetFromRawRow(primary),
      source: { tab: primary.source_tab, row: primary.source_row },
      checkedIn: false,
    }

    const listSummaryNoMatch = {
      ...summary,
      recommendations: recBriefs,
      matchedRecommendationIds: [],
    }

    const entry = {
      shopId: shop.id,
      name: shop.name,
      nameFolded: foldAscii(shop.name),
      category: shop.category,
      categoryLabel,
      district,
      address: shop.address || null,
      scope: shop.scope,
      sortOrder: shop.sort_order,
      searchTextLower: foldAscii(shop.search_text),
      shopMatchText: null, // lazy
      totalLikes: sourceLikeCount + siteLikeCount,
      siteLikeCount,
      praiseRank: praiseCount + sourceLikeCount + siteLikeCount,
      praiseCount,
      criticismRank: criticismCount + siteDislikeCount,
      feedbackCount,
      primaryRecommendationId: primary.id,
      recommenderSet,
      recs: shopRecs,
      recBriefs,
      recFulls: null, // lazy
      recSearchTexts: null, // lazy
      warnings: shopReports.length ? shopReports.map(toWarningReport) : [],
      reviews: reviewsByShop.get(shop.id) ?? [],
      sourceReviews: sourceReviewsByShop.get(shop.id) ?? [],
      summary,
      summaryWithPrimary: null, // lazy
      listSummaryNoMatch,
      detailItem: null, // lazy
      relatedEntries: null, // lazy
    }

    shopsById.set(shop.id, entry)
    activeEntries.push(entry)

    shopTotals.places += 1
    shopTotals.recommendations += recCount
    shopTotals.likes += sourceLikeCount + siteLikeCount
    shopTotals.source_likes += sourceLikeCount
    shopTotals.site_likes += siteLikeCount
    shopTotals.site_dislikes += siteDislikeCount
    shopTotals.site_checkins += siteCheckinCount
    shopTotals.checkins += checkinCount
    shopTotals.praise += praiseCount
    shopTotals.criticism += criticismCount

    if (shop.category) {
      categoryCounts.set(shop.category, (categoryCounts.get(shop.category) ?? 0) + 1)
      pushMapList(byCategory, shop.category, entry)
    }
    if (district) {
      districtCounts.set(district, (districtCounts.get(district) ?? 0) + 1)
      pushMapList(byDistrict, district, entry)
      if (shop.category) pushMapList(byCategoryDistrict, `${shop.category}\0${district}`, entry)
    }
  }

  const sortComparators = Object.assign(Object.create(null), {
    default: cmpDefault,
    likes: (a, b) =>
      (b.totalLikes - a.totalLikes)
      || (b.praiseCount - a.praiseCount)
      || (b.feedbackCount - a.feedbackCount)
      || cmpDefault(a, b),
    praise: (a, b) =>
      (b.praiseRank - a.praiseRank)
      || (b.praiseCount - a.praiseCount)
      || (b.feedbackCount - a.feedbackCount)
      || cmpDefault(a, b),
    feedback: (a, b) =>
      (b.feedbackCount - a.feedbackCount)
      || (b.totalLikes - a.totalLikes)
      || cmpDefault(a, b),
    criticism: (a, b) =>
      (b.criticismRank - a.criticismRank)
      || (b.totalLikes - a.totalLikes)
      || cmpDefault(a, b),
    name: (a, b) =>
      cmpText(a.nameFolded, b.nameFolded)
      || cmpDefault(a, b),
  })

  const bySort = Object.assign(Object.create(null), {
    default: activeEntries,
  })

  const categoryRows = categoriesRes.results.map((row) => ({
    key: row.key,
    label: row.label,
    description: row.description,
    sort_order: row.sort_order,
    count: categoryCounts.get(row.key) ?? 0,
  }))
  const districtRows = districtsRes.results.map((row) => ({
    name: row.name,
    kind: row.kind,
    sort_order: row.sort_order,
    count: districtCounts.get(row.name) ?? 0,
  }))
  const recommenders = [...recommenderCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => (b.count - a.count) || cmpText(a.name, b.name))
  const warningTotals = {
    total_reports: warningRows.length,
    total_groups: warningGroupKeys.size,
  }
  const tipsList = tipsRes.results.map((row) => ({
    id: row.id,
    sourceRow: row.source_row,
    method: row.method || '',
    name: row.name,
    icon: row.icon || '',
    example: row.example || '',
    description: row.description || '',
  }))

  return {
    catalogVersion,
    reviewsOverflow,
    shopsById,
    recIdToShopId,
    mergedInto,
    bySort,
    sortComparators,
    byCategory,
    byDistrict,
    byCategoryDistrict,
    warningRows,
    raw: {
      metaMap,
      shopTotals,
      warningTotals,
      categoryRows,
      districtRows,
      sourceTabs: sourceTabsRes.results,
      aboutNotes: aboutNotesRes.results,
      actionsCount: Number(actionsCountRes.results[0]?.n ?? 0),
      recentActions: recentActionsRes.results,
      recommenders,
      tipsList,
    },
    cache: {
      meta: null,
      stats: null,
      tips: null,
      warnings: null,
      bootstrap: null,
      shopOptions: null,
    },
    encoded: Object.create(null),
    dynamicEncoded: new Map(),
  }
}

export function resolveCanonicalShopId(snapshot, id) {
  let shopId = snapshot.recIdToShopId.get(id) ?? id
  for (let depth = 0; depth < 8; depth += 1) {
    const next = snapshot.mergedInto.get(shopId)
    if (!next) break
    shopId = next
  }
  return shopId
}

export function selectListItemsSlice(snapshot, params = {}) {
  const q = String(params.q ?? '').trim()
  const terms = splitQueryTerms(q, 8)
  const category = params.category && params.category !== 'all' ? String(params.category) : ''
  const district = params.district ? String(params.district) : ''
  const recommender = params.recommender ? String(params.recommender) : ''
  const pageSize = Math.min(60, Math.max(1, Number.parseInt(params.pageSize, 10) || 24))
  const requestedPage = Math.max(1, Number.parseInt(params.page, 10) || 1)

  const sourceList = getSortedEntries(snapshot, params.sort)
  let filtered
  if (!terms.length && !category && !district && !recommender) {
    filtered = sourceList
  } else {
    filtered = []
    for (let i = 0; i < sourceList.length; i += 1) {
      const entry = sourceList[i]
      if (category && entry.category !== category) continue
      if (district && entry.district !== district) continue
      if (recommender && !entry.recommenderSet.has(recommender)) continue
      if (terms.length > 0) {
        let matched = true
        for (let j = 0; j < terms.length; j += 1) {
          if (!entry.searchTextLower.includes(terms[j])) {
            matched = false
            break
          }
        }
        if (!matched) continue
      }
      filtered.push(entry)
    }
  }

  const total = filtered.length
  const totalPages = Math.ceil(total / pageSize)
  const page = Math.min(requestedPage, Math.max(1, totalPages))
  const offset = (page - 1) * pageSize
  const slice = filtered.slice(offset, offset + pageSize)
  return { q, terms, slice, total, page, pageSize, totalPages }
}

export function buildListItemsResult(selection, checkedShops = null) {
  const { q, terms, slice, total, page, pageSize, totalPages } = selection
  const hasViewer = Boolean(checkedShops && checkedShops.size > 0)
  const items = slice.map((entry) => {
    const checkedIn = hasViewer ? checkedShops.has(entry.shopId) : false
    if (!q && !checkedIn) return entry.listSummaryNoMatch
    const matchedRecommendationIds = q ? matchEntryRecommendations(entry, terms).map((rec) => rec.id) : []
    return {
      ...entry.summary,
      checkedIn,
      recommendations: entry.recBriefs,
      matchedRecommendationIds,
    }
  })
  return { items, total, page, pageSize, totalPages }
}

export function queryRandomItem(snapshot, params = {}) {
  const category = String(params.category ?? '').trim()
  const district = String(params.district ?? '').trim()
  const exclude = String(params.exclude ?? '').trim()

  let pool
  if (category && category !== 'all' && district) {
    pool = snapshot.byCategoryDistrict.get(`${category}\0${district}`) ?? []
  } else if (category && category !== 'all') {
    pool = snapshot.byCategory.get(category) ?? []
  } else if (district) {
    pool = snapshot.byDistrict.get(district) ?? []
  } else {
    pool = snapshot.bySort.default
  }

  if (pool.length === 0) return { item: null }
  let chosen
  if (exclude && pool.length > 1) {
    const excludedIndex = pool.findIndex((entry) => entry.shopId === exclude)
    if (excludedIndex >= 0) {
      let pick = Math.floor(Math.random() * (pool.length - 1))
      if (pick >= excludedIndex) pick += 1
      chosen = pool[pick]
    }
  }
  if (!chosen) chosen = pool[Math.floor(Math.random() * pool.length)]
  if (!chosen.summaryWithPrimary) {
    chosen.summaryWithPrimary = { ...chosen.summary, primaryRecommendationId: chosen.primaryRecommendationId }
  }
  return { item: chosen.summaryWithPrimary }
}

export function queryItemDetail(snapshot, id, {
  viewerVotes = null,
  checkedShops = null,
  myReview = null,
  overrideReviews = null,
} = {}) {
  const shopId = resolveCanonicalShopId(snapshot, id)
  const entry = snapshot.shopsById.get(shopId)
  if (!entry) return null

  const recFulls = ensureRecFulls(entry)
  const detailItem = getDetailItem(entry)
  const relatedEntries = getRelatedEntries(snapshot, entry)

  const hasVotes = Boolean(viewerVotes && viewerVotes.size > 0)
  const hasCheckins = Boolean(checkedShops && checkedShops.size > 0)

  const recommendations = hasVotes
    ? recFulls.map((rec) => {
        const myVote = viewerVotes.get(rec.id) ?? 0
        return myVote === 0 ? rec : { ...rec, myVote }
      })
    : recFulls

  const shopChecked = hasCheckins && checkedShops.has(entry.shopId)
  const item = shopChecked ? { ...detailItem, checkedIn: true } : detailItem
  const related = hasCheckins
    ? relatedEntries.map((rel) => (
        checkedShops.has(rel.shopId) ? { ...rel.summary, checkedIn: true } : rel.summary
      ))
    : relatedEntries.map((rel) => rel.summary)

  return {
    item,
    warnings: entry.warnings,
    recommendations,
    related,
    reviews: overrideReviews ?? entry.reviews,
    myReview: myReview ?? null,
    sourceReviews: entry.sourceReviews,
  }
}

export function querySuggest(snapshot, q, limit = 6) {
  const query = normalizeQuery(q)
  const terms = splitQueryTerms(query, 8)
  if (terms.length === 0) return { suggestions: [] }

  const phrase = terms.join(' ')
  const size = Math.min(10, Math.max(1, Number.parseInt(limit, 10) || 6))
  const candidateLimit = Math.min(60, Math.max(size * 8, 24))
  const prio0 = []
  const prio1 = []
  const list = snapshot.bySort.default

  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i]
    let matched = true
    for (let j = 0; j < terms.length; j += 1) {
      if (!entry.searchTextLower.includes(terms[j])) {
        matched = false
        break
      }
    }
    if (!matched) continue
    if (entry.nameFolded.includes(phrase)) {
      prio0.push(entry)
      if (prio0.length >= candidateLimit) break
    } else if (prio0.length + prio1.length < candidateLimit) {
      prio1.push(entry)
    }
  }

  const candidates = prio0.length >= candidateLimit
    ? prio0.slice(0, candidateLimit)
    : [...prio0, ...prio1.slice(0, candidateLimit - prio0.length)]

  const suggestions = []
  for (const entry of candidates) {
    if (suggestions.length >= size) break
    const matches = matchEntryRecommendations(entry, terms)
    const chosen = matches.length > 0
      ? matches
      : [entry.recs[0]].filter(Boolean)
    const seen = new Set()
    for (const rec of chosen) {
      if (suggestions.length >= size) break
      if (seen.has(rec.id)) continue
      seen.add(rec.id)
      const name = recommendationName(rec, entry.category)
      const value = name ? `${entry.name} ${name}` : entry.name
      const label = name ? `${entry.name} · ${name}` : entry.name
      suggestions.push({
        id: entry.shopId,
        name: entry.name,
        item: name || null,
        label,
        value,
        category: entry.category,
        district: entry.district,
        recommendationId: rec.id,
      })
    }
  }
  return { suggestions }
}

export function queryWarnings(snapshot, q = '') {
  const normalized = normalizeQuery(q)
  if (!normalized) return getWarningsPayload(snapshot)
  const filtered = filterWarningRows(snapshot.warningRows, q)
  const groups = groupWarnings(filtered)
  return {
    groups,
    totalReports: filtered.length,
    totalGroups: groups.length,
  }
}

export function getOrEncodeDynamic(snapshot, key, compute) {
  const hit = snapshot.dynamicEncoded.get(key)
  if (hit !== undefined) return hit
  const data = compute()
  if (data === null) return null
  const encoded = encodeJsonPayload(data)
  if (snapshot.dynamicEncoded.size >= MAX_DYNAMIC_ENCODED_CACHE) {
    snapshot.dynamicEncoded.delete(snapshot.dynamicEncoded.keys().next().value)
  }
  snapshot.dynamicEncoded.set(key, encoded)
  return encoded
}
