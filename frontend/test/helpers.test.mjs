import test from 'node:test'
import assert from 'node:assert/strict'

import { pageWindow } from '../src/lib/pagination.js'
import { highlightParts } from '../src/lib/highlight.js'
import { buildExploreQuery, parseExploreSearch } from '../src/lib/exploreState.js'

test('pageWindow keeps the current page inside a floating window', () => {
  assert.deepEqual(pageWindow(1, 1), [])
  assert.deepEqual(pageWindow(3, 7), [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(pageWindow(1, 10), [1, 2, 3, 4, 5, 'gap', 10])
  assert.deepEqual(pageWindow(4, 10), [1, 2, 3, 4, 5, 'gap', 10])
  assert.deepEqual(pageWindow(5, 10), [1, 'gap', 4, 5, 6, 'gap', 10])
  assert.deepEqual(pageWindow(8, 10), [1, 'gap', 6, 7, 8, 9, 10])
  assert.deepEqual(pageWindow(10, 10), [1, 'gap', 6, 7, 8, 9, 10])
  assert.deepEqual(pageWindow(99, 10), [1, 'gap', 6, 7, 8, 9, 10])
})

test('highlightParts marks every case-insensitive match', () => {
  assert.deepEqual(highlightParts('潮汕食代168', '潮汕'), [
    { text: '潮汕', match: true },
    { text: '食代168', match: false },
  ])
  assert.deepEqual(highlightParts('Coffee SPOT', 'coffee'), [
    { text: 'Coffee', match: true },
    { text: ' SPOT', match: false },
  ])
  assert.deepEqual(highlightParts('潮汕 潮汕', '潮汕'), [
    { text: '潮汕', match: true },
    { text: ' ', match: false },
    { text: '潮汕', match: true },
  ])
  assert.deepEqual(highlightParts('没有命中', '设计'), [{ text: '没有命中', match: false }])
  assert.deepEqual(highlightParts('潮汕', ''), [{ text: '潮汕', match: false }])
  assert.deepEqual(highlightParts('', '潮汕'), [])
})

test('explore state round-trips through the URL without hard-coded defaults', () => {
  const parsed = parseExploreSearch('?q=麻辣烫&category=drink&district=福田区&sort=likes&page=3&view=list')
  assert.equal(parsed.q, '麻辣烫')
  assert.equal(parsed.category, 'drink')
  assert.equal(parsed.district, '')
  assert.equal(parsed.sort, 'likes')
  assert.equal(parsed.page, 3)
  assert.equal(parsed.view, 'list')

  const fallback = parseExploreSearch('?category=weird&sort=nope&view=table&page=-2')
  assert.deepEqual(fallback, { q: '', category: 'all', district: '', sort: 'default', page: 1, view: 'grid' })

  const query = buildExploreQuery({ q: '麻辣烫', category: 'food', district: '福田区', sort: 'likes', page: 2, view: 'list' })
  const params = new URLSearchParams(query)
  assert.equal(params.get('q'), '麻辣烫')
  assert.equal(params.get('category'), 'food')
  assert.equal(params.get('district'), '福田区')
  assert.equal(params.get('sort'), 'likes')
  assert.equal(params.get('page'), '2')
  assert.equal(params.get('view'), 'list')
  assert.equal(buildExploreQuery({ q: '', category: 'all', district: '', sort: 'default', page: 1, view: 'grid' }), '')
})

test('map links use Baidu Mercator city centers and preserve explicit source links', async () => {
  const { buildMapLink, buildMapHref, buildCenteredMapLink } = await import('../src/lib/map.js')

  const shop = {
    id: 'sheet-shop-abc',
    name: '潮汕食代168',
    district: '福田区',
    address: '福保地铁站附近',
  }
  const generated = new URL(buildMapLink(shop))
  assert.equal(`${generated.origin}${generated.pathname}`, 'https://map.baidu.com/')
  assert.equal(generated.searchParams.get('newmap'), '1')
  assert.equal(generated.searchParams.get('l'), '15')
  assert.equal(generated.searchParams.get('c'), '12697005.691847,2560328.6694923')
  assert.equal(generated.searchParams.get('s'), 's&wd=潮汕食代168 福保地铁站附近&c=340')
  assert.equal(generated.searchParams.get('location'), null)

  assert.equal(buildMapHref(shop), '/go/map/sheet-shop-abc')

  const explicitItem = {
    id: 'sheet-shop-explicit',
    name: '梦见烧烤',
    address: '固戍二路与顺昌路交叉口\nhttps://j.map.baidu.com/1e/up0M',
  }
  assert.equal(buildMapLink(explicitItem), 'https://j.map.baidu.com/1e/up0M')
  assert.equal(buildMapHref(explicitItem), 'https://j.map.baidu.com/1e/up0M')

  const centered = new URL(buildCenteredMapLink(shop, { x: 12667405.14, y: 2577986.15 }))
  assert.equal(centered.searchParams.get('l'), '17')
  assert.equal(centered.searchParams.get('c'), '12667405.14,2577986.15')
  assert.equal(centered.searchParams.get('s'), 's&wd=潮汕食代168 福保地铁站附近&c=340')

  const outside = new URL(buildMapLink({
    name: '市外小店',
    district: '深圳市外',
    address: '东莞市某路',
  }))
  assert.equal(outside.searchParams.get('c'), '12662930.397483,2617662.3243088')
  assert.equal(outside.searchParams.get('s'), 's&wd=市外小店 东莞市某路')
})

test('display feedback merges source and site evaluations into 夯/拉 and derives 打卡', async () => {
  const { feedbackTotals } = await import('../src/lib/feedback.js')
  assert.deepEqual(
    feedbackTotals({ praise: 16, criticism: 4, sourceLikes: 15, siteLikes: 9, siteDislikes: 2, likes: 24, checkins: 99 }),
    { positive: 40, negative: 6, checkins: 46 },
  )
  assert.deepEqual(
    feedbackTotals({ praise: 2, criticism: 1, sourceLikes: 3, siteLikes: 4, siteDislikes: 1, siteCheckins: 7 }),
    { positive: 9, negative: 2, checkins: 18 },
  )
  assert.deepEqual(feedbackTotals(null), { positive: 0, negative: 0, checkins: 0 })
  assert.deepEqual(
    feedbackTotals({ praise: 'bad', siteCheckins: Number.NaN, siteLikes: 2 }),
    { positive: 2, negative: 0, checkins: 2 },
  )
})

test('recommendation feedback stays scoped to one dish', async () => {
  const { recommendationFeedback } = await import('../src/lib/feedback.js')
  assert.deepEqual(
    recommendationFeedback({ likes: 2, praise: 1, siteLikes: 1, criticism: 3, siteDislikes: 1, checkins: 99 }),
    { positive: 4, negative: 4, checkins: 8 },
  )
  assert.deepEqual(recommendationFeedback({}), { positive: 0, negative: 0, checkins: 0 })
  assert.deepEqual(recommendationFeedback(null), { positive: 0, negative: 0, checkins: 0 })
  assert.deepEqual(recommendationFeedback({ item: '茉莉花香拿铁', praise: 1, criticism: 3 }), { positive: 1, negative: 3, checkins: 4 })
})

test('wechat login channel follows the browser and configured providers', async () => {
  const { pickWechatChannel } = await import('../src/lib/auth.js')
  const both = { wechat: { service_account: true, website_app: true } }
  assert.equal(pickWechatChannel(both, 'Mozilla/5.0 MicroMessenger/8.0'), 'service_account')
  assert.equal(pickWechatChannel(both, 'Mozilla/5.0 Chrome/140'), 'website_app')
  assert.equal(pickWechatChannel({ wechat: { service_account: true, website_app: false } }, 'Mozilla/5.0 Chrome/140'), null)
  assert.equal(pickWechatChannel({ wechat: { service_account: false, website_app: true } }, 'Mozilla/5.0 MicroMessenger/8.0'), 'website_app')
})

test('map links reject non-ASCII trailing text, outside-Shenzhen c=340 lock, and null/zero coords', async () => {
  const { buildMapLink, buildMapHref, buildCenteredMapLink, getMapCityCode } = await import('../src/lib/map.js')

  const adjacentCjk = {
    id: 'shop-cjk-link',
    name: '测试烧烤',
    address: '地铁口旁边https://j.map.baidu.com/1e/up0M（出口步行50米）',
  }
  assert.equal(buildMapLink(adjacentCjk), 'https://j.map.baidu.com/1e/up0M')
  assert.equal(buildMapHref(adjacentCjk), 'https://j.map.baidu.com/1e/up0M')

  const unlistedOutside = {
    name: '珠海海鲜档',
    district: '深圳市外',
    address: '珠海市香洲区情侣路',
  }
  assert.equal(getMapCityCode(unlistedOutside), null)
  const outsideUrl = new URL(buildMapLink(unlistedOutside))
  assert.equal(outsideUrl.searchParams.get('s'), 's&wd=珠海海鲜档 珠海市香洲区情侣路')
  assert.equal(outsideUrl.searchParams.get('s').includes('&c=340'), false)

  const shop = { id: 'shop-1', name: '潮汕食代168', district: '福田区', address: '福保地铁站附近' }
  for (const invalidPlace of [null, {}, { x: null, y: null }, { x: '', y: '' }, { x: 0, y: 0 }]) {
    const fallback = new URL(buildCenteredMapLink(shop, invalidPlace))
    assert.equal(fallback.searchParams.get('l'), '15')
    assert.equal(fallback.searchParams.get('c'), '12697005.691847,2560328.6694923')
  }
})

test('format helpers parse SQLite UTC timestamps and extract Unicode first glyphs safely', async () => {
  const { formatDate, formatDateTime, firstGlyph } = await import('../src/lib/format.js')

  assert.equal(formatDateTime('2026-12-30 06:15:00'), formatDateTime('2026-12-30T06:15:00Z'))
  assert.equal(formatDateTime('2026-12-30 06:15:00'), '2026/12/30 14:15')
  assert.equal(formatDate('2026-12-30 18:00:00'), '2026/12/31')
  assert.equal(formatDate('not-a-date'), '—')
  assert.equal(formatDateTime(null), '—')

  assert.equal(firstGlyph('🍜拉面馆'), '🍜')
  assert.equal(firstGlyph('  潮汕食代168'), '潮')
  assert.equal(firstGlyph(''), '')
  assert.equal(firstGlyph(null), '')
})

test('summarizeDistrictBoard separates Shenzhen districts from extended regions with live metrics', async () => {
  const { summarizeDistrictBoard } = await import('../src/lib/districtBoard.js')

  const board = summarizeDistrictBoard([
    { name: '宝安区', kind: 'district', sort_order: 1, count: 50 },
    { name: '福田区', kind: 'district', sort_order: 2, count: 35 },
    { name: '南山区', kind: 'district', sort_order: 3, count: 15 },
    { name: '大鹏新区', kind: 'district', sort_order: 4, count: 0 },
    { name: '深汕合作区', kind: 'empty', sort_order: 5, count: 0 },
    { name: '深圳市外', kind: 'outside', sort_order: 6, count: 12 },
  ])

  assert.equal(board.totalUrbanPlaces, 100)
  assert.equal(board.totalExtendedPlaces, 12)
  assert.equal(board.totalMappedPlaces, 112)
  assert.equal(board.coveredUrbanCount, 3)
  assert.equal(board.maxUrbanCount, 50)
  assert.equal(board.urban.length, 4)
  assert.equal(board.extended.length, 2)
  assert.equal(board.urban[0].isTop, true)
  assert.equal(board.urban[0].density, 'high')
  assert.equal(board.urban[0].share, 50)
  assert.equal(board.urban[3].density, 'empty')
  assert.equal(board.extended[0].note, '暂无收录')
  assert.equal(board.extended[1].note, '市外延伸')
})

test('syncSummary formats statuses, diff summaries, short hashes, and 409/422 error codes', async () => {
  const {
    syncStatusLabel,
    syncStatusTone,
    shortHash,
    formatSyncSummary,
    formatSyncError,
  } = await import('../src/lib/syncSummary.js')

  assert.equal(syncStatusLabel('synced'), '已同步更新')
  assert.equal(syncStatusLabel('unchanged'), '已是最新（无变更）')
  assert.equal(syncStatusLabel('error'), '同步失败')
  assert.equal(syncStatusLabel(null), '尚未记录')
  assert.equal(syncStatusLabel('synced', { inProgress: true }), '同步中')

  assert.equal(syncStatusTone('synced'), 'synced')
  assert.equal(syncStatusTone('unchanged'), 'unchanged')
  assert.equal(syncStatusTone('error'), 'error')
  assert.equal(syncStatusTone(null), 'idle')
  assert.equal(syncStatusTone('error', { inProgress: true }), 'running')

  assert.equal(shortHash('abcdef0123456789abcdef'), 'abcdef012345')
  assert.equal(shortHash(''), '—')
  assert.equal(shortHash(null), '—')

  assert.equal(formatSyncSummary(null), '')
  assert.equal(formatSyncSummary({
    shops: { inserted: 0, updated: 0, hidden: 0 },
    recommendations: { inserted: 0, updated: 0, hidden: 0 },
    reports: { inserted: 0, updated: 0, hidden: 0 },
    statementCount: 0,
  }), '无内容变更')
  assert.equal(formatSyncSummary({
    shops: { inserted: 2, updated: 1, hidden: 0 },
    recommendations: { inserted: 3, updated: 0, hidden: 1 },
    reports: { inserted: 0, updated: 0, hidden: 0 },
    statementCount: 9,
  }), '店铺：新增 2 / 更新 1 · 推荐：新增 3 / 隐藏 1 · 共 9 条写入')

  assert.match(formatSyncError({ status: 409, payload: { error: { code: 'sync_in_progress' } } }), /正在执行/)
  assert.match(formatSyncError({ status: 409, payload: { error: { code: 'sync_conflict' } } }), /并发同步冲突/)
  assert.match(formatSyncError({ status: 422, payload: { error: { code: 'sync_mass_hide_blocked' } } }), /大面积隐藏/)
  assert.match(formatSyncError({ status: 422, payload: { error: { code: 'sync_batch_too_large' } } }), /超出单次在线同步预算/)
  assert.equal(formatSyncError({ status: 500, message: '网络超时' }), '网络超时')
})

test('Cloudflare static asset config matches backend CSP verbatim and excludes non-runtime files', async () => {
  const { existsSync, readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const { CSP } = await import('../../backend/src/app.mjs')
  const frontendRoot = fileURLToPath(new URL('..', import.meta.url))

  assert.equal(existsSync(`${frontendRoot}/_redirects`), false)
  assert.equal(existsSync(`${frontendRoot}/404.html`), false)
  assert.equal(existsSync(`${frontendRoot}/src/404.html`), true)
  assert.equal(existsSync(`${frontendRoot}/assets/404.html`), true)

  const headers = readFileSync(`${frontendRoot}/_headers`, 'utf8')
  assert.match(headers, /^\/\*\r?\n/m)
  assert.match(headers, /X-Content-Type-Options:\s*nosniff/)
  assert.match(headers, /Referrer-Policy:\s*strict-origin-when-cross-origin/)
  assert.match(headers, /X-Frame-Options:\s*SAMEORIGIN/)
  assert.match(headers, /Permissions-Policy:\s*camera=\(\), microphone=\(\), geolocation=\(\)/)
  const cspMatch = headers.match(/^\s*Content-Security-Policy:\s*(.+?)\s*$/m)
  assert.ok(cspMatch, '_headers must declare Content-Security-Policy')
  assert.equal(cspMatch[1], CSP, '_headers CSP must equal backend/src/app.mjs CSP verbatim')

  const ignore = readFileSync(`${frontendRoot}/.assetsignore`, 'utf8')
  assert.match(ignore, /^test\/$/m)
  assert.match(ignore, /^README\.md$/m)
  assert.match(ignore, /^src\/404\.html$/m)
  assert.match(ignore, /^assets\/404\.html$/m)

  const rollSource = readFileSync(fileURLToPath(new URL('../src/components/countRoll.js', import.meta.url)), 'utf8')
  assert.match(rollSource, /translateY\(\$\{-\(target \* 5\)\}%\)/)
})

test('frontend api.js SWR cache seeds from /api/bootstrap, deduplicates in-flight GETs, keeps private endpoints no-store, and invalidates on POST', async () => {
  const { api } = await import('../src/api.js')
  api.clearCache()

  const calls = []
  const origFetch = globalThis.fetch
  let resolveSlowItems
  try {
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url, method: init.method ?? 'GET', cache: init.cache })
      if (url === '/api/bootstrap') {
        return new Response(JSON.stringify({
          meta: { totals: { items: 275 } },
          stats: { totals: { places: 275 } },
          tips: { tips: [{ id: 't1' }], total: 1 },
          warnings: { groups: [], totalReports: 0, totalGroups: 0 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/api/items?q=%E6%BD%AE%E6%B1%95') {
        return new Promise((resolve) => {
          resolveSlowItems = () => resolve(new Response(JSON.stringify({ items: [{ id: 's1' }], total: 1 }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }))
        })
      }
      if (url === '/api/auth/me') {
        return new Response(JSON.stringify({ user: null }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/api/random') {
        return new Response(JSON.stringify({ item: { id: 'r1' } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/api/shops/s1/checkin') {
        return new Response(JSON.stringify({ shopId: 's1', checkedIn: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      if (url === '/api/meta') {
        return new Response(JSON.stringify({ totals: { items: 276 } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }

    // 1) bootstrap makes 1 request and seeds meta/stats/tips/warnings -> 0 extra fetches!
    const boot = await api.bootstrap()
    assert.equal(boot.meta.totals.items, 275)
    assert.equal(calls.length, 1)
    assert.notEqual(calls[0].cache, 'no-store')

    const [m, s, t, w] = await Promise.all([api.meta(), api.stats(), api.tips(), api.warnings('')])
    assert.equal(m.totals.items, 275)
    assert.equal(s.totals.places, 275)
    assert.equal(t.total, 1)
    assert.equal(w.totalGroups, 0)
    assert.equal(calls.length, 1, 'bootstrap must pre-warm meta/stats/tips/warnings with 0 extra fetches')

    // 2) Concurrent identical GETs deduplicate into 1 fetch; aborting caller A does not abort caller B.
    const acA = new AbortController()
    const pA = api.items({ q: '潮汕' }, { signal: acA.signal })
    const pB = api.items({ q: '潮汕' })
    assert.equal(calls.length, 2)
    acA.abort()
    await assert.rejects(pA, (err) => err?.name === 'AbortError')
    resolveSlowItems()
    const resB = await pB
    assert.equal(resB.total, 1)

    // 3) Private & random endpoints strictly keep cache: 'no-store' and never cache.
    await api.me()
    await api.me()
    await api.randomItem({})
    await api.randomItem({})
    const privateCalls = calls.slice(2)
    assert.equal(privateCalls.length, 4)
    assert.ok(privateCalls.every((c) => c.cache === 'no-store'))

    // 4) POST write immediately invalidates read cache and forces cache: 'no-cache' revalidation afterwards.
    await api.checkinShop('s1')
    const metaAfterWrite = await api.meta()
    assert.equal(metaAfterWrite.totals.items, 276)
    assert.equal(calls.at(-1).url, '/api/meta')
    assert.equal(calls.at(-1).cache, 'no-cache')

    // 5) suggest & adminTriggerSync preserve limit/body and handle AbortSignal properly.
    const acSuggest = new AbortController()
    const acSync = new AbortController()
    const suggestLog = []
    const origForSig = globalThis.fetch
    globalThis.fetch = async (url, init = {}) => {
      suggestLog.push({ url, method: init.method ?? 'GET', body: init.body, signal: init.signal })
      if (url.startsWith('/api/suggest')) {
        return new Promise(() => {})
      }
      return new Response(JSON.stringify({ status: 'unchanged' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    try {
      const suggestPending = api.suggest('潮汕', 6, { signal: acSuggest.signal })
      acSuggest.abort()
      await assert.rejects(suggestPending, (err) => err?.name === 'AbortError')
      await api.adminTriggerSync({}, { signal: acSync.signal })
      assert.equal(suggestLog[0].url, '/api/suggest?q=%E6%BD%AE%E6%B1%95&limit=6')
      assert.equal(suggestLog[1].url, '/api/admin/sync')
      assert.equal(suggestLog[1].method, 'POST')
      assert.equal(suggestLog[1].body, '{}')
      assert.equal(suggestLog[1].signal, acSync.signal)
    } finally {
      globalThis.fetch = origForSig
    }
  } finally {
    globalThis.fetch = origFetch
    api.clearCache()
  }
})

