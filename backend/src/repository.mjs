/**
 * Read-only data access for the v2 schema. SQL stays here so the HTTP layer
 * only deals with requests, responses and status codes.
 */
import { DatabaseSync } from 'node:sqlite'

const BASE_CTE = `
WITH primary_rec AS (
  SELECT r.*, ROW_NUMBER() OVER (
    PARTITION BY r.shop_id ORDER BY r.sort_order ASC, r.id ASC
  ) AS rn
  FROM recommendations r
  WHERE r.status = 'published'
),
base AS (
  SELECT
    s.id AS shop_id, s.name AS shop_name, s.category, s.district,
    s.address AS shop_address, s.scope, s.sort_order AS shop_sort_order,
    s.search_text,
    st.recommendation_count, st.report_count, st.site_like_count, st.site_dislike_count,
    st.source_like_count, st.praise_count, st.criticism_count,
    st.feedback_count, st.checkin_count,
    p.id AS recommendation_id, p.recommender_name, p.source_tab, p.source_row,
    p.item, p.dishes, p.price, p.notes, p.good_notes, p.bad_notes, p.extra_notes
  FROM shops s
  JOIN shop_stats st ON st.shop_id = s.id
  JOIN primary_rec p ON p.shop_id = s.id AND p.rn = 1
  WHERE s.status = 'active' AND st.recommendation_count > 0
)
`

const SORT_SQL = {
  default: 'shop_sort_order ASC, shop_id ASC',
  likes: '(source_like_count + site_like_count) DESC, praise_count DESC, feedback_count DESC, shop_sort_order ASC, shop_id ASC',
  praise: '(praise_count + source_like_count + site_like_count) DESC, praise_count DESC, feedback_count DESC, shop_sort_order ASC, shop_id ASC',
  feedback: 'feedback_count DESC, (source_like_count + site_like_count) DESC, shop_sort_order ASC, shop_id ASC',
  criticism: '(criticism_count + site_dislike_count) DESC, (source_like_count + site_like_count) DESC, shop_sort_order ASC, shop_id ASC',
  name: 'shop_name COLLATE NOCASE ASC, shop_sort_order ASC, shop_id ASC',
}

function parseJsonArray(value) {
  try {
    const parsed = JSON.parse(value ?? '[]')
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function escapeLike(value) {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`)
}

function normalizeQuery(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().trim()
}

function snippetOf(row) {
  const candidates = [
    ...parseJsonArray(row.notes),
    ...parseJsonArray(row.extra_notes),
    ...parseJsonArray(row.good_notes),
    ...parseJsonArray(row.bad_notes),
  ].filter((text) => typeof text === 'string' && text.trim())
  if (candidates.length === 0) return ''
  const flat = candidates[0].replace(/\s+/g, ' ').trim()
  return flat.length > 150 ? `${flat.slice(0, 150)}…` : flat
}

function toSummary(row, liked = false, disliked = false) {
  return {
    id: row.shop_id,
    name: row.shop_name,
    category: row.category,
    district: row.district || null,
    scope: row.scope,
    item: row.item || null,
    address: row.shop_address || null,
    dishes: row.dishes || null,
    price: row.price || null,
    recommender: row.recommender_name || null,
    likes: (row.source_like_count ?? 0) + (row.site_like_count ?? 0),
    sourceLikes: row.source_like_count ?? 0,
    siteLikes: row.site_like_count ?? 0,
    siteDislikes: row.site_dislike_count ?? 0,
    liked: Boolean(liked),
    disliked: Boolean(disliked),
    praise: row.praise_count,
    criticism: row.criticism_count,
    checkins: row.checkin_count,
    feedbackCount: row.feedback_count,
    warned: row.report_count > 0,
    warningCount: row.report_count,
    recommendationCount: row.recommendation_count,
    snippet: snippetOf(row),
    source: { tab: row.source_tab, row: row.source_row },
  }
}

function toRecommendation(row) {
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
    checkins: row.source_checkins ?? 0,
    feedbackCount: row.source_feedback_count ?? 0,
    likesBreakdown: {
      sheet: row.source_likes_sheet ?? 0,
      actionLog: row.source_likes_log ?? 0,
    },
    source: { tab: row.source_tab, row: row.source_row },
  }
}

function toWarningReport(row) {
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

function groupWarnings(rows) {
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

/**
 * @param {string} dbPath absolute path to the read-only SQLite database
 */
export function createRepository(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })

  const metaValue = (key) => db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key)?.value
  const count = (sql, ...params) => db.prepare(sql).get(...params).n

  function categories() {
    return db.prepare(`
      SELECT c.key, c.label, c.description, c.sort_order, COUNT(st.shop_id) AS count
      FROM categories c
      LEFT JOIN shop_stats st
        ON st.category = c.key
       AND st.status = 'active'
       AND st.recommendation_count > 0
      GROUP BY c.key
      ORDER BY c.sort_order
    `).all().map((row) => ({ ...row }))
  }

  function districts() {
    return db.prepare(`
      SELECT d.name, d.kind, d.sort_order, COUNT(st.shop_id) AS count
      FROM districts d
      LEFT JOIN shop_stats st
        ON st.district = d.name
       AND st.status = 'active'
       AND st.recommendation_count > 0
      GROUP BY d.name
      ORDER BY d.sort_order
    `).all().map((row) => ({ ...row }))
  }

  function listableShopCount() {
    return count("SELECT COUNT(*) AS n FROM shop_stats WHERE status = 'active' AND recommendation_count > 0")
  }

  function totalShopCount() {
    return count("SELECT COUNT(*) AS n FROM shops WHERE status = 'active'")
  }

  function blackOnlyShopCount() {
    return count(`SELECT COUNT(*) AS n FROM shop_stats
      WHERE status = 'active' AND recommendation_count = 0 AND report_count > 0`)
  }

  function recommendationCount() {
    return count("SELECT COUNT(*) AS n FROM recommendations WHERE status = 'published'")
  }

  function contributorCount() {
    return count(`
      SELECT COUNT(DISTINCT recommender_name) AS n
      FROM recommendations
      WHERE status = 'published'
        AND recommender_name IS NOT NULL
        AND TRIM(recommender_name) <> ''
    `)
  }

  function listWarnings(q) {
    return listWarningsInternal(q)
  }

  function shopVoteMap(viewerId, shopIds) {
    const votes = new Map()
    if (!viewerId || shopIds.length === 0) return votes
    const placeholders = shopIds.map(() => '?').join(',')
    const rows = db.prepare(`
      SELECT shop_id, value FROM votes
      WHERE user_id = ? AND shop_id IN (${placeholders})
    `).all(viewerId, ...shopIds)
    for (const row of rows) votes.set(row.shop_id, row.value)
    return votes
  }

  function listItems(params = {}, viewerId = null) {
    const conditions = []
    const values = []
    const q = String(params.q ?? '').trim()

    if (q) {
      const terms = q.split(/\s+/).filter(Boolean).slice(0, 8)
      for (const term of terms) {
        conditions.push("search_text LIKE ? ESCAPE '\\'")
        values.push(`%${escapeLike(term.normalize('NFKC').toLowerCase())}%`)
      }
    }
    if (params.category && params.category !== 'all') {
      conditions.push('category = ?')
      values.push(params.category)
    }
    if (params.district) {
      conditions.push('district = ?')
      values.push(params.district)
    }
    if (params.recommender) {
      conditions.push(`EXISTS (
        SELECT 1 FROM recommendations r
        WHERE r.shop_id = base.shop_id AND r.status = 'published'
          AND r.recommender_name = ?
      )`)
      values.push(params.recommender)
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const sort = SORT_SQL[params.sort] ?? SORT_SQL.default

    const total = db.prepare(`${BASE_CTE} SELECT COUNT(*) AS n FROM base ${where}`).get(...values).n

    const pageSize = Math.min(60, Math.max(1, Number.parseInt(params.pageSize, 10) || 24))
    const totalPages = Math.ceil(total / pageSize)
    const requestedPage = Math.max(1, Number.parseInt(params.page, 10) || 1)
    const page = Math.min(requestedPage, Math.max(1, totalPages))
    const offset = (page - 1) * pageSize

    const rows = db.prepare(`
      ${BASE_CTE}
      SELECT * FROM base
      ${where}
      ORDER BY ${sort}
      LIMIT ? OFFSET ?
    `).all(...values, pageSize, offset)

    const votes = shopVoteMap(viewerId, rows.map((row) => row.shop_id))
    return {
      items: rows.map((row) => {
        const value = votes.get(row.shop_id)
        return toSummary(row, value === 1, value === -1)
      }),
      total,
      page,
      pageSize,
      totalPages,
    }
  }

  function listShopOptions() {
    return db.prepare(`
      SELECT s.id, s.name, s.category, s.district, s.scope
      FROM shops s
      JOIN shop_stats st ON st.shop_id = s.id
      WHERE s.status = 'active' AND st.recommendation_count > 0
      ORDER BY s.sort_order ASC, s.id ASC
    `).all().map((row) => ({ ...row }))
  }

  function getItem(id, viewerId = null) {
    // Compatibility: old /place/:id links point at a recommendation row.
    const byRecommendation = db.prepare(`
      SELECT shop_id FROM recommendations WHERE id = ? AND status = 'published'
    `).get(id)
    const shopId = byRecommendation?.shop_id ?? id

    const row = db.prepare(`${BASE_CTE} SELECT * FROM base WHERE shop_id = ?`).get(shopId)
    if (!row) return null

    const recommendations = db.prepare(`
      SELECT id, shop_id, origin, recommender_name, source_tab, source_row,
             item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
             source_feedback_count, source_praise, source_criticism,
             source_likes_sheet, source_likes_log, source_checkins
      FROM recommendations
      WHERE shop_id = ? AND status = 'published'
      ORDER BY sort_order ASC, id ASC
    `).all(shopId).map(toRecommendation)

    const reportRows = db.prepare(`
      SELECT id, target_kind, shop_id, target_label, target_normalized,
             name, normalized_name, address, avoid_dishes, reporter_name,
             image, feedback, extra, source_row
      FROM reports
      WHERE shop_id = ? AND status = 'published'
      ORDER BY source_row ASC, id ASC
    `).all(shopId)

    const voteRow = viewerId
      ? db.prepare('SELECT value FROM votes WHERE user_id = ? AND shop_id = ?').get(viewerId, shopId)
      : null
    const summary = toSummary(row, voteRow?.value === 1, voteRow?.value === -1)
    const primary = recommendations[0] ?? null
    const item = {
      ...summary,
      notes: primary?.notes ?? [],
      goodNotes: primary?.goodNotes ?? [],
      badNotes: primary?.badNotes ?? [],
      extraNotes: primary?.extraNotes ?? [],
      likesBreakdown: {
        sheet: recommendations.reduce((sum, rec) => sum + rec.likesBreakdown.sheet, 0),
        actionLog: recommendations.reduce((sum, rec) => sum + rec.likesBreakdown.actionLog, 0),
        site: row.site_like_count,
      },
    }

    const relatedConditions = ['shop_id <> ?', 'category = ?']
    const relatedValues = [shopId, row.category]
    if (row.district) {
      relatedConditions.push('district = ?')
      relatedValues.push(row.district)
    }
    const related = db.prepare(`
      ${BASE_CTE}
      SELECT * FROM base
      WHERE ${relatedConditions.join(' AND ')}
      ORDER BY ${SORT_SQL.default}
      LIMIT 4
    `).all(...relatedValues).map(toSummary)

    return {
      item,
      warnings: reportRows.map(toWarningReport),
      recommendations,
      related,
    }
  }

  function suggest(q, limit = 6) {
    const query = normalizeQuery(q)
    if (!query) return { suggestions: [] }
    const size = Math.min(10, Math.max(1, Number.parseInt(limit, 10) || 6))
    const like = `%${escapeLike(query)}%`
    const rows = db.prepare(`
      ${BASE_CTE}
      SELECT * FROM base
      WHERE search_text LIKE ? ESCAPE '\\'
      ORDER BY
        CASE WHEN LOWER(shop_name) LIKE ? ESCAPE '\\' THEN 0 ELSE 1 END,
        shop_sort_order ASC, shop_id ASC
      LIMIT ?
    `).all(like, like, size)

    return {
      suggestions: rows.map((row) => {
        const value = row.item ? `${row.shop_name} ${row.item}` : row.shop_name
        const label = row.item ? `${row.shop_name} · ${row.item}` : row.shop_name
        return {
          id: row.shop_id,
          name: row.shop_name,
          item: row.item || null,
          label,
          value,
          category: row.category,
          district: row.district || null,
        }
      }),
    }
  }

  function listWarningsInternal(q = '') {
    const rows = db.prepare(`
      SELECT id, target_kind, shop_id, target_label, target_normalized,
             name, normalized_name, address, avoid_dishes, reporter_name,
             image, feedback, extra, source_row
      FROM reports
      WHERE status = 'published'
      ORDER BY COALESCE(source_row, 999999) ASC, id ASC
    `).all()
    const query = normalizeQuery(q)
    const filtered = query
      ? rows.filter((row) => normalizeQuery([
          row.target_label, row.name, row.address, row.avoid_dishes,
          row.reporter_name, row.feedback, row.extra,
        ].filter(Boolean).join(' ')).includes(query))
      : rows
    const groups = groupWarnings(filtered)
    return {
      groups,
      totalReports: filtered.length,
      totalGroups: groups.length,
    }
  }

  function listTips() {
    const tips = db.prepare(`
      SELECT id, source_row, method, name, icon, example, description
      FROM tips
      ORDER BY source_row ASC
    `).all().map((row) => ({
      id: row.id,
      sourceRow: row.source_row,
      method: row.method || '',
      name: row.name,
      icon: row.icon || '',
      example: row.example || '',
      description: row.description || '',
    }))
    return { tips, total: tips.length }
  }

  function getMeta() {
    const siteTitle = metaValue('title') || '深圳焚诀'
    const meta = {
      title: siteTitle,
      docId: metaValue('doc_id') || '',
      docUrl: metaValue('doc_url') || '',
      exportedAt: metaValue('exported_at') || '',
      importedAt: metaValue('imported_at') || '',
      summaryNote: metaValue('summary_note') || '',
    }
    const tabs = db.prepare(`
      SELECT id, name, kind, cells, rows FROM source_tabs ORDER BY rowid ASC
    `).all().map((row) => ({ ...row }))
    const recommenders = db.prepare(`
      SELECT recommender_name AS name, COUNT(*) AS count
      FROM recommendations
      WHERE status = 'published'
        AND recommender_name IS NOT NULL
        AND TRIM(recommender_name) <> ''
      GROUP BY recommender_name
      ORDER BY count DESC, name ASC
    `).all().map((row) => ({ ...row }))
    const warnings = listWarningsInternal('')

    return {
      site: {
        name: '深圳焚诀',
        title: siteTitle,
        tagline: '深圳本地美食 · 群友共创',
        description: '深圳本地美食检索：推荐、避雷、省钱攻略与区域榜单。',
      },
      totals: {
        items: listableShopCount(),
        shops: totalShopCount(),
        blackOnlyShops: blackOnlyShopCount(),
        recommendations: recommendationCount(),
        warnings: warnings.totalReports,
        warningGroups: warnings.totalGroups,
        tips: count('SELECT COUNT(*) AS n FROM tips'),
        contributors: contributorCount(),
      },
      categories: categories(),
      districts: districts(),
      recommenders,
      source: {
        title: siteTitle,
        docId: meta.docId,
        url: meta.docUrl,
        exportedAt: meta.exportedAt,
        importedAt: meta.importedAt,
        tabs,
      },
    }
  }

  function getStats() {
    const meta = Object.fromEntries(db.prepare('SELECT key, value FROM app_meta').all().map((row) => [row.key, row.value]))
    let quality
    try {
      const parsed = JSON.parse(meta.quality_json ?? '{}')
      quality = {
        missingAddress: parsed.missingAddress ?? 0,
        missingDishOrItem: parsed.missingDishOrItem ?? 0,
        missingRecommender: parsed.missingRecommender ?? 0,
        unnamedPlaces: parsed.unnamedPlaces ?? 0,
        duplicateWarningReports: parsed.duplicateWarningReports ?? 0,
      }
    } catch {
      quality = {
        missingAddress: 0,
        missingDishOrItem: 0,
        missingRecommender: 0,
        unnamedPlaces: 0,
        duplicateWarningReports: 0,
      }
    }

    const aboutRows = db.prepare('SELECT kind, position, payload FROM about_notes ORDER BY kind, position').all()
    const parseKind = (kind) => aboutRows
      .filter((row) => row.kind === kind)
      .map((row) => {
        try { return JSON.parse(row.payload) } catch { return null }
      })
      .filter(Boolean)

    const shopTotals = db.prepare(`
      SELECT
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN 1 ELSE 0 END) AS places,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS shops,
        SUM(CASE WHEN status = 'active' AND recommendation_count = 0 AND report_count > 0 THEN 1 ELSE 0 END) AS black_only,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN recommendation_count ELSE 0 END) AS recommendations,
        SUM(CASE WHEN status = 'active' THEN source_like_count + site_like_count ELSE 0 END) AS likes,
        SUM(CASE WHEN status = 'active' THEN source_like_count ELSE 0 END) AS source_likes,
        SUM(CASE WHEN status = 'active' THEN site_like_count ELSE 0 END) AS site_likes,
        SUM(CASE WHEN status = 'active' THEN site_dislike_count ELSE 0 END) AS site_dislikes,
        SUM(CASE WHEN status = 'active' THEN checkin_count ELSE 0 END) AS checkins,
        SUM(CASE WHEN status = 'active' THEN praise_count ELSE 0 END) AS praise,
        SUM(CASE WHEN status = 'active' THEN criticism_count ELSE 0 END) AS criticism
      FROM shop_stats
    `).get()
    const categoryRows = categories()
    const warnings = listWarningsInternal('')
    const categoryMap = Object.fromEntries(categoryRows.map((row) => [row.key, row.count]))

    return {
      totals: {
        places: shopTotals.places ?? 0,
        shops: shopTotals.shops ?? 0,
        blackOnlyShops: shopTotals.black_only ?? 0,
        recommendations: shopTotals.recommendations ?? 0,
        food: categoryMap.food ?? 0,
        drink: categoryMap.drink ?? 0,
        snack: categoryMap.snack ?? 0,
        entertainment: categoryMap.entertainment ?? 0,
        contributors: contributorCount(),
        tips: count('SELECT COUNT(*) AS n FROM tips'),
        warnings: warnings.totalReports,
        warningGroups: warnings.totalGroups,
        likes: shopTotals.likes ?? 0,
        sourceLikes: shopTotals.source_likes ?? 0,
        siteLikes: shopTotals.site_likes ?? 0,
        siteDislikes: shopTotals.site_dislikes ?? 0,
        checkins: shopTotals.checkins ?? 0,
        praise: shopTotals.praise ?? 0,
        criticism: shopTotals.criticism ?? 0,
        actions: count('SELECT COUNT(*) AS n FROM actions'),
      },
      categories: categoryRows,
      districts: districts(),
      topContributors: db.prepare(`
        SELECT recommender_name AS name, COUNT(*) AS count
        FROM recommendations
        WHERE status = 'published'
          AND recommender_name IS NOT NULL
          AND TRIM(recommender_name) <> ''
        GROUP BY recommender_name
        ORDER BY count DESC, name ASC
        LIMIT 10
      `).all().map((row) => ({ ...row })),
      topLiked: db.prepare(`
        ${BASE_CTE}
        SELECT * FROM base
        ORDER BY ${SORT_SQL.praise}
        LIMIT 8
      `).all().map(toSummary),
      recentActions: db.prepare(`
        SELECT id, store, action, district, source_row, matched_place_id
        FROM actions
        ORDER BY source_row DESC
        LIMIT 6
      `).all().map((row) => ({
        id: row.id,
        store: row.store,
        action: row.action,
        district: row.district || null,
        sourceRow: row.source_row,
        matchedPlaceId: row.matched_place_id || null,
      })),
      quality,
      about: {
        summaryNote: meta.summary_note || '',
        qualityIssues: parseKind('quality_issue'),
        nextSteps: parseKind('next_step'),
        contentProfile: parseKind('content_profile'),
      },
    }
  }

  return {
    close: () => db.close(),
    listItems,
    getItem,
    listShopOptions,
    getMeta,
    getStats,
    suggest,
    listWarnings,
    listTips,
  }
}
