import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import http from 'node:http'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { createServer } from '../src/server.mjs'

const liveSourcePath = fileURLToPath(new URL('../../database/source/sheet-data.json', import.meta.url))
const fixtureSourcePath = fileURLToPath(new URL('../../database/test/fixtures/minimal-sheet.json', import.meta.url))
const hasLiveSnapshot = process.env.SZMS_TEST_FIXTURE !== '1' && existsSync(liveSourcePath)
const sourcePath = hasLiveSnapshot ? liveSourcePath : fixtureSourcePath
const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))

const ANCHOR = hasLiveSnapshot
  ? {
      shopQuery: '潮汕',
      shopName: '潮汕食代168',
      dishQuery: '牛腩饭',
      oldRecId: 'xucXdV-2',
      oldRecAddress: '福保地铁站附近',
      oldRecRecommender: 'E',
      brandName: '一点点',
      brandAlias: '1点点',
      brandMergedId: 'sheet-shop-a70a4ec6de5f253d',
      minBrandRecs: 6,
      multiShopName: '瑞幸咖啡',
      multiDishOne: '葡萄冰萃美式',
      multiDishTwo: '小黄油美式',
      multiSharedTerm: '美式',
      fallbackShopName: '麓叔三不炒',
      explicitMapShop: '梦见烧烤',
      explicitMapUrl: 'https://j.map.baidu.com/1e/up0M',
      warnedQuery: '阿文',
      blackOnlyShop: '舟市海鲜自助',
      broadWarnings: ['深圳所有歌志轩拉面', '地铁站所有的新疆烧烤'],
      tipName: '闲鱼',
      singleDistrict: '盐田区',
    }
  : {
      shopQuery: '测试牛腩饭店',
      shopName: '测试牛腩饭店',
      dishQuery: '牛腩饭',
      oldRecId: 'tFutian-2',
      oldRecAddress: '福保测试路1号',
      oldRecRecommender: '推荐人甲',
      brandName: '一点点',
      brandAlias: '1点点',
      brandMergedId: 'sheet-shop-a70a4ec6de5f253d',
      minBrandRecs: 2,
      multiShopName: '一点点',
      multiDishOne: '招牌四季春',
      multiDishTwo: '波霸奶茶',
      multiSharedTerm: '推荐人',
      fallbackShopName: '测试老牌炒菜馆',
      explicitMapShop: '测试带地图链接小馆',
      explicitMapUrl: 'https://j.map.baidu.com/1e/testMap',
      warnedQuery: '测试踩雷螺蛳粉',
      blackOnlyShop: '测试踩雷海鲜自助',
      broadWarnings: ['深圳所有测试连锁拉面', '地铁站所有测试烤串'],
      tipName: '测试二手券平台',
      singleDistrict: '南山区',
    }

let server
let baseUrl
let port
let tmpDir
const mapResolverCalls = []

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'szms-api-'))
  const dbPath = join(tmpDir, 'test.sqlite')
  buildV2Database({ sourcePath, dbPath })
  server = createServer({
    dbPath,
    frontendDir,
    mapResolver: async (item) => {
      mapResolverCalls.push(item.id)
      if (item.name.includes(ANCHOR.fallbackShopName)) return null
      return { uid: 'test-ui', x: 12667405.14, y: 2577986.15 }
    },
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  port = server.address().port
  baseUrl = `http://127.0.0.1:${port}`
})

after(async () => {
  if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

async function get(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, options)
  const contentType = response.headers.get('content-type') ?? ''
  const body = options.method === 'HEAD'
    ? ''
    : (contentType.includes('application/json') ? await response.json() : await response.text())
  return { response, body, contentType }
}

test('health and meta describe the v2 content snapshot with consistent totals', async () => {
  const health = await get('/api/health')
  assert.equal(health.response.status, 200)
  assert.equal(health.body.ok, true)

  const headHealth = await get('/api/health', { method: 'HEAD' })
  assert.equal(headHealth.response.status, 200)
  assert.equal(await headHealth.response.text(), '')

  const { response, body } = await get('/api/meta')
  assert.equal(response.status, 200)
  assert.equal(body.totals.shops, body.totals.items + body.totals.blackOnlyShops)
  assert.ok(body.totals.recommendations >= body.totals.items)
  assert.equal(body.source.tabs.length, 20)
  assert.equal(body.districts.length, 12)
  assert.equal(typeof body.summaryNote, 'string')
  assert.ok(body.summaryNote.length > 0)
  assert.equal(typeof body.source.lastSyncedAt, 'string')

  const categorySum = body.categories.reduce((sum, row) => sum + row.count, 0)
  assert.equal(categorySum, body.totals.items)
  const districts = Object.fromEntries(body.districts.map((row) => [row.name, row.count]))
  assert.equal(districts['深汕合作区'], 0)

  if (hasLiveSnapshot) {
    assert.ok(body.totals.items >= 262)
    assert.ok(body.totals.recommendations >= 276)
    assert.ok(body.totals.shops >= 286)
    assert.ok(body.totals.blackOnlyShops >= 24)
    assert.ok(body.totals.warnings >= 27)
    assert.ok(body.totals.warningGroups >= 26)
    assert.equal(body.totals.tips, 7)
    assert.equal(body.site.title, '深圳焚诀')
    assert.equal(body.source.title, '深圳焚诀')
  } else {
    assert.equal(body.totals.items, 10)
    assert.equal(body.totals.recommendations, 11)
    assert.equal(body.totals.blackOnlyShops, 2)
    assert.equal(body.totals.warnings, 5)
    assert.equal(body.totals.warningGroups, 4)
    assert.equal(body.totals.tips, 3)
  }
})

test('items are canonical shops, brand aliases merge and redirect via merged_into', async () => {
  const meta = (await get('/api/meta')).body
  const all = await get('/api/items')
  assert.equal(all.response.status, 200)
  assert.equal(all.body.total, meta.totals.items)
  assert.equal(all.body.page, 1)
  assert.equal(all.body.items.every((item) => item.checkedIn === false), true)

  const byName = await get('/api/items?q=' + encodeURIComponent(ANCHOR.shopQuery))
  assert.ok(byName.body.items.some((item) => item.name === ANCHOR.shopName))

  const byDish = await get('/api/items?q=' + encodeURIComponent(ANCHOR.dishQuery))
  assert.ok(byDish.body.items.some((item) => item.name === ANCHOR.shopName))

  const futianMeta = meta.districts.find((d) => d.name === '福田区')
  const futian = await get('/api/items?district=' + encodeURIComponent('福田区') + '&category=food')
  assert.equal(futian.body.total, futianMeta.count)
  assert.ok(futian.body.items.every((item) => item.district === '福田区'))

  const drinkMeta = meta.categories.find((c) => c.key === 'drink')
  const drinks = await get('/api/items?category=drink')
  assert.equal(drinks.body.total, drinkMeta.count)
  assert.ok(drinks.body.items.every((item) => item.category === 'drink'))

  const snackAndDistrict = await get('/api/items?category=snack&district=' + encodeURIComponent('福田区'))
  assert.equal(snackAndDistrict.body.total, 0)

  // Brand alias merge (1点点 -> 一点点) and old merged_into shop link redirect.
  const oneDot = await get('/api/items?q=' + encodeURIComponent(ANCHOR.brandName))
  const oneDotShop = oneDot.body.items.find((item) => item.name === ANCHOR.brandName)
  assert.ok(oneDotShop)
  assert.equal(oneDotShop.id, 'sheet-shop-3588463639c71d02')
  assert.ok(oneDotShop.recommendationCount >= ANCHOR.minBrandRecs)
  assert.equal(oneDotShop.scope, 'brand')

  const aliasSearch = await get('/api/items?q=' + encodeURIComponent(ANCHOR.brandAlias))
  assert.ok(aliasSearch.body.items.some((item) => item.name === ANCHOR.brandName))

  const mergedLink = await get(`/api/items/${ANCHOR.brandMergedId}`)
  assert.equal(mergedLink.response.status, 200)
  assert.equal(mergedLink.body.item.name, ANCHOR.brandName)
  assert.ok(mergedLink.body.recommendations.length >= ANCHOR.minBrandRecs)

  if (hasLiveSnapshot) {
    const lucky = await get('/api/items?q=' + encodeURIComponent('瑞幸咖啡'))
    const luckyShop = lucky.body.items.find((item) => item.name === '瑞幸咖啡')
    assert.ok(luckyShop)
    assert.equal(luckyShop.id, 'sheet-shop-9af942885200498d')
    assert.ok(luckyShop.recommendationCount >= 5)
    const luckyAlias = await get('/api/items?q=' + encodeURIComponent('瑞星咖啡'))
    assert.ok(luckyAlias.body.items.some((item) => item.name === '瑞幸咖啡'))
    const luckyOldLink = await get('/api/items/sheet-shop-08b924a32b153610')
    assert.equal(luckyOldLink.response.status, 200)
    assert.equal(luckyOldLink.body.item.name, '瑞幸咖啡')
  }
})

test('random pick respects filters, excludes previous shop, and handles single/empty candidates', async () => {
  const any = await get('/api/random')
  assert.equal(any.response.status, 200)
  assert.ok(any.body.item?.id)
  assert.ok(any.body.item.recommendationCount > 0)
  assert.ok(any.body.item.primaryRecommendationId)

  const food = await get('/api/random?category=food')
  assert.equal(food.response.status, 200)
  assert.equal(food.body.item.category, 'food')

  const anotherFood = await get('/api/random?category=food&exclude=' + encodeURIComponent(food.body.item.id))
  assert.ok(anotherFood.body.item)
  assert.notEqual(anotherFood.body.item.id, food.body.item.id)

  const drink = await get('/api/random?category=drink')
  assert.equal(drink.response.status, 200)
  assert.equal(drink.body.item.category, 'drink')
  assert.equal(drink.body.item.district, null)

  const empty = await get('/api/random?category=drink&district=' + encodeURIComponent('南山区'))
  assert.equal(empty.response.status, 200)
  assert.equal(empty.body.item, null)

  // Only one shop in singleDistrict; excluding it falls back cleanly instead of returning null.
  const only = await get('/api/random?category=food&district=' + encodeURIComponent(ANCHOR.singleDistrict))
  assert.ok(only.body.item)
  const fallback = await get('/api/random?category=food&district=' + encodeURIComponent(ANCHOR.singleDistrict) + '&exclude=' + encodeURIComponent(only.body.item.id))
  assert.equal(fallback.body.item.id, only.body.item.id)
})

test('items sort safely (including prototype keys) and paginate without repeating rows', async () => {
  const liked = await get('/api/items?sort=likes&pageSize=5')
  assert.equal(liked.response.status, 200)
  assert.equal(liked.body.items[0].name, ANCHOR.fallbackShopName)
  assert.ok(liked.body.items[0].likes >= 3)

  const praised = await get('/api/items?sort=praise&pageSize=5')
  assert.equal(praised.response.status, 200)
  assert.ok(praised.body.items.length > 0)

  for (const evilSort of ['toString', 'constructor', 'valueOf', '__proto__']) {
    const res = await get(`/api/items?sort=${encodeURIComponent(evilSort)}&pageSize=3`)
    assert.equal(res.response.status, 200)
    assert.ok(Array.isArray(res.body.items))
  }

  const page1 = await get('/api/items?pageSize=3&page=1')
  const page2 = await get('/api/items?pageSize=3&page=2')
  assert.equal(page2.body.page, 2)
  assert.equal(page2.body.items.length, 3)
  assert.notDeepEqual(page1.body.items.map((item) => item.id), page2.body.items.map((item) => item.id))
})

test('map redirect resolves the first Baidu result and falls back to the city center', async () => {
  const { parseBaiduMobileSearch } = await import('../src/baidu-map.mjs')
  const parsed = parseBaiduMobileSearch('<a data-uid="abc123" data-poiname="测试店"></a><script>{"uid":"abc123","x":1266740514,"y":257798615}</script>')
  assert.deepEqual(parsed, { uid: 'abc123', name: '测试店', x: 12667405.14, y: 2577986.15 })

  const parsedBefore = parseBaiduMobileSearch(
    '<a data-uid="poi1" data-poiname="前坐标店"></a><script>[{"x": 12667405.14, "y": 2577986.15, "uid":"poi1"},{"uid":"poi2","x":1299999900,"y":299999900}]</script>',
  )
  assert.deepEqual(parsedBefore, { uid: 'poi1', name: '前坐标店', x: 12667405.14, y: 2577986.15 })

  const shop = (await get('/api/items?q=' + encodeURIComponent(ANCHOR.shopName))).body.items[0]
  const response = await fetch(`${baseUrl}/go/map/${encodeURIComponent(shop.id)}`, { redirect: 'manual' })
  assert.equal(response.status, 302)
  const target = new URL(response.headers.get('location'))
  assert.equal(target.origin, 'https://map.baidu.com')
  assert.equal(target.searchParams.get('l'), '17')
  assert.equal(target.searchParams.get('c'), '12667405.14,2577986.15')
  assert.ok(target.searchParams.get('s').includes(ANCHOR.shopName))
  assert.equal(mapResolverCalls.at(-1), shop.id)

  const fallbackShop = (await get('/api/items?q=' + encodeURIComponent(ANCHOR.fallbackShopName))).body.items[0]
  const fallback = await fetch(`${baseUrl}/go/map/${encodeURIComponent(fallbackShop.id)}`, { redirect: 'manual' })
  const fallbackTarget = new URL(fallback.headers.get('location'))
  assert.equal(fallbackTarget.searchParams.get('l'), '15')
  assert.equal(fallbackTarget.searchParams.get('c'), '12697005.691847,2560328.6694923')

  const explicit = (await get('/api/items?q=' + encodeURIComponent(ANCHOR.explicitMapShop))).body.items[0]
  const explicitResponse = await fetch(`${baseUrl}/go/map/${encodeURIComponent(explicit.id)}`, { redirect: 'manual' })
  assert.equal(explicitResponse.headers.get('location'), ANCHOR.explicitMapUrl)
})

test('item detail carries the shop, recommendations, reports, sourceReviews and clean related state', async () => {
  const detail = await get(`/api/items/${encodeURIComponent(ANCHOR.oldRecId)}`)
  assert.equal(detail.response.status, 200)
  assert.equal(detail.body.item.name, ANCHOR.shopName)
  assert.equal(detail.body.item.address, ANCHOR.oldRecAddress)
  assert.deepEqual(detail.body.warnings, [])
  assert.deepEqual(detail.body.sourceReviews, [])
  assert.equal(detail.body.recommendations.length, 1)
  assert.equal(detail.body.recommendations[0].recommender, ANCHOR.oldRecRecommender)
  assert.equal(detail.body.recommendations[0].myVote, 0)
  assert.equal(detail.body.item.checkedIn, false)
  assert.equal(detail.body.item.siteCheckins, 0)

  for (const rel of detail.body.related) {
    assert.equal(rel.checkedIn, false)
  }

  const byShopId = await get('/api/items/' + encodeURIComponent(detail.body.item.id))
  assert.equal(byShopId.response.status, 200)
  assert.equal(byShopId.body.item.name, ANCHOR.shopName)

  const warned = await get('/api/items?q=' + encodeURIComponent(ANCHOR.blackOnlyShop))
  assert.equal(warned.body.total, 0)

  const missing = await get('/api/items/does-not-exist')
  assert.equal(missing.response.status, 404)
  assert.equal(typeof missing.body.error.message, 'string')
})

test('warnings keep all reports, isolate blacklist-only shops, and tips fix placeholder name x', async () => {
  const meta = (await get('/api/meta')).body
  const warnings = await get('/api/warnings')
  assert.equal(warnings.response.status, 200)
  assert.equal(warnings.body.totalReports, meta.totals.warnings)
  assert.equal(warnings.body.totalGroups, meta.totals.warningGroups)

  const matched = await get('/api/warnings?q=' + encodeURIComponent(ANCHOR.warnedQuery))
  assert.equal(matched.body.totalGroups, 1)
  assert.equal(matched.body.groups[0].reportCount, 2)

  const multiWord = await get('/api/warnings?q=' + encodeURIComponent(`${ANCHOR.warnedQuery} 坪洲`))
  assert.equal(multiWord.body.totalGroups, 1)

  const broad = warnings.body.groups.filter((group) => group.targetKind === 'brand' || group.targetKind === 'area')
  assert.equal(broad.length, ANCHOR.broadWarnings.length)
  assert.deepEqual(new Set(broad.map((group) => group.name)), new Set(ANCHOR.broadWarnings))

  const normalShopSearch = await get('/api/items?q=' + encodeURIComponent(ANCHOR.warnedQuery))
  assert.equal(normalShopSearch.body.total, 0)
  const normalSuggest = await get('/api/suggest?q=' + encodeURIComponent(ANCHOR.warnedQuery))
  assert.deepEqual(normalSuggest.body.suggestions, [])

  const tips = await get('/api/tips')
  assert.equal(tips.response.status, 200)
  assert.equal(tips.body.total, meta.totals.tips)
  assert.ok(tips.body.tips.some((tip) => tip.name === ANCHOR.tipName))
  assert.ok(tips.body.tips.some((tip) => tip.name === '美团外卖宝藏券'))
  assert.ok(!tips.body.tips.some((tip) => tip.name === 'x'))
})

test('multi-recommendation shops expose every recommendation and search/suggest match the right one', async () => {
  const byDish = await get('/api/items?q=' + encodeURIComponent(ANCHOR.multiDishOne))
  const shop = byDish.body.items.find((item) => item.name === ANCHOR.multiShopName)
  assert.ok(shop)
  assert.ok(shop.recommendations.length >= 2)
  const hitRec = shop.recommendations.find((row) => row.item === ANCHOR.multiDishOne)
  assert.ok(hitRec)
  assert.deepEqual(shop.matchedRecommendationIds, [hitRec.id])

  const byShop = await get('/api/suggest?q=' + encodeURIComponent(ANCHOR.multiShopName) + '&limit=6')
  assert.equal(byShop.body.suggestions.filter((row) => row.name === ANCHOR.multiShopName).length, 1)

  const byRec = await get('/api/suggest?q=' + encodeURIComponent(ANCHOR.multiDishOne) + '&limit=6')
  const hit = byRec.body.suggestions.find((row) => row.name === ANCHOR.multiShopName)
  assert.ok(hit)
  assert.equal(hit.item, ANCHOR.multiDishOne)
  assert.equal(hit.recommendationId, hitRec.id)

  const byTerms = await get('/api/suggest?q=' + encodeURIComponent(`${ANCHOR.multiShopName} ${ANCHOR.multiDishOne}`) + '&limit=6')
  assert.ok(byTerms.body.suggestions.some((row) => row.name === ANCHOR.multiShopName && row.recommendationId === hitRec.id))

  if (hasLiveSnapshot) {
    const americano = await get('/api/items?q=' + encodeURIComponent('美式'))
    const coffee = americano.body.items.find((item) => item.name === '瑞幸咖啡')
    assert.ok(coffee)
    assert.deepEqual(
      coffee.recommendations.filter((row) => coffee.matchedRecommendationIds.includes(row.id)).map((row) => row.item).sort(),
      ['小黄油美式', '葡萄冰萃美式'],
    )
  }
})

test('suggestions and stats are built from the same normalized shop data', async () => {
  const meta = (await get('/api/meta')).body
  const suggestions = await get('/api/suggest?q=' + encodeURIComponent(ANCHOR.shopQuery) + '&limit=6')
  assert.equal(suggestions.response.status, 200)
  assert.ok(suggestions.body.suggestions.length <= 6)
  assert.ok(suggestions.body.suggestions.some((row) => row.name === ANCHOR.shopName))

  const empty = await get('/api/suggest?q=')
  assert.deepEqual(empty.body.suggestions, [])

  const stats = await get('/api/stats')
  assert.equal(stats.response.status, 200)
  assert.equal(stats.body.totals.places, meta.totals.items)
  assert.equal(stats.body.totals.shops, meta.totals.shops)
  assert.equal(stats.body.totals.blackOnlyShops, meta.totals.blackOnlyShops)
  assert.equal(stats.body.totals.recommendations, meta.totals.recommendations)
  assert.equal(stats.body.totals.contributors, meta.totals.contributors)
  assert.equal(stats.body.totals.warnings, meta.totals.warnings)
  assert.equal(stats.body.totals.warningGroups, meta.totals.warningGroups)
  assert.equal(stats.body.totals.siteLikes, 0)
  assert.equal(stats.body.totals.siteDislikes, 0)
  assert.equal(stats.body.totals.siteCheckins, 0)
  assert.ok(stats.body.topLiked.length > 0)
  for (const item of stats.body.topLiked) {
    assert.equal(item.checkedIn, false)
  }
})

test('serves SPA shell, ETag/304 static caching, blocks Cloudflare control files, rejects bad URLs and handles HEAD/405 cleanly', async () => {
  const home = await get('/')
  assert.equal(home.response.status, 200)
  assert.match(home.contentType, /text\/html/)
  assert.match(home.body, /深圳焚诀/)
  assert.ok(home.response.headers.get('content-security-policy'))

  const route = await get('/explore?q=' + encodeURIComponent(ANCHOR.shopQuery))
  assert.equal(route.response.status, 200)
  assert.match(route.contentType, /text\/html/)

  const districtsRoute = await get('/districts')
  assert.equal(districtsRoute.response.status, 200)
  assert.match(districtsRoute.contentType, /text\/html/)

  const detailRoute = await get(`/place/${encodeURIComponent(ANCHOR.oldRecId)}`)
  assert.equal(detailRoute.response.status, 200)
  assert.match(detailRoute.contentType, /text\/html/)

  const missingApi = await get('/api/not-a-route')
  assert.equal(missingApi.response.status, 404)
  assert.equal(missingApi.contentType.includes('application/json'), true)

  const missingAsset = await get('/src/does-not-exist.js')
  assert.equal(missingAsset.response.status, 404)

  const headMissing = await get('/src/does-not-exist.js', { method: 'HEAD' })
  assert.equal(headMissing.response.status, 404)
  assert.equal(await headMissing.response.text(), '')

  for (const blocked of ['/_headers', '/_redirects', '/_routes.json', '/.assetsignore', '/src/404.html', '/assets/404.html']) {
    const res = await get(blocked)
    assert.equal(res.response.status, 404, `${blocked} must return 404`)
  }

  // Upstream ETag / Last-Modified -> 304 without body.
  const asset = await fetch(`${baseUrl}/src/main.js`)
  const etag = asset.headers.get('etag')
  assert.ok(etag, 'static assets must have an ETag')
  const revalidated = await fetch(`${baseUrl}/src/main.js`, { headers: { 'If-None-Match': etag } })
  assert.equal(revalidated.status, 304)
  assert.equal((await revalidated.arrayBuffer()).byteLength, 0)

  const staticPost = await fetch(`${baseUrl}/explore`, { method: 'POST' })
  assert.equal(staticPost.status, 405)
  assert.equal(staticPost.headers.get('allow'), 'GET, HEAD')

  const protoRelStatus = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '//evil.com/api/health', method: 'GET' }, (res) => {
      res.resume()
      resolve(res.statusCode)
    })
    req.on('error', reject)
    req.end()
  })
  assert.equal(protoRelStatus, 400)
})

test('bootstrap matches 4 endpoints verbatim, public APIs emit ETag/304 + br/gzip, and catalog-cache equals SQL repository across all queries', async () => {
  const { brotliDecompressSync, gunzipSync } = await import('node:zlib')
  const { createRepository } = await import('../src/repository.mjs')
  const { createNodeSqliteAdapter } = await import('../src/node-sqlite-adapter.mjs')
  const { createAsyncRepository } = await import('../src/repository-core.mjs')

  // 1) /api/bootstrap matches /api/meta + /api/stats + /api/tips + /api/warnings verbatim.
  const [boot, meta, stats, tips, warnings] = await Promise.all([
    get('/api/bootstrap'),
    get('/api/meta'),
    get('/api/stats'),
    get('/api/tips'),
    get('/api/warnings'),
  ])
  assert.equal(boot.response.status, 200)
  assert.deepEqual(boot.body, {
    meta: meta.body,
    stats: stats.body,
    tips: tips.body,
    warnings: warnings.body,
  })

  // 2) Anonymous public APIs emit ETag, Vary, Cache-Control and support 304 Not Modified.
  for (const path of ['/api/bootstrap', '/api/meta', '/api/stats', '/api/items', `/api/items/${encodeURIComponent(ANCHOR.oldRecId)}`, `/api/suggest?q=${encodeURIComponent(ANCHOR.shopQuery)}`, '/api/warnings', '/api/tips', '/api/shop-options']) {
    const first = await fetch(`${baseUrl}${path}`)
    assert.equal(first.status, 200, `${path} status`)
    const etag = first.headers.get('etag')
    assert.ok(etag, `${path} must return ETag`)
    assert.match(first.headers.get('cache-control') ?? '', /public/i)
    assert.match(first.headers.get('vary') ?? '', /Cookie/i)
    const reval = await fetch(`${baseUrl}${path}`, { headers: { 'If-None-Match': etag } })
    assert.equal(reval.status, 304, `${path} must return 304 on matching If-None-Match`)
    assert.equal((await reval.arrayBuffer()).byteLength, 0)
  }

  // 3) Brotli and gzip compression work cleanly on Node HTTP for both API JSON and static assets.
  const rawHttpGet = (path, headers = {}) => new Promise((resolveReq, rejectReq) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', rejectReq)
    req.end()
  })

  const plainBoot = await rawHttpGet('/api/bootstrap')
  const brBoot = await rawHttpGet('/api/bootstrap', { 'Accept-Encoding': 'br, gzip' })
  const gzBoot = await rawHttpGet('/api/bootstrap', { 'Accept-Encoding': 'gzip' })
  assert.equal(brBoot.status, 200)
  assert.equal(brBoot.headers['content-encoding'], 'br')
  assert.ok(brBoot.body.byteLength < plainBoot.body.byteLength)
  assert.deepEqual(JSON.parse(brotliDecompressSync(brBoot.body).toString('utf8')), boot.body)
  assert.equal(gzBoot.status, 200)
  assert.equal(gzBoot.headers['content-encoding'], 'gzip')
  assert.deepEqual(JSON.parse(gunzipSync(gzBoot.body).toString('utf8')), boot.body)

  // Strict Accept-Encoding token boundary checks: 'brotli' != 'br', 'br;foo=1;q=0' disables br.
  const fakeBrotli = await rawHttpGet('/api/bootstrap', { 'Accept-Encoding': 'brotli' })
  assert.equal(fakeBrotli.status, 200)
  assert.equal(fakeBrotli.headers['content-encoding'], undefined)
  const brDisabled = await rawHttpGet('/api/bootstrap', { 'Accept-Encoding': 'br;foo=1;q=0, gzip;q=0.8' })
  assert.equal(brDisabled.status, 200)
  assert.equal(brDisabled.headers['content-encoding'], 'gzip')

  const brIndex = await rawHttpGet('/', { 'Accept-Encoding': 'br' })
  assert.equal(brIndex.status, 200)
  assert.equal(brIndex.headers['content-encoding'], 'br')
  assert.match(brotliDecompressSync(brIndex.body).toString('utf8'), /深圳焚诀/)

  // 4) Full equivalence between createRepository(dbPath) wrapper, createAsyncRepository(adapter),
  //    and direct SQLite ground-truth queries against shop_stats / shops / recommendations / reports / tips.
  const { DatabaseSync } = await import('node:sqlite')
  const testDbPath = join(tmpDir, 'test.sqlite')
  const wrappedRepo = createRepository(testDbPath)
  const adapter = createNodeSqliteAdapter(testDbPath, { readOnly: true })
  const asyncRepo = createAsyncRepository(adapter)
  const rawDb = new DatabaseSync(testDbPath, { readOnly: true })
  try {
    assert.ok(wrappedRepo.db, 'createRepository wrapper exposes db handle')
    assert.deepEqual(await asyncRepo.getMeta(), await wrappedRepo.getMeta())
    assert.deepEqual(await asyncRepo.getStats(), await wrappedRepo.getStats())
    assert.deepEqual(await asyncRepo.listTips(), await wrappedRepo.listTips())
    assert.deepEqual(await asyncRepo.listWarnings(''), await wrappedRepo.listWarnings(''))
    assert.deepEqual(await asyncRepo.listWarnings(ANCHOR.warnedQuery), await wrappedRepo.listWarnings(ANCHOR.warnedQuery))
    assert.deepEqual(await asyncRepo.listShopOptions(), await wrappedRepo.listShopOptions())

    // Cross-check catalog-cache aggregates directly against SQLite `shop_stats` view & tables.
    const sqlTotals = rawDb.prepare(`
      SELECT
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN 1 ELSE 0 END) AS places,
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS shops,
        SUM(CASE WHEN status = 'active' AND recommendation_count = 0 AND report_count > 0 THEN 1 ELSE 0 END) AS black_only,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN recommendation_count ELSE 0 END) AS recs,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN source_like_count + site_like_count ELSE 0 END) AS likes,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN praise_count ELSE 0 END) AS praise,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN criticism_count ELSE 0 END) AS criticism,
        SUM(CASE WHEN status = 'active' AND recommendation_count > 0 THEN checkin_count ELSE 0 END) AS checkins
      FROM shop_stats
    `).get()
    const statsRes = await asyncRepo.getStats()
    assert.equal(statsRes.totals.places, sqlTotals.places)
    assert.equal(statsRes.totals.shops, sqlTotals.shops)
    assert.equal(statsRes.totals.blackOnlyShops, sqlTotals.black_only)
    assert.equal(statsRes.totals.recommendations, sqlTotals.recs)
    assert.equal(statsRes.totals.likes, sqlTotals.likes)
    assert.equal(statsRes.totals.praise, sqlTotals.praise)
    assert.equal(statsRes.totals.criticism, sqlTotals.criticism)
    assert.equal(statsRes.totals.checkins, sqlTotals.checkins)

    const sqlSortOrder = {
      default: 's.sort_order ASC, s.id ASC',
      likes: '(st.source_like_count + st.site_like_count) DESC, st.praise_count DESC, st.feedback_count DESC, s.sort_order ASC, s.id ASC',
      praise: '(st.praise_count + st.source_like_count + st.site_like_count) DESC, st.praise_count DESC, st.feedback_count DESC, s.sort_order ASC, s.id ASC',
      feedback: 'st.feedback_count DESC, (st.source_like_count + st.site_like_count) DESC, s.sort_order ASC, s.id ASC',
      criticism: '(st.criticism_count + st.site_dislike_count) DESC, (st.source_like_count + st.site_like_count) DESC, s.sort_order ASC, s.id ASC',
      name: 's.name COLLATE NOCASE ASC, s.sort_order ASC, s.id ASC',
    }
    for (const [sort, orderSql] of Object.entries(sqlSortOrder)) {
      const expectedIds = rawDb.prepare(`
        SELECT s.id FROM shops s JOIN shop_stats st ON st.shop_id = s.id
        WHERE s.status = 'active' AND st.recommendation_count > 0
        ORDER BY ${orderSql} LIMIT 24
      `).all().map((row) => row.id)
      const actual = await asyncRepo.listItems({ sort, page: 1, pageSize: 24 })
      assert.deepEqual(actual.items.map((item) => item.id), expectedIds, `listItems sort=${sort} must match direct SQL order`)
      assert.deepEqual(actual, await wrappedRepo.listItems({ sort, page: 1, pageSize: 24 }))
    }

    assert.deepEqual(
      await asyncRepo.listItems({ q: ANCHOR.shopQuery, page: 1, pageSize: 12 }),
      await wrappedRepo.listItems({ q: ANCHOR.shopQuery, page: 1, pageSize: 12 }),
    )
    assert.deepEqual(
      await asyncRepo.listItems({ category: 'food', district: ANCHOR.singleDistrict, page: 1, pageSize: 12 }),
      await wrappedRepo.listItems({ category: 'food', district: ANCHOR.singleDistrict, page: 1, pageSize: 12 }),
    )
    assert.deepEqual(
      await asyncRepo.listItems({ recommender: ANCHOR.oldRecRecommender }),
      await wrappedRepo.listItems({ recommender: ANCHOR.oldRecRecommender }),
    )
    assert.deepEqual(await asyncRepo.getItem(ANCHOR.oldRecId), await wrappedRepo.getItem(ANCHOR.oldRecId))
    assert.deepEqual(await asyncRepo.getItem(ANCHOR.brandMergedId), await wrappedRepo.getItem(ANCHOR.brandMergedId))
    assert.deepEqual(await asyncRepo.suggest(ANCHOR.shopQuery, 6), await wrappedRepo.suggest(ANCHOR.shopQuery, 6))
    assert.deepEqual(await asyncRepo.suggest(ANCHOR.multiDishOne, 6), await wrappedRepo.suggest(ANCHOR.multiDishOne, 6))
  } finally {
    rawDb.close()
    wrappedRepo.close()
    asyncRepo.close()
  }
})

