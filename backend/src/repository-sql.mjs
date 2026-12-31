/**
 * Shared pure row mappers, query normalizers, and response builders used by
 * `catalog-cache.mjs` and `repository-core.mjs`.
 *
 * Zero node:* imports — safe for Cloudflare Workers and Pages Functions.
 */

export const RECOMMENDATION_SELECT = `
  id, shop_id, origin, recommender_name, source_tab, source_row,
  item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
  source_feedback_count, source_praise, source_criticism,
  source_likes_sheet, source_likes_log, source_checkins, sort_order
`

export const QUERY_CHUNK_SIZE = 50

export function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

export function normalizeQuery(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().trim()
}

export function splitQueryTerms(value, maxTerms = 8) {
  const normalized = normalizeQuery(value)
  if (!normalized) return []
  return normalized.split(/\s+/).filter(Boolean).slice(0, maxTerms)
}

export function chunkArray(items, size = QUERY_CHUNK_SIZE) {
  const chunks = []
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size))
  }
  return chunks
}

/**
 * Normalize a viewer argument (either a legacy string userId or `{ userId, guestHash }`).
 * @param {string | { userId?: string | null, guestHash?: string | null } | null | undefined} viewer
 */
export function normalizeViewer(viewer) {
  if (!viewer) return { userId: null, guestHash: null, actorKey: null }
  if (typeof viewer === 'string') {
    const id = viewer.trim()
    return id ? { userId: id, guestHash: null, actorKey: `user:${id}` } : { userId: null, guestHash: null, actorKey: null }
  }
  const userId = typeof viewer.userId === 'string' && viewer.userId.trim() ? viewer.userId.trim() : null
  if (userId) return { userId, guestHash: null, actorKey: `user:${userId}` }
  const guestHash = typeof viewer.guestHash === 'string' && viewer.guestHash.trim() ? viewer.guestHash.trim() : null
  if (guestHash) return { userId: null, guestHash, actorKey: `guest:${guestHash}` }
  return { userId: null, guestHash: null, actorKey: null }
}

export function toRecommendation(row, { siteLikes = 0, siteDislikes = 0, myVote = 0 } = {}) {
  return {
    id: row.id,
    recommender: row.recommender_name || null,
    origin: row.origin,
    item: row.item || null,
    address: row.address || null,
    dishes: row.dishes || null,
    price: row.price || null,
    notes: parseJsonArray(row.notes),
    goodNotes: parseJsonArray(row.good_notes),
    badNotes: parseJsonArray(row.bad_notes),
    extraNotes: parseJsonArray(row.extra_notes),
    likes: (row.source_likes_sheet ?? 0) + (row.source_likes_log ?? 0),
    praise: row.source_praise ?? 0,
    criticism: row.source_criticism ?? 0,
    siteLikes,
    siteDislikes,
    myVote,
    checkins: row.source_checkins ?? 0,
    feedbackCount: row.source_feedback_count ?? 0,
    likesBreakdown: {
      sheet: row.source_likes_sheet ?? 0,
      actionLog: row.source_likes_log ?? 0,
    },
    source: { tab: row.source_tab, row: row.source_row },
  }
}

export function toRecommendationBrief(row, { siteLikes = 0, siteDislikes = 0 } = {}) {
  return {
    id: row.id,
    item: row.item || null,
    dishes: row.dishes || null,
    price: row.price || null,
    recommender: row.recommender_name || null,
    likes: (row.source_likes_sheet ?? 0) + (row.source_likes_log ?? 0),
    praise: row.source_praise ?? 0,
    criticism: row.source_criticism ?? 0,
    siteLikes,
    siteDislikes,
    checkins: row.source_checkins ?? 0,
    feedbackCount: row.source_feedback_count ?? 0,
  }
}

export function recommendationName(row, category) {
  if (category === 'drink' || category === 'snack') return row.item || row.dishes || ''
  return row.dishes || row.item || ''
}

export function toWarningReport(row) {
  return {
    id: row.id,
    name: row.name,
    address: row.address || null,
    avoidDishes: row.avoid_dishes || null,
    reporter: row.reporter_name || null,
    image: row.image || null,
    feedback: row.feedback || null,
    extra: row.extra || null,
    sourceRow: row.source_row,
    targetKind: row.target_kind,
    shopId: row.shop_id || null,
    targetLabel: row.target_label || null,
  }
}

export function groupWarnings(rows) {
  const groups = new Map()
  for (const row of rows) {
    const report = toWarningReport(row)
    const key = row.target_kind === 'shop'
      ? `shop:${row.shop_id}`
      : `${row.target_kind}:${row.target_normalized}`
    let group = groups.get(key)
    if (!group) {
      group = {
        id: row.target_kind === 'shop' ? row.shop_id : row.id,
        key,
        name: row.target_label || row.name,
        targetKind: row.target_kind,
        shopId: row.shop_id || null,
        reports: [],
      }
      groups.set(key, group)
    }
    group.reports.push(report)
  }
  return [...groups.values()].map((group) => {
    const reports = group.reports
    const unique = (values) => [...new Set(values.filter(Boolean))]
    return {
      ...group,
      reportCount: reports.length,
      addresses: unique(reports.map((report) => report.address)),
      avoidDishes: unique(reports.map((report) => report.avoidDishes)),
      reporters: unique(reports.map((report) => report.reporter)),
      sourceRows: reports.map((report) => report.sourceRow).filter((value) => value !== null),
    }
  })
}

export function filterWarningRows(rows, q = '') {
  const terms = splitQueryTerms(q)
  if (terms.length === 0) return rows
  return rows.filter((row) => {
    const haystack = normalizeQuery([
      row.target_label, row.name, row.address, row.avoid_dishes,
      row.reporter_name, row.feedback, row.extra,
    ].filter(Boolean).join(' '))
    return terms.every((term) => haystack.includes(term))
  })
}

export function buildQualityFromMeta(meta) {
  let parsed = {}
  try {
    parsed = JSON.parse(meta.quality_json ?? '{}') || {}
  } catch {
    parsed = {}
  }
  return {
    missingAddress: parsed.missingAddress ?? 0,
    missingDishOrItem: parsed.missingDishOrItem ?? 0,
    missingRecommender: parsed.missingRecommender ?? 0,
    unnamedPlaces: parsed.unnamedPlaces ?? 0,
    duplicateWarningReports: parsed.duplicateWarningReports ?? 0,
  }
}

export function buildMetaResponse({
  metaMap,
  shopTotals,
  warningTotals,
  tipsCount,
  contributorTotal,
  categoryRows,
  districtRows,
  tabs,
  recommenders,
}) {
  const siteTitle = metaMap.title || '深圳焚诀'
  return {
    site: {
      name: '深圳焚诀',
      title: siteTitle,
      tagline: '深圳本地美食 · 群友共创',
      description: '深圳本地美食检索：推荐、避雷、省钱攻略与区域榜单。',
    },
    summaryNote: metaMap.summary_note || '',
    totals: {
      items: shopTotals?.places ?? 0,
      shops: shopTotals?.shops ?? 0,
      blackOnlyShops: shopTotals?.black_only ?? 0,
      recommendations: shopTotals?.recommendations ?? 0,
      warnings: warningTotals?.total_reports ?? 0,
      warningGroups: warningTotals?.total_groups ?? 0,
      tips: tipsCount ?? 0,
      contributors: contributorTotal ?? 0,
    },
    categories: categoryRows.map((row) => ({ ...row })),
    districts: districtRows.map((row) => ({ ...row })),
    recommenders: recommenders.map((row) => ({ ...row })),
    source: {
      title: siteTitle,
      docId: metaMap.doc_id || '',
      url: metaMap.doc_url || '',
      exportedAt: metaMap.exported_at || '',
      importedAt: metaMap.imported_at || '',
      lastSyncedAt: metaMap.last_sync_at || metaMap.imported_at || '',
      lastSyncStatus: metaMap.last_sync_status || '',
      tabs: tabs.map((row) => ({ ...row })),
    },
  }
}

export function buildStatsResponse({
  metaMap,
  aboutRows,
  shopTotals,
  warningTotals,
  contributorTotal,
  tipsCount,
  actionsCount,
  categoryRows,
  districtRows,
  topContributors,
  topLikedRows,
  recentActionRows,
}) {
  const parseKind = (kind) => aboutRows
    .filter((row) => row.kind === kind)
    .map((row) => {
      try { return JSON.parse(row.payload) } catch { return null }
    })
    .filter(Boolean)

  const categories = categoryRows.map((row) => ({ ...row }))
  const categoryMap = Object.fromEntries(categories.map((row) => [row.key, row.count]))

  return {
    totals: {
      places: shopTotals?.places ?? 0,
      shops: shopTotals?.shops ?? 0,
      blackOnlyShops: shopTotals?.black_only ?? 0,
      recommendations: shopTotals?.recommendations ?? 0,
      food: categoryMap.food ?? 0,
      drink: categoryMap.drink ?? 0,
      snack: categoryMap.snack ?? 0,
      entertainment: categoryMap.entertainment ?? 0,
      contributors: contributorTotal ?? 0,
      tips: tipsCount ?? 0,
      warnings: warningTotals?.total_reports ?? 0,
      warningGroups: warningTotals?.total_groups ?? 0,
      likes: shopTotals?.likes ?? 0,
      sourceLikes: shopTotals?.source_likes ?? 0,
      siteLikes: shopTotals?.site_likes ?? 0,
      siteDislikes: shopTotals?.site_dislikes ?? 0,
      siteCheckins: shopTotals?.site_checkins ?? 0,
      checkins: shopTotals?.checkins ?? 0,
      praise: shopTotals?.praise ?? 0,
      criticism: shopTotals?.criticism ?? 0,
      actions: actionsCount ?? 0,
    },
    categories,
    districts: districtRows.map((row) => ({ ...row })),
    topContributors: topContributors.map((row) => ({ ...row })),
    topLiked: topLikedRows,
    recentActions: recentActionRows.map((row) => ({
      id: row.id,
      store: row.store,
      action: row.action,
      district: row.district || null,
      sourceRow: row.source_row,
      matchedPlaceId: row.matched_place_id || null,
    })),
    quality: buildQualityFromMeta(metaMap),
    about: {
      summaryNote: metaMap.summary_note || '',
      qualityIssues: parseKind('quality_issue'),
      nextSteps: parseKind('next_step'),
      contentProfile: parseKind('content_profile'),
    },
  }
}
