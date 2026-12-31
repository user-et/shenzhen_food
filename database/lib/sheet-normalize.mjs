/**
 * Pure Web Standard Tencent Docs snapshot normalizer & v2 projector.
 *
 * Zero `node:*` imports — single source of truth shared by Cloudflare Workers
 * (`sheet-sync.mjs`) and local Node scripts (`build-db.mjs`, `build-v2.mjs`,
 * `import-source.mjs`, `export-d1.mjs`). Produces byte-for-byte identical v2
 * rows, stable shop IDs, and locale-independent SHA-256 `contentHash`.
 */

export const DISTRICT_ORDER = Object.freeze([
  '福田区', '罗湖区', '南山区', '宝安区', '龙岗区', '龙华区',
  '盐田区', '坪山区', '光明区', '大鹏新区', '深汕合作区', '深圳市外',
])

export const CATEGORY_INFO = Object.freeze({
  food: Object.freeze({ label: '美食', description: '各区小店、自助、烧烤与市外延伸', sortOrder: 0 }),
  drink: Object.freeze({ label: '饮品 甜品', description: '按店名 + 品名记录，含价格与点单攻略', sortOrder: 1 }),
  snack: Object.freeze({ label: '零食饮料', description: '网购为主，带规格、价格和盒友认证', sortOrder: 2 }),
  entertainment: Object.freeze({ label: '休闲娱乐', description: '按摩、足疗等非吃饭去处', sortOrder: 3 }),
})

// Manual display-label corrections while keeping the raw sheet cell untouched.
export const TIP_NAME_CORRECTIONS = new Map([['x', '美团外卖宝藏券']])

// Confirmed brand aliases. Keys are v1 normalized_name values. The old alias
// shop is kept as a merged stub so existing links still resolve.
export const BRAND_ALIASES = new Map([
  ['1点点', { name: '一点点', normalized: '一点点' }],
  ['瑞星咖啡', { name: '瑞幸咖啡', normalized: '瑞幸咖啡' }],
])

export const PLACE_TABS = Object.freeze({
  福田区: Object.freeze({ category: 'food', district: '福田区', headerRow: 0 }),
  罗湖区: Object.freeze({ category: 'food', district: '罗湖区', headerRow: 0 }),
  南山区: Object.freeze({ category: 'food', district: '南山区', headerRow: 0 }),
  宝安区: Object.freeze({ category: 'food', district: '宝安区', headerRow: 0 }),
  龙岗区: Object.freeze({ category: 'food', district: '龙岗区', headerRow: 0 }),
  龙华区: Object.freeze({ category: 'food', district: '龙华区', headerRow: 0 }),
  盐田区: Object.freeze({ category: 'food', district: '盐田区', headerRow: 0 }),
  坪山区: Object.freeze({ category: 'food', district: '坪山区', headerRow: 0 }),
  光明区: Object.freeze({ category: 'food', district: '光明区', headerRow: 0 }),
  大鹏新区: Object.freeze({ category: 'food', district: '大鹏新区', headerRow: 0 }),
  深圳市外: Object.freeze({ category: 'food', district: '深圳市外', headerRow: 0 }),
  休闲娱乐: Object.freeze({ category: 'entertainment', district: null, headerRow: 0 }),
  '饮品 甜品': Object.freeze({ category: 'drink', district: null, headerRow: 1 }),
  零食饮料: Object.freeze({ category: 'snack', district: null, headerRow: 1 }),
})

export const PLACE_TAB_ORDER = Object.freeze([
  '福田区', '罗湖区', '南山区', '宝安区', '龙岗区', '龙华区',
  '盐田区', '坪山区', '光明区', '大鹏新区', '深圳市外',
  '饮品 甜品', '零食饮料', '休闲娱乐',
])

export const SOURCE_APP_META_KEYS = Object.freeze([
  'title', 'doc_id', 'doc_url', 'exported_at', 'imported_at',
  'source_file', 'schema_version', 'summary_note', 'quality_json', 'source_content_hash',
])

const TAB_KINDS = {
  总览: 'overview', 数据总结: 'insights', 便宜干饭焚诀: 'tips',
  打卡点赞: 'interactions', '黑榜避雷！！！': 'warnings',
  福田区: 'places-district', 罗湖区: 'places-district', 南山区: 'places-district',
  宝安区: 'places-district', 龙岗区: 'places-district', 龙华区: 'places-district',
  盐田区: 'places-district', 坪山区: 'places-district', 光明区: 'places-district',
  大鹏新区: 'places-district', 深圳市外: 'places-outside', 休闲娱乐: 'places-entertainment',
  '饮品 甜品': 'places-drink', 零食饮料: 'places-snack', 深汕合作区: 'places-empty',
}

const WARNING_SHEET = '黑榜避雷！！！'
const BROAD_REPORT_PREFIXES = [['深圳所有', 'brand'], ['地铁站所有', 'area']]
const SECTION_TITLE = /^[一二三四五六七八九十]+、/
const VOLATILE_META_KEYS = new Set([
  'exported_at', 'imported_at', 'source_content_hash', 'catalog_version',
  'last_sync_at', 'last_sync_checked_at', 'last_sync_status', 'last_sync_summary', 'last_sync_error',
])

const encoder = new TextEncoder()

/** Strict locale-independent Unicode code-point comparison. */
export function compareCodePoints(a, b) {
  const x = String(a ?? '')
  const y = String(b ?? '')
  return x < y ? -1 : x > y ? 1 : 0
}

const byCodePointKey = (key) => (a, b) => compareCodePoints(a?.[key], b?.[key])

async function sha256HexWeb(text) {
  const bytes = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', encoder.encode(String(text))))
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) out += bytes[i].toString(16).padStart(2, '0')
  return out
}

function cellText(cell) {
  const value = cell?.v
  return value === null || value === undefined ? '' : String(value).replace(/\u00a0/g, ' ').trim()
}

/** Case- and punctuation-insensitive key matching `build-db.mjs`. */
export function matchKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s·•.,，。;；:：'"“”‘’()（）[\]【】\-_—/\\]/g, '')
}

/** Lowercase/NFKC text stored for SQL LIKE searches. */
export function searchKey(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

function parseNotesList(value) {
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string' && entry.trim())
  if (typeof value !== 'string' || !value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((entry) => typeof entry === 'string' && entry.trim()) : []
  } catch {
    return []
  }
}

/** Single source of truth for building user-recommendation search_text terms. */
export function formatUserRecommendationSearchText(rec, category = null) {
  if (!rec || typeof rec !== 'object') return ''
  const dishTerms = []
  for (const term of [String(rec.extra ?? '').trim(), String(rec.item ?? '').trim(), String(rec.dishes ?? '').trim()]) {
    if (term && !dishTerms.includes(term)) dishTerms.push(term)
  }
  const recommender = String(rec.recommender_name ?? rec.recommenderName ?? rec.recommender ?? '').trim()
  const categoryLabel = category ? (CATEGORY_INFO[category]?.label ?? '') : ''
  return searchKey([
    ...dishTerms,
    String(rec.price ?? '').trim(),
    recommender,
    categoryLabel,
    ...parseNotesList(rec.notes),
    ...parseNotesList(rec.good_notes ?? rec.goodNotes),
    ...parseNotesList(rec.bad_notes ?? rec.badNotes),
    ...parseNotesList(rec.extra_notes ?? rec.extraNotes),
  ].filter(Boolean).join(' | '))
}

/** Single source of truth for a shop's base search_text without recommendation terms. */
export function formatShopBaseSearchText(shop) {
  if (!shop || typeof shop !== 'object') return ''
  const categoryLabel = shop.category ? (CATEGORY_INFO[shop.category]?.label ?? '') : ''
  return searchKey([shop.name, shop.district, shop.address, categoryLabel].filter(Boolean).join(' | '))
}

const nullableText = (value) => String(value ?? '').trim() || null
const valueAt = (sheet, row, col) => cellText(sheet?.rows?.[row]?.[col])
const rowIsMeaningful = (row) => (row ?? []).slice(1).some((cell) => cellText(cell) !== '')
const parseCount = (value) => {
  const text = cellText(value)
  return /^\d+$/.test(text) ? Number.parseInt(text, 10) : null
}
const rawRow = (row) => JSON.stringify((row ?? []).map((cell) => (cell ? (cell.l ? { v: cell.v, l: cell.l } : { v: cell.v }) : null)))
const findSectionIndex = (sheet, marker) => (sheet?.rows ?? []).findIndex((row) => cellText(row?.[0]).includes(marker))
const reportTargetKind = (warning) => BROAD_REPORT_PREFIXES.find(([prefix]) => warning.name.startsWith(prefix))?.[1] ?? 'shop'

function parseCuratorNotes(sheets) {
  const summary = sheets.find((sheet) => sheet?.name === '数据总结')
  if (!summary || !Array.isArray(summary.rows)) return []
  const notes = []
  let nextId = 1
  const readSection = (marker, kind, skipHeader, mapRow) => {
    const start = findSectionIndex(summary, marker)
    if (start < 0) return
    let pos = 1
    for (let r = start + 1; r < summary.rows.length; r += 1) {
      const first = valueAt(summary, r, 0)
      if (SECTION_TITLE.test(first)) break
      if (!first || (skipHeader && first === skipHeader)) continue
      notes.push({ id: nextId++, kind, position: pos++, payload: JSON.stringify(mapRow(first, r)) })
    }
  }
  readSection('数据质量问题', 'quality_issue', '问题', (issue, r) => ({
    issue, scope: valueAt(summary, r, 1), suggestion: valueAt(summary, r, 2),
  }))
  readSection('内容画像', 'content_profile', '品类', (category, r) => ({
    category, examples: valueAt(summary, r, 1),
  }))
  readSection('下一步建议', 'next_step', null, (text) => ({ text }))
  return notes
}

const pickCols = (row, cols, defaults = {}) => {
  const out = {}
  for (const col of cols) out[col] = row[col] ?? (col in defaults ? defaults[col] : null)
  return out
}

const SHOP_HASH_COLS = ['id', 'name', 'normalized_name', 'district', 'address', 'category', 'scope', 'brand', 'search_text', 'sort_order', 'status', 'merged_into', 'origin', 'created_by_user_id']
const REC_HASH_COLS = ['id', 'shop_id', 'origin', 'user_id', 'recommender_name', 'source_tab', 'source_row', 'item', 'address', 'dishes', 'price', 'notes', 'good_notes', 'bad_notes', 'extra_notes', 'source_feedback_count', 'source_praise', 'source_criticism', 'source_likes_sheet', 'source_likes_log', 'source_checkins', 'sort_order', 'raw', 'status']
const REPORT_HASH_COLS = ['id', 'origin', 'target_kind', 'shop_id', 'target_label', 'target_normalized', 'name', 'normalized_name', 'address', 'avoid_dishes', 'reporter_user_id', 'reporter_name', 'image', 'feedback', 'extra', 'source_tab', 'source_row', 'raw', 'status']

/** Produce deterministic locale-independent canonical JSON over normalized source content. */
export function canonicalSourceContentJson(normalized) {
  const pickSorted = (rows, cols, sortKey, defaults) => [...(rows ?? [])]
    .map((row) => pickCols(row, cols, defaults))
    .sort(sortKey === 'id_num' ? (a, b) => a.id - b.id : byCodePointKey(sortKey))

  return JSON.stringify({
    appMeta: [...(normalized.appMeta ?? [])]
      .filter((row) => !VOLATILE_META_KEYS.has(row.key))
      .map((row) => ({ key: row.key, value: String(row.value) }))
      .sort(byCodePointKey('key')),
    categories: pickSorted(normalized.categories, ['key', 'label', 'description', 'sort_order'], 'key'),
    districts: pickSorted(normalized.districts, ['name', 'sort_order', 'kind'], 'name'),
    sourceTabs: pickSorted(normalized.sourceTabs, ['id', 'name', 'kind', 'cells', 'rows'], 'id'),
    tips: pickSorted(normalized.tips, ['id', 'source_row', 'method', 'name', 'icon', 'example', 'description', 'raw'], 'id'),
    actions: pickSorted(normalized.actions, ['id', 'store', 'action', 'district', 'source_row', 'matched_place_id', 'raw'], 'id'),
    likesEntries: pickSorted(normalized.likesEntries, ['id', 'name', 'normalized_name', 'district', 'likes', 'source_row'], 'id'),
    aboutNotes: pickSorted(normalized.aboutNotes, ['id', 'kind', 'position', 'payload'], 'id_num'),
    shops: pickSorted(normalized.shops, SHOP_HASH_COLS, 'id', { search_text: '', sort_order: 0 }),
    recommendations: pickSorted(normalized.recommendations, REC_HASH_COLS, 'id', {
      notes: '[]', good_notes: '[]', bad_notes: '[]', extra_notes: '[]',
      source_feedback_count: 0, source_praise: 0, source_criticism: 0,
      source_likes_sheet: 0, source_likes_log: 0, source_checkins: 0, sort_order: 0, raw: 'null',
    }),
    reports: pickSorted(normalized.reports, REPORT_HASH_COLS, 'id', { target_normalized: '', normalized_name: '', raw: 'null' }),
  })
}

/** Compute deterministic Web Crypto SHA-256 hex digest of normalized source content. */
export async function computeSourceContentHash(normalized) {
  return sha256HexWeb(canonicalSourceContentJson(normalized))
}

/**
 * Pure synchronous step 1: validate and normalize a raw Tencent Docs snapshot
 * into v1 staging entities (`places`, `warnings`, `tips`, `actions`,
 * `likesEntries`, `aboutNotes`, `categories`, `districts`, `sourceTabs`,
 * `quality`, `summaryNote`) plus v2 shop/alias/warning groups ready for hashing.
 */
export function parseSourceSnapshot(source, options = {}) {
  if (!source || typeof source !== 'object') {
    throw new Error('source snapshot 必须是有效 JSON 对象')
  }
  const sheets = Array.isArray(source.sheets) ? source.sheets : []
  const byName = new Map(sheets.map((sheet) => [sheet?.name, sheet]))
  if (!byName.has('数据总结') || !byName.has('打卡点赞')) {
    throw new Error('source snapshot is missing expected tabs (数据总结 / 打卡点赞)')
  }
  if (!options.allowMissingTabs) {
    const missingPlaceTabs = PLACE_TAB_ORDER.filter((tabName) => !byName.has(tabName))
    if (missingPlaceTabs.length > 0) {
      throw new Error(`source snapshot 缺少必需的内容子表，已中止以防误隐藏：${missingPlaceTabs.join('、')}`)
    }
  }

  const districts = DISTRICT_ORDER.map((name, index) => ({
    name, sort_order: index, kind: name === '深圳市外' ? 'outside' : name === '深汕合作区' ? 'empty' : 'district',
  }))
  const categories = Object.entries(CATEGORY_INFO).map(([key, info]) => ({
    key, label: info.label, description: info.description, sort_order: info.sortOrder,
  }))
  const sourceTabs = (source.tabs ?? []).map((tab) => {
    const sheet = byName.get(tab.name)
    return { id: tab.id, name: tab.name, kind: TAB_KINDS[tab.name] ?? 'other', cells: sheet?.cells ?? 0, rows: sheet?.rows?.length ?? 0 }
  })

  const quality = { missingAddress: 0, missingDishOrItem: 0, missingRecommender: 0, unnamedPlaces: 0, duplicateWarningReports: 0 }

  const places = []
  let sortOrder = 0
  for (const tabName of PLACE_TAB_ORDER) {
    const cfg = PLACE_TABS[tabName]
    const sheet = byName.get(tabName)
    if (!cfg || !sheet) continue
    const isDrinkOrSnack = cfg.category === 'drink' || cfg.category === 'snack'
    const isFoodOrEnt = cfg.category === 'food' || cfg.category === 'entertainment'
    const header = sheet.rows?.[cfg.headerRow] ?? []

    for (let r = cfg.headerRow + 1; r < (sheet.rows?.length ?? 0); r += 1) {
      const row = sheet.rows[r]
      if (!row || !rowIsMeaningful(row)) continue
      const rawName = valueAt(sheet, r, 1)
      const rawItem = isDrinkOrSnack ? valueAt(sheet, r, 2) : ''
      const rawAddress = isFoodOrEnt ? valueAt(sheet, r, 2) : ''
      const rawThird = valueAt(sheet, r, 3)
      const recommender = valueAt(sheet, r, 4)

      if (isFoodOrEnt && !rawAddress) quality.missingAddress += 1
      if (!recommender) quality.missingRecommender += 1
      if (cfg.category === 'food' && !rawThird) quality.missingDishOrItem += 1
      if (isDrinkOrSnack && !rawItem) quality.missingDishOrItem += 1

      let name = rawName
      let item = rawItem
      if (!name) {
        if (item) { name = item; item = '' } else { name = '（未填店名）'; quality.unnamedPlaces += 1 }
      }

      const notes = [], goodNotes = [], badNotes = [], extraNotes = []
      let praise = 0, criticism = 0
      const columns = Math.max(header.length, row.length, 5)
      for (let c = 5; c < columns; c += 1) {
        const value = valueAt(sheet, r, c)
        if (!value) continue
        const head = cellText(header[c])
        if (head.includes('图片')) continue
        if (head.includes('备注')) {
          notes.push(value)
        } else if (head.includes('夯') || head.includes('好评') || head.includes('赞')) {
          const count = parseCount(row[c])
          if (count === null) goodNotes.push(value); else praise += count
        } else if (head.includes('拉') || head.includes('孬') || head.includes('踩') || head.includes('差')) {
          const count = parseCount(row[c])
          if (count === null) badNotes.push(value); else criticism += count
        } else {
          extraNotes.push(value)
        }
      }

      const dishes = isFoodOrEnt ? rawThird : ''
      const price = isDrinkOrSnack ? rawThird : ''
      const searchText = searchKey([
        name, item, rawAddress, dishes, price, recommender, cfg.district ?? '',
        CATEGORY_INFO[cfg.category].label, ...notes, ...goodNotes, ...badNotes, ...extraNotes,
      ].join(' | '))

      places.push({
        id: `${sheet.id}-${r + 1}`, source_tab: tabName, source_row: r + 1,
        category: cfg.category, district: cfg.district, name, normalized_name: matchKey(name),
        item, address: rawAddress, dishes, price, recommender,
        notes: JSON.stringify(notes), good_notes: JSON.stringify(goodNotes),
        bad_notes: JSON.stringify(badNotes), extra_notes: JSON.stringify(extraNotes),
        feedback_count: notes.length + goodNotes.length + badNotes.length + extraNotes.length,
        praise, criticism, likes_sheet: 0, likes_log: 0, likes: 0, checkins: 0,
        search_text: searchText, sort_order: sortOrder++, raw: rawRow(row),
      })
    }
  }

  const tipsSheet = byName.get('便宜干饭焚诀')
  const tips = []
  for (let r = 1; r < (tipsSheet?.rows?.length ?? 0); r += 1) {
    const rawName = valueAt(tipsSheet, r, 1)
    if (!rawName) continue
    tips.push({
      id: `tip-${r + 1}`, source_row: r + 1, method: valueAt(tipsSheet, r, 0),
      name: TIP_NAME_CORRECTIONS.get(rawName) ?? rawName, icon: valueAt(tipsSheet, r, 2),
      example: valueAt(tipsSheet, r, 3), description: valueAt(tipsSheet, r, 4), raw: rawRow(tipsSheet.rows[r]),
    })
  }

  const warningsSheet = byName.get(WARNING_SHEET)
  const warnings = []
  for (let r = 2; r < (warningsSheet?.rows?.length ?? 0); r += 1) {
    const name = valueAt(warningsSheet, r, 1)
    if (!name) continue
    const extraValues = []
    for (let c = 7; c < Math.max(warningsSheet.rows[r]?.length ?? 0, 7); c += 1) {
      const value = valueAt(warningsSheet, r, c)
      if (value) extraValues.push(value)
    }
    warnings.push({
      id: `warn-${r + 1}`, source_row: r + 1, name, normalized_name: matchKey(name),
      address: valueAt(warningsSheet, r, 2), avoid_dishes: valueAt(warningsSheet, r, 3),
      reporter: valueAt(warningsSheet, r, 4), image: valueAt(warningsSheet, r, 5),
      feedback: valueAt(warningsSheet, r, 6), extra: extraValues.join('\n'), raw: rawRow(warningsSheet.rows[r]),
    })
  }

  const interactionSheet = byName.get('打卡点赞')
  const likesEntries = []
  const actions = []
  for (let r = 1; r < (interactionSheet?.rows?.length ?? 0); r += 1) {
    const name = valueAt(interactionSheet, r, 7) || valueAt(interactionSheet, r, 4)
    const likes = parseCount(interactionSheet.rows[r]?.[9])
    if (name && likes !== null && likes > 0) {
      likesEntries.push({
        id: `like-${r + 1}`, name, normalized_name: matchKey(name),
        district: valueAt(interactionSheet, r, 8) || valueAt(interactionSheet, r, 5), likes, source_row: r + 1,
      })
    }
    const store = valueAt(interactionSheet, r, 0)
    const action = valueAt(interactionSheet, r, 1)
    if (store && action && action !== '动作') {
      actions.push({
        id: `action-${r + 1}`, store, action, district: valueAt(interactionSheet, r, 2),
        source_row: r + 1, matched_place_id: null, raw: rawRow(interactionSheet.rows[r]),
      })
    }
  }

  const byNameAndDistrict = new Map()
  const byNormalizedName = new Map()
  for (const place of places) {
    const key = place.normalized_name
    if (!key) continue
    ;(byNormalizedName.get(key) ?? (byNormalizedName.set(key, []), byNormalizedName.get(key))).push(place)
    const dk = `${key}|${place.district ?? ''}`
    ;(byNameAndDistrict.get(dk) ?? (byNameAndDistrict.set(dk, []), byNameAndDistrict.get(dk))).push(place)
  }

  const likesSheetByPlace = new Map()
  for (const entry of likesEntries) {
    if (!entry.normalized_name) continue
    const withDistrict = entry.district ? (byNameAndDistrict.get(`${entry.normalized_name}|${entry.district}`) ?? []) : []
    let matches
    if (withDistrict.length === 1) matches = withDistrict
    else if (withDistrict.length > 1) matches = []
    else if (!entry.district) matches = byNormalizedName.get(entry.normalized_name) ?? []
    else matches = (byNormalizedName.get(entry.normalized_name) ?? []).filter((place) => !place.district)
    if (matches.length === 1) likesSheetByPlace.set(matches[0].id, (likesSheetByPlace.get(matches[0].id) ?? 0) + entry.likes)
  }

  const actionCounts = new Map()
  for (const action of actions) {
    const key = matchKey(action.store)
    if (!key) continue
    let candidates = byNormalizedName.get(key) ?? []
    if (candidates.length === 0) {
      for (const [placeKey, list] of byNormalizedName) {
        if (placeKey && (placeKey.includes(key) || key.includes(placeKey))) candidates = candidates.concat(list)
      }
    }
    if (candidates.length > 1 && action.district) {
      const dm = candidates.filter((place) => place.district === action.district)
      if (dm.length > 0) candidates = dm
    }
    const matched = candidates.length === 1 ? candidates[0] : null
    if (matched) {
      const counts = actionCounts.get(matched.id) ?? { likes: 0, checkins: 0 }
      if (action.action.includes('点赞')) counts.likes += 1
      if (action.action.includes('打卡')) counts.checkins += 1
      actionCounts.set(matched.id, counts)
      action.matched_place_id = matched.id
    }
  }

  quality.duplicateWarningReports = warnings.length - new Set(warnings.map((w) => w.normalized_name)).size

  for (const place of places) {
    const likesSheet = likesSheetByPlace.get(place.id) ?? 0
    const counts = actionCounts.get(place.id) ?? { likes: 0, checkins: 0 }
    place.likes_sheet = likesSheet
    place.likes_log = counts.likes
    place.likes = likesSheet + counts.likes
    place.checkins = counts.checkins
  }

  const shopsByGroup = new Map()
  const aliasShops = new Map()
  for (const place of places) {
    const address = String(place.address ?? '').trim()
    const brandLevel = (place.category === 'drink' || place.category === 'snack') && !address
    const alias = brandLevel ? BRAND_ALIASES.get(place.normalized_name) : null
    const canonicalNormalized = alias?.normalized ?? place.normalized_name
    const groupKey = brandLevel
      ? `${place.category}|brand|${canonicalNormalized}`
      : `${place.category}|branch|${place.normalized_name}|${place.district ?? ''}|${address}`
    if (alias) {
      const aliasKey = `${place.category}|brand|${place.normalized_name}`
      let aliasShop = aliasShops.get(aliasKey)
      if (!aliasShop) {
        aliasShop = { aliasKey, canonicalGroupKey: groupKey, name: place.name, normalized_name: place.normalized_name, category: place.category, sort_order: place.sort_order, rows: [] }
        aliasShops.set(aliasKey, aliasShop)
      }
      aliasShop.sort_order = Math.min(aliasShop.sort_order, place.sort_order)
      aliasShop.rows.push(place)
    }
    let group = shopsByGroup.get(groupKey)
    if (!group) {
      group = { groupKey, brandLevel, rows: [], canonicalName: alias?.name ?? place.name, canonicalNormalized }
      shopsByGroup.set(groupKey, group)
    }
    group.rows.push(place)
  }
  for (const group of shopsByGroup.values()) {
    if (!group.brandLevel) continue
    const canonicalSource = group.rows.find((row) => row.normalized_name === group.canonicalNormalized)
    if (canonicalSource) group.canonicalName = canonicalSource.name
  }

  const specificWarningGroups = new Map()
  for (const warning of warnings) {
    if (reportTargetKind(warning) !== 'shop') continue
    const groupKey = `${warning.normalized_name}|${String(warning.address ?? '').trim()}`
    let group = specificWarningGroups.get(groupKey)
    if (!group) { group = { groupKey, rows: [] }; specificWarningGroups.set(groupKey, group) }
    group.rows.push(warning)
  }

  const aboutNotes = parseCuratorNotes(sheets)
  const summaryNote = valueAt(byName.get('数据总结'), 1, 0)

  return {
    source, districts, categories, sourceTabs, places, tips, warnings,
    likesEntries, actions, aboutNotes, quality, summaryNote,
    shopsByGroup, aliasShops, specificWarningGroups,
  }
}

function finalizeV2Projection(parsed, hashByKey, importedAt) {
  const {
    source, districts, categories, sourceTabs, tips, warnings,
    likesEntries, actions, aboutNotes, quality, summaryNote,
    shopsByGroup, aliasShops, specificWarningGroups,
  } = parsed
  const stableId = (prefix, key) => `${prefix}-${hashByKey.get(key).slice(0, 16)}`

  const shops = []
  const recommendations = []
  const shopByGroupKey = new Map()

  for (const group of [...shopsByGroup.values()].sort((a, b) => a.rows[0].sort_order - b.rows[0].sort_order)) {
    const first = group.rows[0]
    const name = group.brandLevel ? group.canonicalName : first.name
    const shop = {
      id: stableId('sheet-shop', group.groupKey),
      name,
      normalized_name: group.brandLevel ? group.canonicalNormalized : first.normalized_name,
      district: group.brandLevel ? null : (first.district || null),
      address: group.brandLevel ? null : nullableText(first.address),
      category: first.category,
      scope: group.brandLevel ? 'brand' : 'branch',
      brand: group.brandLevel ? name : null,
      search_text: searchKey([name, ...group.rows.map((row) => row.search_text ?? '')].join(' | ')),
      sort_order: Math.min(...group.rows.map((row) => row.sort_order)),
      status: 'active',
      merged_into: null,
      origin: 'sheet',
      created_by_user_id: null,
      created_at: importedAt,
      updated_at: importedAt,
    }
    shops.push(shop)
    shopByGroupKey.set(group.groupKey, shop)
  }

  for (const alias of [...aliasShops.values()].sort((a, b) => a.sort_order - b.sort_order)) {
    shops.push({
      id: stableId('sheet-shop', alias.aliasKey),
      name: alias.name,
      normalized_name: alias.normalized_name,
      district: null,
      address: null,
      category: alias.category,
      scope: 'brand',
      brand: alias.name,
      search_text: searchKey([alias.name, ...alias.rows.map((row) => row.search_text ?? '')].join(' | ')),
      sort_order: alias.sort_order,
      status: 'merged',
      merged_into: shopByGroupKey.get(alias.canonicalGroupKey)?.id ?? stableId('sheet-shop', alias.canonicalGroupKey),
      origin: 'sheet',
      created_by_user_id: null,
      created_at: importedAt,
      updated_at: importedAt,
    })
  }

  for (const group of shopsByGroup.values()) {
    const shop = shopByGroupKey.get(group.groupKey)
    for (const place of group.rows) {
      recommendations.push({
        id: place.id, shop_id: shop.id, origin: 'sheet', user_id: null,
        recommender_name: nullableText(place.recommender), source_tab: place.source_tab, source_row: place.source_row,
        item: place.item ?? null, address: nullableText(place.address), dishes: place.dishes ?? null, price: place.price ?? null,
        notes: place.notes ?? '[]', good_notes: place.good_notes ?? '[]',
        bad_notes: place.bad_notes ?? '[]', extra_notes: place.extra_notes ?? '[]',
        source_feedback_count: place.feedback_count ?? 0, source_praise: place.praise ?? 0,
        source_criticism: place.criticism ?? 0, source_likes_sheet: place.likes_sheet ?? 0,
        source_likes_log: place.likes_log ?? 0, source_checkins: place.checkins ?? 0,
        sort_order: place.sort_order ?? 0, raw: place.raw ?? 'null', status: 'published',
        created_at: importedAt, updated_at: importedAt, published_at: importedAt,
      })
    }
  }

  const warningShopByGroup = new Map()
  for (const group of [...specificWarningGroups.values()].sort((a, b) => a.rows[0].source_row - b.rows[0].source_row)) {
    const first = group.rows[0]
    const shop = {
      id: stableId('sheet-warning-shop', group.groupKey),
      name: first.name,
      normalized_name: first.normalized_name,
      district: null,
      address: nullableText(first.address),
      category: null,
      scope: 'branch',
      brand: null,
      search_text: searchKey([
        first.name,
        ...group.rows.flatMap((w) => [w.address, w.avoid_dishes, w.feedback, w.reporter, w.extra]),
      ].filter(Boolean).join(' | ')),
      sort_order: 100000 + first.source_row,
      status: 'active',
      merged_into: null,
      origin: 'sheet',
      created_by_user_id: null,
      created_at: importedAt,
      updated_at: importedAt,
    }
    shops.push(shop)
    warningShopByGroup.set(group.groupKey, shop)
  }

  const reports = warnings.map((warning) => {
    const kind = reportTargetKind(warning)
    const shop = kind === 'shop' ? warningShopByGroup.get(`${warning.normalized_name}|${String(warning.address ?? '').trim()}`) : null
    return {
      id: warning.id, origin: 'sheet', target_kind: kind, shop_id: shop?.id ?? null,
      target_label: shop?.name ?? warning.name, target_normalized: warning.normalized_name,
      name: warning.name, normalized_name: warning.normalized_name,
      address: nullableText(warning.address), avoid_dishes: nullableText(warning.avoid_dishes),
      reporter_user_id: null, reporter_name: nullableText(warning.reporter),
      image: nullableText(warning.image), feedback: nullableText(warning.feedback),
      extra: nullableText(warning.extra), source_tab: WARNING_SHEET, source_row: warning.source_row,
      raw: warning.raw ?? 'null', status: 'published',
      created_at: importedAt, updated_at: importedAt, published_at: importedAt,
    }
  })

  const appMeta = [
    { key: 'title', value: source.title ?? '深圳焚诀' },
    { key: 'doc_id', value: source.docId ?? '' },
    { key: 'doc_url', value: `https://docs.qq.com/sheet/${source.docId ?? ''}` },
    { key: 'exported_at', value: source.exportedAt ?? '' },
    { key: 'imported_at', value: importedAt },
    { key: 'source_file', value: 'database/source/sheet-data.json' },
    { key: 'schema_version', value: '2' },
    ...(summaryNote ? [{ key: 'summary_note', value: summaryNote }] : []),
    { key: 'quality_json', value: JSON.stringify(quality) },
  ]

  return {
    baseNormalized: { appMeta, categories, districts, sourceTabs, tips, actions, likesEntries, aboutNotes, shops, recommendations, reports },
    counts: {
      shops: shopsByGroup.size + specificWarningGroups.size,
      totalShops: shops.length,
      aliasStubShops: aliasShops.size,
      recommendations: recommendations.length,
      reports: reports.length,
      blackOnlyShops: specificWarningGroups.size,
      brandShops: [...shopsByGroup.values()].filter((g) => g.brandLevel).length,
      tips: tips.length,
      actions: actions.length,
      likesEntries: likesEntries.length,
      notes: aboutNotes.length,
    },
  }
}

function collectHashKeys(parsed) {
  const keys = new Set()
  for (const key of parsed.shopsByGroup.keys()) keys.add(key)
  for (const alias of parsed.aliasShops.values()) {
    keys.add(alias.aliasKey)
    keys.add(alias.canonicalGroupKey)
  }
  for (const key of parsed.specificWarningGroups.keys()) keys.add(key)
  return [...keys]
}

/**
 * Synchronous v2 projection for Node scripts (`build-v2`, `import-source`, `export-d1`),
 * injecting a sync SHA-256 hex function so `database/lib/` stays 100% zero `node:*`.
 */
export function normalizeSheetSnapshotSync(source, { importedAt = new Date().toISOString(), allowMissingTabs = false, sha256Hex } = {}) {
  if (typeof sha256Hex !== 'function') throw new Error('normalizeSheetSnapshotSync requires a synchronous sha256Hex function')
  const parsed = parseSourceSnapshot(source, { allowMissingTabs })
  const hashByKey = new Map(collectHashKeys(parsed).map((key) => [key, sha256Hex(key)]))
  const { baseNormalized, counts } = finalizeV2Projection(parsed, hashByKey, importedAt)
  const contentHash = sha256Hex(canonicalSourceContentJson(baseNormalized))
  baseNormalized.appMeta.push({ key: 'source_content_hash', value: contentHash })
  return { ...baseNormalized, contentHash, quality: parsed.quality, counts }
}

/** Pure Web Standard async v2 projection (uses Web Crypto SHA-256). */
export async function normalizeSheetSnapshot(source, { importedAt = new Date().toISOString(), allowMissingTabs = false } = {}) {
  const parsed = parseSourceSnapshot(source, { allowMissingTabs })
  const keys = collectHashKeys(parsed)
  const hashes = await Promise.all(keys.map((key) => sha256HexWeb(key)))
  const hashByKey = new Map(keys.map((key, idx) => [key, hashes[idx]]))
  const { baseNormalized, counts } = finalizeV2Projection(parsed, hashByKey, importedAt)
  const contentHash = await computeSourceContentHash(baseNormalized)
  baseNormalized.appMeta.push({ key: 'source_content_hash', value: contentHash })
  return { ...baseNormalized, contentHash, quality: parsed.quality, counts }
}

export const normalizeSheetToV2 = normalizeSheetSnapshot
export const normalizeSheetPayload = normalizeSheetSnapshot
