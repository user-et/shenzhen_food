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
})
