import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { createCommunityStore } from '../src/community.mjs'
import { createHeyboxClient } from '../src/heybox.mjs'
import { createServer } from '../src/server.mjs'

const liveSourcePath = fileURLToPath(new URL('../../database/source/sheet-data.json', import.meta.url))
const fixtureSourcePath = fileURLToPath(new URL('../../database/test/fixtures/minimal-sheet.json', import.meta.url))
const hasLiveSnapshot = process.env.SZMS_TEST_FIXTURE !== '1' && existsSync(liveSourcePath)
const sourcePath = hasLiveSnapshot ? liveSourcePath : fixtureSourcePath
const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))

const ANCHOR = hasLiveSnapshot
  ? {
      shopName: '潮汕食代168',
      multiShopName: '瑞幸咖啡',
      multiDishOne: '葡萄冰萃美式',
      multiDishTwo: '茉莉花香拿铁',
      multiDishThree: '小黄油美式',
      blackOnlyName: '阿文螺蛳粉（宝安坪洲店）',
      blackOnlyQuery: '阿文',
    }
  : {
      shopName: '测试牛腩饭店',
      multiShopName: '一点点',
      multiDishOne: '招牌四季春',
      multiDishTwo: '波霸奶茶',
      multiDishThree: null,
      blackOnlyName: '测试踩雷螺蛳粉（坪洲店）',
      blackOnlyQuery: '测试踩雷螺蛳粉',
    }

let server
let baseUrl
let tmpDir
let dbPath
let adminCode
let reviewerCode
let memberCode
let adminCookie
let reviewerCookie
let memberCookie

const wechatFixtures = new Map()
const fakeWechat = {
  channels: () => ({ service_account: true, website_app: true }),
  authorizationUrl: ({ channel, state }) => `https://wechat.example/authorize?channel=${encodeURIComponent(channel)}&state=${encodeURIComponent(state)}`,
  exchangeCode: async ({ channel, code }) => {
    const identity = wechatFixtures.get(code)
    if (!identity) throw new Error('invalid test code')
    return {
      appId: channel === 'service_account' ? 'wx-service-test' : 'wx-web-test',
      ...identity,
    }
  },
}

const heyboxFixtures = new Map()
const heyboxTokens = new Map()
const expectedHeyboxBasic = `Basic ${Buffer.from('hb-miniapp-test:hb-secret-test').toString('base64')}`
const fakeHeyboxClient = createHeyboxClient({
  miniProgramId: 'hb-miniapp-test',
  miniProgramSecret: 'hb-secret-test',
  apiBase: 'https://heybox.example',
  fetchImpl: async (url, init = {}) => {
    const target = String(url)
    if (target === 'https://heybox.example/user_miniprogram/openapi/v1/oauth/token') {
      assert.equal(init.method, 'POST')
      assert.equal(init.headers?.Authorization, expectedHeyboxBasic)
      assert.equal(init.headers?.['Content-Type'], 'application/json')
      const body = JSON.parse(init.body)
      assert.equal(body.grant_type, 'authorization_code')
      const fixture = heyboxFixtures.get(body.code)
      if (!fixture) {
        return new Response(JSON.stringify({
          error: 'invalid_grant',
          error_description: 'SECRET_UPSTREAM_GRANT_DETAIL_DO_NOT_LEAK',
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      if (fixture.tokenError) {
        return new Response(JSON.stringify(fixture.tokenError.body), {
          status: fixture.tokenError.status,
          headers: { 'content-type': 'application/json' },
        })
      }
      const accessToken = `hb-access-${body.code}`
      heyboxTokens.set(accessToken, fixture)
      return new Response(JSON.stringify({
        access_token: accessToken,
        scope: fixture.scope ?? 'openid profile',
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (target === 'https://heybox.example/user_miniprogram/openapi/v1/user') {
      assert.equal(init.method, 'GET')
      const auth = String(init.headers?.Authorization ?? '')
      assert.ok(auth.startsWith('Bearer '))
      const fixture = heyboxTokens.get(auth.slice('Bearer '.length))
      if (!fixture) {
        return new Response(JSON.stringify({
          error: 'invalid_token',
          error_description: 'SECRET_UPSTREAM_TOKEN_DETAIL',
        }), { status: 401, headers: { 'content-type': 'application/json' } })
      }
      if (fixture.userError) {
        return new Response(JSON.stringify(fixture.userError.body), {
          status: fixture.userError.status,
          headers: { 'content-type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({
        app_user_id: fixture.appUserId,
        nickname: fixture.nickname,
        avatar: fixture.avatar,
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error(`Unexpected Heybox fetch URL: ${target}`)
  },
})

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'szms-community-'))
  dbPath = join(tmpDir, 'test.sqlite')
  buildV2Database({ sourcePath, dbPath })

  const store = createCommunityStore(dbPath)
  try {
    const admin = await store.createUserWithCode({ displayName: '管理员', role: 'admin', label: '测试管理员' })
    const reviewer = await store.createUserWithCode({ displayName: '审核员', role: 'reviewer', label: '测试审核员' })
    const member = await store.createUserWithCode({ displayName: '投稿人', role: 'member', label: '测试成员' })
    adminCode = admin.inviteCode
    reviewerCode = reviewer.inviteCode
    memberCode = member.inviteCode

    const plain = new DatabaseSync(dbPath, { readOnly: true })
    const hashes = plain.prepare('SELECT code_hash FROM invite_codes').all().map((row) => row.code_hash)
    assert.ok(hashes.every((hash) => hash !== adminCode && hash !== reviewerCode && hash !== memberCode))
    plain.close()
  } finally {
    store.close()
  }

  server = createServer({
    dbPath,
    frontendDir,
    wechatClient: fakeWechat,
    heyboxClient: fakeHeyboxClient,
    guestSecret: 'test-community-hmac-secret-0123456789abcdef',
    guestRateLimits: { mintLimit: 2, mintWindowMs: 60_000, writeLimit: 30, writeWindowMs: 60_000 },
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  baseUrl = `http://127.0.0.1:${server.address().port}`
  adminCookie = await login(adminCode)
  reviewerCookie = await login(reviewerCode)
  memberCookie = await login(memberCode)
})

after(async () => {
  if (server) {
    server.closeAllConnections?.()
    await new Promise((resolve) => server.close(resolve))
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true })
})

async function call(path, { method = 'GET', body, rawBody, cookie, csrf = method !== 'GET', redirect = 'follow', headers: extra = {} } = {}) {
  const headers = { ...extra }
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = headers['content-type'] ?? 'application/json'
  if (csrf) headers['x-szms-csrf'] = '1'
  const payload = rawBody !== undefined
    ? rawBody
    : (body === undefined ? undefined : JSON.stringify(body))
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: payload,
    redirect,
  })
  const type = response.headers.get('content-type') ?? ''
  const parsed = method === 'HEAD'
    ? ''
    : (type.includes('application/json') ? await response.json() : await response.text())
  return { response, body: parsed }
}

function cookieFrom(response) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')]
  return values.filter(Boolean).map((value) => value.split(';')[0]).join('; ')
}

function cookieNamed(response, name) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')]
  return values.filter(Boolean).map((value) => value.split(';')[0]).find((value) => value.startsWith(`${name}=`)) ?? ''
}

async function login(code) {
  const result = await call('/api/auth/login', { method: 'POST', body: { code } })
  assert.equal(result.response.status, 200)
  return cookieFrom(result.response)
}

async function createSubmission(cookie, kind, payload) {
  return call('/api/submissions', {
    method: 'POST',
    cookie,
    body: { kind, payload },
  })
}

async function review(cookie, id, decision = 'approve', note = '') {
  return call(`/api/submissions/${id}/review`, {
    method: 'POST',
    cookie,
    body: { decision, note },
  })
}

test('invite-code login, me, logout and malformed JSON body protection', async () => {
  const anonymous = await call('/api/auth/me')
  assert.equal(anonymous.response.status, 200)
  assert.equal(anonymous.body.user, null)

  const me = await call('/api/auth/me', { cookie: adminCookie })
  assert.equal(me.body.user.displayName, '管理员')
  assert.equal(me.body.user.role, 'admin')

  const bad = await call('/api/auth/login', { method: 'POST', body: { code: 'not-a-code' } })
  assert.equal(bad.response.status, 401)

  for (const rawBody of ['null', '[]', '123', '"str"']) {
    const res = await call('/api/auth/login', {
      method: 'POST',
      rawBody,
      headers: { 'content-type': 'application/json' },
    })
    assert.equal(res.response.status, 400)
  }

  const badMime = await call('/api/auth/login', {
    method: 'POST',
    rawBody: '{}',
    headers: { 'content-type': 'application/json-evil' },
  })
  assert.equal(badMime.response.status, 415)

  const noCsrf = await call('/api/auth/login', { method: 'POST', body: { code: adminCode }, csrf: false })
  assert.equal(noCsrf.response.status, 403)

  const loggedOut = await call('/api/auth/logout', { method: 'POST', cookie: memberCookie })
  assert.equal(loggedOut.response.status, 200)
  const afterLogout = await call('/api/auth/me', { cookie: memberCookie })
  assert.equal(afterLogout.body.user, null)
  memberCookie = await login(memberCode)
})

test('admin-only user creation, expiry accuracy, and login-code reset', async () => {
  const anonymous = await call('/api/admin/users', {
    method: 'POST',
    body: { displayName: '无权限', role: 'member' },
  })
  assert.equal(anonymous.response.status, 401)

  const denied = await call('/api/admin/users', {
    method: 'POST',
    cookie: memberCookie,
    body: { displayName: '无权限', role: 'member' },
  })
  assert.equal(denied.response.status, 403)

  const objName = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: { bad: true }, role: 'member' },
  })
  assert.equal(objName.response.status, 400)

  const created = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '新审核员', role: 'reviewer', label: '新审核' },
  })
  assert.equal(created.response.status, 201)
  assert.equal(created.body.user.role, 'reviewer')
  assert.ok(created.body.inviteCode)

  const newCookie = await login(created.body.inviteCode)
  const me = await call('/api/auth/me', { cookie: newCookie })
  assert.equal(me.body.user.displayName, '新审核员')
  assert.equal(me.body.user.role, 'reviewer')

  const targetId = created.body.user.id
  const resetPath = `/api/admin/users/${encodeURIComponent(targetId)}/login-code`
  assert.equal((await call(resetPath, { method: 'POST', body: {} })).response.status, 401)
  assert.equal((await call(resetPath, { method: 'POST', cookie: memberCookie, body: {} })).response.status, 403)
  const reset = await call(resetPath, { method: 'POST', cookie: adminCookie, body: {} })
  assert.equal(reset.response.status, 200)
  assert.equal(reset.body.user.id, targetId)
  assert.ok(reset.body.inviteCode)
  assert.notEqual(reset.body.inviteCode, created.body.inviteCode)

  assert.equal((await call('/api/auth/login', { method: 'POST', body: { code: created.body.inviteCode } })).response.status, 401)
  const resetCookie = await login(reset.body.inviteCode)
  assert.equal((await call('/api/auth/me', { cookie: resetCookie })).body.user.displayName, '新审核员')
  assert.equal((await call('/api/auth/me', { cookie: newCookie })).body.user.displayName, '新审核员')

  // Mark one invite expired directly in DB and verify /api/admin/users reports active: false and login fails.
  const expCreated = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '过期账号', role: 'member', label: '过期测试' },
  })
  const db = new DatabaseSync(dbPath)
  db.prepare("UPDATE invite_codes SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?")
    .run(expCreated.body.invite.id)
  db.close()
  assert.equal((await call('/api/auth/login', { method: 'POST', body: { code: expCreated.body.inviteCode } })).response.status, 401)

  const users = await call('/api/admin/users', { cookie: adminCookie })
  assert.equal(users.response.status, 200)
  assert.ok(users.body.users.every((user) => !('code' in user)))
  const resetUser = users.body.users.find((user) => user.id === targetId)
  assert.equal(resetUser.invite.label, '管理员重置登录码')
  assert.equal(resetUser.invite.active, true)
  const expUser = users.body.users.find((u) => u.id === expCreated.body.user.id)
  assert.equal(expUser.invite.active, false)
})

test('shop options only contain normal recommendation shops', async () => {
  const meta = (await call('/api/meta')).body
  const options = await call('/api/shop-options')
  assert.equal(options.response.status, 200)
  assert.equal(options.body.shops.length, meta.totals.items)
  assert.ok(options.body.shops.some((shop) => shop.name === ANCHOR.shopName))
  assert.ok(!options.body.shops.some((shop) => shop.name === ANCHOR.blackOnlyName))
})

test('member new shop submission validates district/scope, prevents matchKey duplicates, and indexes recommender + feedbackCount', async () => {
  const badDistrict = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: '无效区店', category: 'food', district: '火星区', address: '火星路 1 号', scope: 'branch' },
    recommendation: { extra: '火星菜', notes: ['备注'] },
  })
  assert.equal(badDistrict.response.status, 400)

  const brandSubmitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: `品牌测试饮品${Date.now()}`, category: 'drink', district: '福田区', address: '会被清空', scope: 'brand' },
    recommendation: { extra: '测试柠檬茶', notes: ['清爽', '性价比高'] },
  })
  assert.equal(brandSubmitted.response.status, 201)
  assert.equal(brandSubmitted.body.submission.payload.shop.district, null)
  assert.equal(brandSubmitted.body.submission.payload.shop.address, null)

  const name = `测试新店（${Date.now()}）`
  const submitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name, category: 'food', district: '福田区', address: '测试路 1 号', scope: 'branch' },
    recommendation: { extra: '测试牛肉饭', notes: ['测试推荐备注一', '测试推荐备注二'] },
  })
  assert.equal(submitted.response.status, 201)
  assert.equal((await call('/api/items?q=' + encodeURIComponent(name))).body.total, 0)

  const approved = await review(reviewerCookie, submitted.body.submission.id)
  assert.equal(approved.response.status, 200)
  assert.equal(approved.body.submission.status, 'approved')

  const after = await call('/api/items?q=' + encodeURIComponent(name))
  assert.equal(after.body.total, 1)
  assert.equal(after.body.items[0].feedbackCount, 2)
  assert.equal((await call('/api/items?q=' + encodeURIComponent(`${name} 投稿人`))).body.total, 1)

  const variantName = name.replace(/[（）]/g, ' ')
  const dupSub = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: variantName, category: 'food', district: '福田区', address: '测试路 1 号', scope: 'branch' },
    recommendation: { extra: '重复店测试', notes: ['应被判重'] },
  })
  const dupReview = await review(reviewerCookie, dupSub.body.submission.id)
  assert.equal(dupReview.response.status, 409)
  assert.equal(dupReview.body.error.code, 'duplicate_shop')
})

test('reviewers and admins can both review their own submissions (upstream d038e1e rule)', async () => {
  const reviewerName = `审核员自投${Date.now()}`
  const reviewerSubmitted = await createSubmission(reviewerCookie, 'new_shop', {
    shop: { name: reviewerName, category: 'food', district: '南山区', address: '审核员路 1 号', scope: 'branch' },
    recommendation: { extra: '审核员测试菜', notes: ['自审测试'] },
  })
  assert.equal(reviewerSubmitted.response.status, 201)
  const approvedByReviewer = await review(reviewerCookie, reviewerSubmitted.body.submission.id)
  assert.equal(approvedByReviewer.response.status, 200)
  assert.equal(approvedByReviewer.body.submission.status, 'approved')

  const adminName = `管理员自投${Date.now()}`
  const adminSubmitted = await createSubmission(adminCookie, 'new_shop', {
    shop: { name: adminName, category: 'food', district: '南山区', address: '管理员路 1 号', scope: 'branch' },
    recommendation: { extra: '管理员测试菜', notes: ['自审测试'] },
  })
  assert.equal(adminSubmitted.response.status, 201)
  const approved = await review(adminCookie, adminSubmitted.body.submission.id)
  assert.equal(approved.response.status, 200)
  assert.equal(approved.body.submission.status, 'approved')
})

test('recommendation and report submissions join canonical shop and validate targetKind', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.shopName))
  const shopId = found.body.items[0].id
  const before = await call(`/api/items/${encodeURIComponent(shopId)}`)

  const recSubmitted = await createSubmission(memberCookie, 'recommendation', {
    shopId,
    extra: '测试新推荐菜',
    notes: ['这是一条测试的新推荐'],
  })
  assert.equal(recSubmitted.response.status, 201)
  const recApproved = await review(reviewerCookie, recSubmitted.body.submission.id)
  assert.equal(recApproved.response.status, 200)

  const after = await call(`/api/items/${encodeURIComponent(shopId)}`)
  assert.equal(after.body.recommendations.length, before.body.recommendations.length + 1)
  assert.ok(after.body.recommendations.some((rec) => rec.recommender === '投稿人'))

  const badTargetKind = await createSubmission(memberCookie, 'report', {
    targetKind: 'planet',
    shopId,
    feedback: '无效类型',
  })
  assert.equal(badTargetKind.response.status, 400)

  const reportSubmitted = await createSubmission(memberCookie, 'report', {
    targetKind: 'shop',
    shopId,
    avoidDishes: '测试避雷菜',
    feedback: `这是一条测试避雷说明${Date.now()}`,
  })
  assert.equal(reportSubmitted.response.status, 201)
  assert.equal((await review(reviewerCookie, reportSubmitted.body.submission.id)).response.status, 200)

  const warnings = await call('/api/warnings?q=' + encodeURIComponent('这是一条测试避雷说明'))
  assert.equal(warnings.response.status, 200)
  assert.equal(warnings.body.totalReports, 1)
  assert.equal(warnings.body.groups[0].shopId, shopId)
})

test('shop text reviews support login-only create/edit/withdraw and admin hide/unhide', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.shopName))
  const shopId = found.body.items[0].id

  assert.equal((await call(`/api/shops/${encodeURIComponent(shopId)}/review`, {
    method: 'POST',
    body: { content: '未登录不能写文字评价' },
  })).response.status, 401)

  const created = await call(`/api/shops/${encodeURIComponent(shopId)}/review`, {
    method: 'POST',
    cookie: memberCookie,
    body: { content: '第一次文字评价，分量足。' },
  })
  assert.equal(created.response.status, 200)
  const reviewId = created.body.review.id
  assert.equal(created.body.review.status, 'visible')

  const detail1 = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  assert.equal(detail1.body.myReview.id, reviewId)
  assert.ok(detail1.body.reviews.some((r) => r.id === reviewId))

  const edited = await call(`/api/shops/${encodeURIComponent(shopId)}/review`, {
    method: 'POST',
    cookie: memberCookie,
    body: { content: '二刷补充评价，汤头更香。' },
  })
  assert.equal(edited.response.status, 200)
  assert.equal(edited.body.review.id, reviewId)
  assert.equal(edited.body.review.content, '二刷补充评价，汤头更香。')

  assert.equal((await call('/api/admin/reviews', { cookie: memberCookie })).response.status, 403)
  const adminList = await call('/api/admin/reviews', { cookie: adminCookie })
  assert.equal(adminList.response.status, 200)
  assert.ok(adminList.body.reviews.some((r) => r.id === reviewId))

  const hidden = await call(`/api/admin/reviews/${encodeURIComponent(reviewId)}/visibility`, {
    method: 'POST',
    cookie: adminCookie,
    body: { hidden: true },
  })
  assert.equal(hidden.response.status, 200)
  assert.equal(hidden.body.review.status, 'hidden')
  const detailHidden = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  assert.ok(!detailHidden.body.reviews.some((r) => r.id === reviewId))
  assert.equal(detailHidden.body.myReview.status, 'hidden')

  const unhidden = await call(`/api/admin/reviews/${encodeURIComponent(reviewId)}/visibility`, {
    method: 'POST',
    cookie: adminCookie,
    body: { hidden: false },
  })
  assert.equal(unhidden.response.status, 200)
  assert.equal(unhidden.body.review.status, 'visible')

  const withdrawn = await call(`/api/shops/${encodeURIComponent(shopId)}/review/withdraw`, {
    method: 'POST',
    cookie: memberCookie,
    body: {},
  })
  assert.equal(withdrawn.response.status, 200)
  assert.equal(withdrawn.body.withdrawn, true)
  const detailAfter = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  assert.equal(detailAfter.body.myReview, null)
})

test('logged-in users AND signed guests can vote per recommendation and check in, with HMAC verification, per-IP rate limiting (429), and SQLite cache invalidation', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.shopName), { cookie: memberCookie })
  const shopId = found.body.items[0].id
  const before = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  const recId = before.body.recommendations[0].id
  const statsBefore = await call('/api/stats')

  const vote = (value, cookie = memberCookie, headers = {}, csrf = true) => call(`/api/recommendations/${encodeURIComponent(recId)}/vote`, {
    method: 'POST',
    cookie,
    csrf,
    headers,
    body: { value },
  })
  const checkin = (cookie = memberCookie, headers = {}, csrf = true) => call(`/api/shops/${encodeURIComponent(shopId)}/checkin`, {
    method: 'POST',
    cookie,
    csrf,
    headers,
  })

  // Old shop-level /vote endpoint stays 404 (upstream invariant).
  const oldShopVote = await call(`/api/shops/${encodeURIComponent(shopId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value: 1 },
  })
  assert.equal(oldShopVote.response.status, 404)

  // Missing CSRF is rejected even for guests.
  assert.equal((await vote(1, null, {}, false)).response.status, 403)
  assert.equal((await checkin(null, {}, false)).response.status, 403)

  // Logged-in user votes 1 -> stats read cache invalidates via PRAGMA data_version!
  const positive = await vote(1)
  assert.equal(positive.response.status, 200)
  assert.equal(positive.body.recommendationId, recId)
  assert.equal(positive.body.value, 1)
  assert.equal(positive.body.siteLikes, 1)
  assert.equal(positive.body.shopSiteLikes, 1)
  const statsAfter = await call('/api/stats')
  assert.equal(statsAfter.body.totals.siteLikes, statsBefore.body.totals.siteLikes + 1)

  // Logged-in check-in toggles on.
  const memberCheckin = await checkin(memberCookie)
  assert.equal(memberCheckin.response.status, 200)
  assert.equal(memberCheckin.body.checkedIn, true)
  assert.equal(memberCheckin.body.siteCheckins, 1)

  // Anonymous guest (IP 198.51.100.10): votes 1 -> receives HMAC-signed v1.<id>.<sig> HttpOnly cookie!
  const guestIpHeaders = { 'x-forwarded-for': '198.51.100.10' }
  const guestVote1 = await vote(1, null, guestIpHeaders)
  assert.equal(guestVote1.response.status, 200)
  assert.equal(guestVote1.body.value, 1)
  assert.equal(guestVote1.body.siteLikes, 2)
  const guestCookie = cookieNamed(guestVote1.response, 'szms_guest')
  assert.match(guestCookie, /^szms_guest=v1\.[A-Za-z0-9_-]{32,64}\.[A-Za-z0-9_-]{43}$/)

  // DB stores ONLY SHA-256 hash in guest_recommendation_votes, never raw cookie value.
  const db = new DatabaseSync(dbPath, { readOnly: true })
  const hashes = db.prepare('SELECT guest_hash FROM guest_recommendation_votes').all().map((r) => r.guest_hash)
  assert.equal(hashes.length, 1)
  assert.match(hashes[0], /^[0-9a-f]{64}$/)
  assert.ok(!guestCookie.includes(hashes[0]))
  db.close()

  // Guest check-in with same signed cookie reuses identity (no new Set-Cookie) and increments siteCheckins to 2.
  const guestCheckin = await checkin(guestCookie, guestIpHeaders)
  assert.equal(guestCheckin.response.status, 200)
  assert.equal(guestCheckin.body.checkedIn, true)
  assert.equal(guestCheckin.body.siteCheckins, 2)
  assert.equal(guestCheckin.response.headers.get('set-cookie'), null)

  // GET /api/items/:id reflects guest's own myVote & checkedIn, while tampered cookie is rejected (myVote=0, checkedIn=false).
  const guestDetail = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: guestCookie })
  assert.equal(guestDetail.body.recommendations.find((r) => r.id === recId).myVote, 1)
  assert.equal(guestDetail.body.item.checkedIn, true)
  assert.equal(guestDetail.body.item.siteCheckins, 2)

  // Mutating BOTH significant signature bits (first char) AND trailing unused padding bits (last char) MUST be rejected!
  const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const [, rawPart, sigPart] = guestCookie.slice('szms_guest='.length).split('.')
  const firstMutated = `szms_guest=v1.${rawPart}.${B64URL[(B64URL.indexOf(sigPart[0]) + 1) % 64]}${sigPart.slice(1)}`
  const lastIdx = B64URL.indexOf(sigPart.at(-1))
  const paddingBitMutated = `szms_guest=v1.${rawPart}.${sigPart.slice(0, -1)}${B64URL[lastIdx ^ 1]}`
  for (const forged of [firstMutated, paddingBitMutated]) {
    const tamperedDetail = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: forged })
    assert.equal(tamperedDetail.body.recommendations.find((r) => r.id === recId).myVote, 0)
    assert.equal(tamperedDetail.body.item.checkedIn, false)
  }

  // P1-1 anti-abuse: cookie-less flood from a single IP hits 429 rate_limited (mintLimit=2) with Retry-After!
  const floodHeaders = { 'x-forwarded-for': '198.51.100.99' }
  const f1 = await vote(1, null, floodHeaders)
  assert.equal(f1.response.status, 200)
  const f2 = await vote(1, null, floodHeaders)
  assert.equal(f2.response.status, 200)
  const f3 = await vote(1, null, floodHeaders)
  assert.equal(f3.response.status, 429)
  assert.equal(f3.body.error.code, 'rate_limited')
  assert.ok(Number(f3.response.headers.get('retry-after')) >= 1)

  // P1-2a anti-bypass on Node/VPS: rotating spoofed CF-Connecting-IP headers MUST NOT bypass rate limit!
  const spoofCf1 = await vote(1, null, { 'cf-connecting-ip': '10.0.1.1' })
  assert.equal(spoofCf1.response.status, 200)
  const spoofCf2 = await vote(1, null, { 'cf-connecting-ip': '10.0.2.1' })
  assert.equal(spoofCf2.response.status, 200)
  const spoofCf3 = await vote(1, null, { 'cf-connecting-ip': '10.0.3.1' })
  assert.equal(spoofCf3.response.status, 429)

  // P1-2a anti-bypass: rotating spoofed leftmost X-Forwarded-For with same proxy-appended rightmost IP MUST NOT bypass!
  const spoofXff1 = await vote(1, null, { 'x-forwarded-for': '203.0.113.1, 198.51.100.88' })
  assert.equal(spoofXff1.response.status, 200)
  const spoofXff2 = await vote(1, null, { 'x-forwarded-for': '203.0.113.2, 198.51.100.88' })
  assert.equal(spoofXff2.response.status, 200)
  const spoofXff3 = await vote(1, null, { 'x-forwarded-for': '203.0.113.3, 198.51.100.88' })
  assert.equal(spoofXff3.response.status, 429)

  // Clean up test votes & checkins so subsequent tests start clean.
  await vote(1, cookieNamed(spoofXff1.response, 'szms_guest'), { 'x-forwarded-for': '198.51.100.88' })
  await vote(1, cookieNamed(spoofXff2.response, 'szms_guest'), { 'x-forwarded-for': '198.51.100.88' })
  await vote(1, cookieNamed(spoofCf1.response, 'szms_guest'))
  await vote(1, cookieNamed(spoofCf2.response, 'szms_guest'))
  await vote(1, cookieNamed(f1.response, 'szms_guest'), floodHeaders)
  await vote(1, cookieNamed(f2.response, 'szms_guest'), floodHeaders)
  await vote(1, guestCookie, guestIpHeaders)
  await checkin(guestCookie, guestIpHeaders)
  await vote(1, memberCookie)
  await checkin(memberCookie)

  // Invalid vote values (0, true) return 400; blacklist-only shop checkin returns 404 without minting cookie.
  assert.equal((await vote(0)).response.status, 400)
  assert.equal((await vote(true)).response.status, 400)
  const warnings = await call('/api/warnings?q=' + encodeURIComponent(ANCHOR.blackOnlyQuery))
  const blackOnlyShopId = warnings.body.groups[0].shopId
  const blackCheckin = await call(`/api/shops/${encodeURIComponent(blackOnlyShopId)}/checkin`, {
    method: 'POST',
    headers: { 'x-forwarded-for': '198.51.100.77' },
  })
  assert.equal(blackCheckin.response.status, 404)
  assert.equal(blackCheckin.response.headers.get('set-cookie'), null)
})

test('one user can rate several recommendations in the same shop independently', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent(ANCHOR.multiDishOne), { cookie: memberCookie })
  const shop = found.body.items.find((item) => item.name === ANCHOR.multiShopName)
  assert.ok(shop)
  const initial = await call(`/api/items/${encodeURIComponent(shop.id)}`, { cookie: memberCookie })
  const firstRec = initial.body.recommendations.find((row) => row.item === ANCHOR.multiDishOne)
  const secondRec = initial.body.recommendations.find((row) => row.item === ANCHOR.multiDishTwo)
  assert.ok(firstRec && secondRec)

  const vote = (recommendationId, value) => call(`/api/recommendations/${encodeURIComponent(recommendationId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value },
  })

  const v1 = await vote(firstRec.id, -1)
  assert.equal(v1.response.status, 200)
  assert.equal(v1.body.siteDislikes, 1)
  assert.equal(v1.body.shopSiteDislikes, 1)

  const v2 = await vote(secondRec.id, 1)
  assert.equal(v2.response.status, 200)
  assert.equal(v2.body.siteLikes, 1)
  assert.equal(v2.body.shopSiteLikes, 1)
  assert.equal(v2.body.shopSiteDislikes, 1)

  const detail = await call(`/api/items/${encodeURIComponent(shop.id)}`, { cookie: memberCookie })
  assert.equal(detail.body.recommendations.find((r) => r.id === firstRec.id).myVote, -1)
  assert.equal(detail.body.recommendations.find((r) => r.id === secondRec.id).myVote, 1)

  await vote(firstRec.id, -1)
  await vote(secondRec.id, 1)
})

test('wechat oauth supports both channels, rejects HEAD callback without consuming state, unionid linking, and backup login codes', async () => {
  const providers = await call('/api/auth/providers')
  assert.equal(providers.response.status, 200)
  assert.deepEqual(providers.body.wechat, { service_account: true, website_app: true })

  wechatFixtures.set('service-a', { openid: 'openid-a', unionid: 'unionid-a', nickname: '微信甲', avatarUrl: null })
  const startA = await call('/api/auth/wechat/start', { method: 'POST', body: { channel: 'service_account' } })
  assert.equal(startA.response.status, 200)
  const stateA = new URL(startA.body.url).searchParams.get('state')
  const stateCookieA = cookieNamed(startA.response, 'szms_oauth_state')

  // HEAD on OAuth callback must return 405 and NOT consume the state token.
  const headCb = await call(`/api/auth/wechat/callback?code=service-a&state=${encodeURIComponent(stateA)}`, {
    method: 'HEAD',
    cookie: stateCookieA,
    csrf: false,
    redirect: 'manual',
  })
  assert.equal(headCb.response.status, 405)

  const callbackA = await call(`/api/auth/wechat/callback?code=service-a&state=${encodeURIComponent(stateA)}`, {
    cookie: stateCookieA,
    redirect: 'manual',
  })
  assert.equal(callbackA.response.status, 302)
  assert.equal(callbackA.response.headers.get('location'), '/workspace')
  const sessionA = cookieNamed(callbackA.response, 'szms_session')
  const meA = await call('/api/auth/me', { cookie: sessionA })
  assert.equal(meA.body.user.displayName, '微信甲')
  assert.deepEqual(meA.body.user.wechatChannels, ['service_account'])
  assert.equal(meA.body.user.hasLoginCode, false)

  wechatFixtures.set('website-a', { openid: 'openid-a-web', unionid: 'unionid-a', nickname: '微信甲', avatarUrl: null })
  const startB = await call('/api/auth/wechat/start', { method: 'POST', body: { channel: 'website_app' } })
  const stateB = new URL(startB.body.url).searchParams.get('state')
  const callbackB = await call(`/api/auth/wechat/callback?code=website-a&state=${encodeURIComponent(stateB)}`, {
    cookie: cookieNamed(startB.response, 'szms_oauth_state'),
    redirect: 'manual',
  })
  assert.equal(callbackB.response.status, 302)
  const meB = await call('/api/auth/me', { cookie: cookieNamed(callbackB.response, 'szms_session') })
  assert.equal(meB.body.user.id, meA.body.user.id)
  assert.deepEqual(meB.body.user.wechatChannels.sort(), ['service_account', 'website_app'])

  const generated = await call('/api/auth/login-code', { method: 'POST', cookie: sessionA, body: {} })
  assert.equal(generated.response.status, 200)
  assert.ok(generated.body.inviteCode)
  const codeLogin = await call('/api/auth/login', { method: 'POST', body: { code: generated.body.inviteCode } })
  assert.equal(codeLogin.response.status, 200)
  assert.equal(codeLogin.body.user.id, meA.body.user.id)
})

test('admins can change user roles and the last admin is protected', async () => {
  const created = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '角色测试', role: 'member' },
  })
  const userId = created.body.user.id

  const changed = await call(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
    method: 'POST',
    cookie: adminCookie,
    body: { role: 'reviewer' },
  })
  assert.equal(changed.response.status, 200)
  assert.equal(changed.body.user.role, 'reviewer')

  const denied = await call(`/api/admin/users/${encodeURIComponent(userId)}/role`, {
    method: 'POST',
    cookie: reviewerCookie,
    body: { role: 'admin' },
  })
  assert.equal(denied.response.status, 403)

  const adminMe = await call('/api/auth/me', { cookie: adminCookie })
  const lastAdmin = await call(`/api/admin/users/${encodeURIComponent(adminMe.body.user.id)}/role`, {
    method: 'POST',
    cookie: adminCookie,
    body: { role: 'member' },
  })
  assert.equal(lastAdmin.response.status, 409)
})

test('Node catalog cache invalidates immediately on vote/checkin/review/submission/external DB write and never leaks personal state across users', async () => {
  const { DatabaseSync } = await import('node:sqlite')

  // Create a second independent member so we can verify zero cross-user privacy leakage.
  const userBCreated = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '隐私隔离测试B', role: 'member' },
  })
  assert.equal(userBCreated.response.status, 201)
  const loginB = await call('/api/auth/login', { method: 'POST', body: { code: userBCreated.body.inviteCode } })
  const cookieB = cookieNamed(loginB.response, 'szms_session')

  const list = await call('/api/items?pageSize=5')
  const shop = list.body.items[0]
  const recId = shop.recommendations[0].id
  const detailPath = `/api/items/${encodeURIComponent(shop.id)}`

  // Capture initial anonymous ETags and verify 304.
  const anonBefore = await fetch(`${baseUrl}${detailPath}`)
  const etagBefore = anonBefore.headers.get('etag')
  assert.ok(etagBefore)
  assert.equal((await fetch(`${baseUrl}${detailPath}`, { headers: { 'If-None-Match': etagBefore } })).status, 304)

  const statsBefore = await fetch(`${baseUrl}/api/stats`)
  const statsEtagBefore = statsBefore.headers.get('etag')
  const statsBodyBefore = await statsBefore.json()

  // 1) User A votes 1 -> anonymous ETag must immediately change (NOT 304), counts update, and User B/anon see myVote=0.
  const voteRes = await call(`/api/recommendations/${encodeURIComponent(recId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value: 1 },
  })
  assert.equal(voteRes.response.status, 200)

  const anonAfterVote = await fetch(`${baseUrl}${detailPath}`, { headers: { 'If-None-Match': etagBefore } })
  assert.equal(anonAfterVote.status, 200, 'stale ETag must NOT return 304 after vote')
  assert.notEqual(anonAfterVote.headers.get('etag'), etagBefore)
  const anonAfterVoteBody = await anonAfterVote.json()
  assert.equal(anonAfterVoteBody.recommendations.find((r) => r.id === recId).myVote, 0)
  assert.equal(anonAfterVoteBody.recommendations.find((r) => r.id === recId).siteLikes, 1)

  const statsAfterVote = await fetch(`${baseUrl}/api/stats`, { headers: { 'If-None-Match': statsEtagBefore } })
  assert.equal(statsAfterVote.status, 200)
  assert.equal((await statsAfterVote.json()).totals.siteLikes, statsBodyBefore.totals.siteLikes + 1)

  // Personal views return private, no-store and isolated per-user state.
  const userADetail = await call(detailPath, { cookie: memberCookie })
  assert.equal(userADetail.response.headers.get('cache-control'), 'private, no-store')
  assert.equal(userADetail.body.recommendations.find((r) => r.id === recId).myVote, 1)

  const userBDetail = await call(detailPath, { cookie: cookieB })
  assert.equal(userBDetail.response.headers.get('cache-control'), 'private, no-store')
  assert.equal(userBDetail.body.recommendations.find((r) => r.id === recId).myVote, 0)

  // 2) User A saves a review -> public reviews immediately update; myReview is visible ONLY to User A.
  const reviewRes = await call(`/api/shops/${encodeURIComponent(shop.id)}/review`, {
    method: 'POST',
    cookie: memberCookie,
    body: { content: '实时失效验证评价' },
  })
  assert.equal(reviewRes.response.status, 200)

  const anonWithReview = await call(detailPath)
  assert.equal(anonWithReview.body.myReview, null)
  assert.ok(anonWithReview.body.reviews.some((r) => r.content === '实时失效验证评价'))

  const userAWithReview = await call(detailPath, { cookie: memberCookie })
  assert.equal(userAWithReview.body.myReview?.content, '实时失效验证评价')
  const userBWithReview = await call(detailPath, { cookie: cookieB })
  assert.equal(userBWithReview.body.myReview, null)

  // Clean up vote & review and verify immediate invalidation back.
  await call(`/api/recommendations/${encodeURIComponent(recId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value: 1 },
  })
  await call(`/api/shops/${encodeURIComponent(shop.id)}/review/withdraw`, {
    method: 'POST',
    cookie: memberCookie,
    body: {},
  })
  const anonAfterWithdraw = await call(detailPath)
  assert.equal(anonAfterWithdraw.body.reviews.some((r) => r.content === '实时失效验证评价'), false)

  // 3) External out-of-process DB write (simulating `pnpm sync:db`) invalidates via PRAGMA data_version immediately.
  const tipsBefore = await fetch(`${baseUrl}/api/tips`)
  const tipsEtagBefore = tipsBefore.headers.get('etag')
  const externalDb = new DatabaseSync(dbPath)
  try {
    externalDb.prepare(`
      INSERT INTO tips(id, source_row, method, name, icon, example, description, raw)
      VALUES ('tip-external-sync-test', 999, '测试', '外部同步即时生效测试', '', '', '外部写入校验', 'null')
    `).run()
  } finally {
    externalDb.close()
  }
  const tipsAfter = await fetch(`${baseUrl}/api/tips`, { headers: { 'If-None-Match': tipsEtagBefore } })
  assert.equal(tipsAfter.status, 200, 'external SQLite write must immediately invalidate ETag/cache')
  assert.notEqual(tipsAfter.headers.get('etag'), tipsEtagBefore)
  const tipsAfterBody = await tipsAfter.json()
  assert.ok(tipsAfterBody.tips.some((t) => t.id === 'tip-external-sync-test'))
})

test('Xiaoheihe miniapp auth: login (auto-create, repeat, invite-code bind, error mapping), bind, Bearer auth, X-SZMS-Guest, and X-SZMS-Client', async () => {
  // 1) /api/auth/providers reports heybox.enabled = true.
  const providers = await call('/api/auth/providers')
  assert.equal(providers.response.status, 200)
  assert.deepEqual(providers.body.heybox, { enabled: true })

  // 2) Auto-create new member user with profile scope.
  heyboxFixtures.set('hb-code-auto-1', {
    appUserId: 'hb-uid-auto-1',
    nickname: '盒友吃货一号',
    avatar: 'https://cdn.xiaoheihe.cn/avatar1.png',
    scope: 'openid profile',
  })
  const autoLogin = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-code-auto-1' },
  })
  assert.equal(autoLogin.response.status, 200)
  assert.equal(autoLogin.response.headers.get('cache-control'), 'no-store')
  assert.equal(autoLogin.body.ok, true)
  assert.ok(typeof autoLogin.body.token === 'string' && autoLogin.body.token.length >= 20)
  assert.equal(autoLogin.body.autoCreated, true)
  assert.equal(autoLogin.body.boundAccount, false)
  assert.equal(autoLogin.body.user.displayName, '盒友吃货一号')
  assert.equal(autoLogin.body.user.role, 'member')
  assert.equal(autoLogin.body.user.heyboxBound, true)

  // Auto-create without profile scope falls back to '小黑盒食客' and drops nickname/avatar.
  heyboxFixtures.set('hb-code-openid-only', {
    appUserId: 'hb-uid-openid-only',
    nickname: '不应读取的昵称',
    avatar: 'https://cdn.xiaoheihe.cn/should-not-store.png',
    scope: 'openid',
  })
  const openidOnlyLogin = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-code-openid-only' },
  })
  assert.equal(openidOnlyLogin.response.status, 200)
  assert.equal(openidOnlyLogin.body.autoCreated, true)
  assert.equal(openidOnlyLogin.body.user.displayName, '小黑盒食客')
  assert.equal(openidOnlyLogin.body.user.heyboxBound, true)

  // 3) Repeat login for same app_user_id reuses user and updates nickname/avatar.
  heyboxFixtures.set('hb-code-auto-1-repeat', {
    appUserId: 'hb-uid-auto-1',
    nickname: '盒友吃货一号改名',
    avatar: 'https://cdn.xiaoheihe.cn/avatar1-v2.png',
    scope: 'openid profile',
  })
  const repeatLogin = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-code-auto-1-repeat' },
  })
  assert.equal(repeatLogin.response.status, 200)
  assert.equal(repeatLogin.body.ok, true)
  assert.equal(repeatLogin.body.autoCreated, false)
  assert.equal(repeatLogin.body.boundAccount, false)
  assert.equal(repeatLogin.body.user.id, autoLogin.body.user.id)
  const storedIdentity = new DatabaseSync(dbPath, { readOnly: true })
  try {
    const row = storedIdentity.prepare("SELECT nickname, avatar_url, last_login_at FROM auth_identities WHERE provider = 'heybox' AND openid = 'hb-uid-auto-1'").get()
    assert.equal(row.nickname, '盒友吃货一号改名')
    assert.equal(row.avatar_url, 'https://cdn.xiaoheihe.cn/avatar1-v2.png')
    assert.ok(row.last_login_at)
  } finally {
    storedIdentity.close()
  }

  // 4) Invite-code bind via POST /api/auth/heybox/login { code, inviteCode }.
  const preCreated = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '预设盒友审核员', role: 'reviewer' },
  })
  assert.equal(preCreated.response.status, 201)
  heyboxFixtures.set('hb-code-invite-bind', {
    appUserId: 'hb-uid-reviewer-1',
    nickname: '小黑盒审核员',
    avatar: null,
    scope: 'openid profile',
  })
  const boundLogin = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-code-invite-bind', inviteCode: preCreated.body.inviteCode },
  })
  assert.equal(boundLogin.response.status, 200)
  assert.equal(boundLogin.body.ok, true)
  assert.equal(boundLogin.body.boundAccount, true)
  assert.equal(boundLogin.body.autoCreated, false)
  assert.equal(boundLogin.body.user.id, preCreated.body.user.id)
  assert.equal(boundLogin.body.user.role, 'reviewer')
  assert.equal(boundLogin.body.user.heyboxBound, true)
  const reviewerBearer = boundLogin.body.token

  // Trying to bind a different heybox account to the same already-bound invite code returns 409.
  heyboxFixtures.set('hb-code-invite-conflict', {
    appUserId: 'hb-uid-other-999',
    nickname: '冲突盒友',
    avatar: null,
    scope: 'openid profile',
  })
  const inviteConflict = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-code-invite-conflict', inviteCode: preCreated.body.inviteCode },
  })
  assert.equal(inviteConflict.response.status, 409)
  assert.equal(inviteConflict.body.error.code, 'heybox_already_bound')

  // Already-bound Heybox identity passing a DIFFERENT user's inviteCode must return 409 (never silently ignore).
  const otherPreCreated = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '另一预设账号', role: 'member' },
  })
  const existingWithOtherInvite = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-code-invite-bind', inviteCode: otherPreCreated.body.inviteCode },
  })
  assert.equal(existingWithOtherInvite.response.status, 409)
  assert.equal(existingWithOtherInvite.body.error.code, 'heybox_account_in_use')

  // Already-bound Heybox identity passing an invalid inviteCode returns 401 invalid_invite.
  const existingWithBadInvite = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-code-invite-bind', inviteCode: 'szms-not-a-real-invite' },
  })
  assert.equal(existingWithBadInvite.response.status, 401)
  assert.equal(existingWithBadInvite.body.error.code, 'invalid_invite')

  // Cross-provider: a user who already bound Heybox can still claim WeChat via invite code without 409!
  wechatFixtures.set('wx-after-hb', { openid: 'wx-open-after-hb', unionid: 'wx-union-after-hb', nickname: '双绑盒友', avatarUrl: null })
  const wxStart = await call('/api/auth/wechat/start', {
    method: 'POST',
    body: { channel: 'service_account', inviteCode: preCreated.body.inviteCode },
  })
  assert.equal(wxStart.response.status, 200)
  const wxState = new URL(wxStart.body.url).searchParams.get('state')
  const wxCb = await call(`/api/auth/wechat/callback?code=wx-after-hb&state=${encodeURIComponent(wxState)}`, {
    cookie: cookieNamed(wxStart.response, 'szms_oauth_state'),
    redirect: 'manual',
  })
  assert.equal(wxCb.response.status, 302)
  assert.equal(wxCb.response.headers.get('location'), '/workspace')
  const dualMe = await call('/api/auth/me', { cookie: cookieNamed(wxCb.response, 'szms_session') })
  assert.equal(dualMe.body.user.id, preCreated.body.user.id)
  assert.equal(dualMe.body.user.heyboxBound, true)
  assert.deepEqual(dualMe.body.user.wechatChannels, ['service_account'])

  // 5) Error mapping without leaking error_description.
  const invalidGrant = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'non-existent-code' },
  })
  assert.equal(invalidGrant.response.status, 401)
  assert.equal(invalidGrant.body.error.code, 'heybox_login_required')
  assert.ok(!JSON.stringify(invalidGrant.body).includes('SECRET_UPSTREAM_GRANT_DETAIL'))

  heyboxFixtures.set('hb-err-client', {
    tokenError: {
      status: 401,
      body: { error: 'invalid_client', error_description: 'LEAKED_SECRET_CLIENT_INFO' },
    },
  })
  const invalidClient = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-err-client' },
  })
  assert.equal(invalidClient.response.status, 503)
  assert.equal(invalidClient.body.error.code, 'heybox_config_error')
  assert.ok(!JSON.stringify(invalidClient.body).includes('LEAKED_SECRET_CLIENT_INFO'))

  heyboxFixtures.set('hb-err-token', {
    userError: {
      status: 401,
      body: { error: 'invalid_token', error_description: 'LEAKED_TOKEN_DESC' },
    },
  })
  const invalidToken = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-err-token' },
  })
  assert.equal(invalidToken.response.status, 401)
  assert.equal(invalidToken.body.error.code, 'heybox_login_required')
  assert.ok(!JSON.stringify(invalidToken.body).includes('LEAKED_TOKEN_DESC'))

  heyboxFixtures.set('hb-err-rate', {
    tokenError: {
      status: 429,
      body: { error: 'rate_limited', error_description: 'LEAKED_RATE_DESC' },
    },
  })
  const rateLimited = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-err-rate' },
  })
  assert.equal(rateLimited.response.status, 429)
  assert.equal(rateLimited.body.error.code, 'rate_limited')

  heyboxFixtures.set('hb-err-500', {
    tokenError: {
      status: 500,
      body: { error: 'server_error', error_description: 'LEAKED_500_DESC' },
    },
  })
  const upstream502 = await call('/api/auth/heybox/login', {
    method: 'POST',
    body: { code: 'hb-err-500' },
  })
  assert.equal(upstream502.response.status, 502)
  assert.equal(upstream502.body.error.code, 'heybox_upstream_error')

  // 6) POST /api/auth/heybox/bind: success + conflicts.
  const bindUserA = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '绑定测试甲', role: 'member' },
  })
  const bindUserB = await call('/api/admin/users', {
    method: 'POST',
    cookie: adminCookie,
    body: { displayName: '绑定测试乙', role: 'member' },
  })
  const loginAWeb = await call('/api/auth/login', {
    method: 'POST',
    body: { code: bindUserA.body.inviteCode },
  })
  assert.equal(loginAWeb.response.status, 200)
  assert.equal('token' in loginAWeb.body, false, 'Web login must NOT expose raw session token')
  assert.equal(loginAWeb.body.user.heyboxBound, false)

  // Invite code login WITH X-SZMS-Client: heybox-miniapp DOES return { ok: true, user, token }.
  const loginAMiniapp = await call('/api/auth/login', {
    method: 'POST',
    body: { code: bindUserA.body.inviteCode },
    headers: { 'x-szms-client': 'heybox-miniapp' },
  })
  assert.equal(loginAMiniapp.response.status, 200)
  assert.equal(loginAMiniapp.response.headers.get('cache-control'), 'no-store')
  assert.equal(loginAMiniapp.body.ok, true)
  assert.ok(typeof loginAMiniapp.body.token === 'string' && loginAMiniapp.body.token.length >= 20)
  assert.equal(loginAMiniapp.body.user.id, bindUserA.body.user.id)
  const bearerA = loginAMiniapp.body.token

  const loginBMiniapp = await call('/api/auth/login', {
    method: 'POST',
    body: { code: bindUserB.body.inviteCode },
    headers: { 'x-szms-client': 'heybox-miniapp' },
  })
  const bearerB = loginBMiniapp.body.token

  heyboxFixtures.set('hb-bind-1', {
    appUserId: 'hb-uid-bind-1',
    nickname: '绑定盒友甲',
    avatar: 'https://cdn.xiaoheihe.cn/bind1.png',
    scope: 'openid profile',
  })
  const bindOk = await call('/api/auth/heybox/bind', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerA}` },
    body: { code: 'hb-bind-1' },
  })
  assert.equal(bindOk.response.status, 200)
  assert.equal(bindOk.body.ok, true)
  assert.equal(bindOk.body.user.heyboxBound, true)

  // User B trying to bind the same heybox identity -> 409 heybox_account_in_use.
  const bindConflictOtherUser = await call('/api/auth/heybox/bind', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerB}` },
    body: { code: 'hb-bind-1' },
  })
  assert.equal(bindConflictOtherUser.response.status, 409)
  assert.equal(bindConflictOtherUser.body.error.code, 'heybox_account_in_use')

  // User A trying to bind a DIFFERENT heybox identity -> 409 heybox_already_bound.
  heyboxFixtures.set('hb-bind-2', {
    appUserId: 'hb-uid-bind-2',
    nickname: '第二个盒友',
    avatar: null,
    scope: 'openid profile',
  })
  const bindConflictSameUser = await call('/api/auth/heybox/bind', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerA}` },
    body: { code: 'hb-bind-2' },
  })
  assert.equal(bindConflictSameUser.response.status, 409)
  assert.equal(bindConflictSameUser.body.error.code, 'heybox_already_bound')

  // 7) Bearer token auth across /api/auth/me, /api/shops/:id/review, /api/submissions, /api/submissions/:id/review, and /api/auth/logout.
  const meBearer = await call('/api/auth/me', { headers: { authorization: `Bearer ${bearerA}` } })
  assert.equal(meBearer.response.status, 200)
  assert.equal(meBearer.body.user.id, bindUserA.body.user.id)
  assert.equal(meBearer.body.user.heyboxBound, true)

  const shopList = await call(`/api/items?q=${encodeURIComponent(ANCHOR.shopName)}`)
  const shop = shopList.body.items.find((item) => item.name === ANCHOR.shopName)
  assert.ok(shop)
  const detail = await call(`/api/items/${encodeURIComponent(shop.id)}`)
  const recId = detail.body.recommendations[0].id

  const bearerReview = await call(`/api/shops/${encodeURIComponent(shop.id)}/review`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerA}` },
    body: { content: '小黑盒 Bearer 文字评价' },
  })
  assert.equal(bearerReview.response.status, 200)
  assert.equal(bearerReview.body.review.content, '小黑盒 Bearer 文字评价')

  // GET /api/items/:id with Bearer bypasses public fast-path and exposes myReview!
  const detailWithBearer = await call(`/api/items/${encodeURIComponent(shop.id)}`, {
    headers: { authorization: `Bearer ${bearerA}` },
  })
  assert.equal(detailWithBearer.response.status, 200)
  assert.equal(detailWithBearer.response.headers.get('cache-control'), 'private, no-store')
  assert.equal(detailWithBearer.body.myReview?.content, '小黑盒 Bearer 文字评价')

  // Clean up review via Bearer.
  await call(`/api/shops/${encodeURIComponent(shop.id)}/review/withdraw`, {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerA}` },
    body: {},
  })

  // Submit & review via Bearer tokens.
  const bearerSub = await call('/api/submissions', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerA}` },
    body: {
      kind: 'recommendation',
      payload: { shopId: shop.id, dishes: '小黑盒推荐特色菜', notes: ['Bearer 投稿测试'] },
    },
  })
  assert.equal(bearerSub.response.status, 201)
  const subId = bearerSub.body.submission.id

  const bearerReviewSub = await call(`/api/submissions/${encodeURIComponent(subId)}/review`, {
    method: 'POST',
    headers: { authorization: `Bearer ${reviewerBearer}` },
    body: { decision: 'reject', note: '测试拒绝即可' },
  })
  assert.equal(bearerReviewSub.response.status, 200)
  assert.equal(bearerReviewSub.body.submission.status, 'rejected')

  // Logout via Bearer revokes ONLY that Bearer session token.
  const logoutBearer = await call('/api/auth/logout', {
    method: 'POST',
    headers: { authorization: `Bearer ${bearerA}` },
  })
  assert.equal(logoutBearer.response.status, 200)
  assert.equal((await call('/api/auth/me', { headers: { authorization: `Bearer ${bearerA}` } })).body.user, null)

  // 8) X-SZMS-Guest header + X-SZMS-Client: heybox-miniapp guestToken return on vote & checkin.
  const miniappIp = { 'x-forwarded-for': '198.51.100.77', 'x-szms-client': 'heybox-miniapp' }
  const guestVote = await call(`/api/recommendations/${encodeURIComponent(recId)}/vote`, {
    method: 'POST',
    headers: miniappIp,
    body: { value: 1 },
  })
  assert.equal(guestVote.response.status, 200)
  assert.equal(guestVote.body.value, 1)
  assert.match(guestVote.body.guestToken ?? '', /^v1\.[A-Za-z0-9_-]{32,64}\.[A-Za-z0-9_-]{43}$/)
  const guestToken = guestVote.body.guestToken

  // Checkin using X-SZMS-Guest header reuses same guest identity and returns guestToken.
  const guestCheckin = await call(`/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
    method: 'POST',
    headers: { ...miniappIp, 'x-szms-guest': guestToken },
    body: {},
  })
  assert.equal(guestCheckin.response.status, 200)
  assert.equal(guestCheckin.body.checkedIn, true)
  assert.equal(guestCheckin.body.guestToken, guestToken)

  // GET /api/items/:id with X-SZMS-Guest reflects guest's myVote & checkedIn.
  const detailWithGuest = await call(`/api/items/${encodeURIComponent(shop.id)}`, {
    headers: { 'x-szms-guest': guestToken },
  })
  assert.equal(detailWithGuest.body.item.checkedIn, true)
  assert.equal(detailWithGuest.body.recommendations.find((r) => r.id === recId).myVote, 1)

  // Clean up guest vote & checkin via X-SZMS-Guest; verify web call WITHOUT X-SZMS-Client omits guestToken.
  const webToggleOff = await call(`/api/recommendations/${encodeURIComponent(recId)}/vote`, {
    method: 'POST',
    headers: { 'x-forwarded-for': '198.51.100.77', 'x-szms-guest': guestToken },
    body: { value: 1 },
  })
  assert.equal(webToggleOff.response.status, 200)
  assert.equal(webToggleOff.body.value, 0)
  assert.equal('guestToken' in webToggleOff.body, false, 'Web vote response must NOT include guestToken')
  await call(`/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
    method: 'POST',
    headers: { 'x-forwarded-for': '198.51.100.77', 'x-szms-guest': guestToken },
    body: {},
  })

  // 9) Disabled Heybox config returns enabled: false and 503 heybox_not_configured.
  const disabledServer = createServer({
    dbPath,
    frontendDir,
    heyboxClient: createHeyboxClient({}),
    guestSecret: 'test-disabled-hb-secret',
  })
  await new Promise((resolve, reject) => {
    disabledServer.once('error', reject)
    disabledServer.listen(0, '127.0.0.1', resolve)
  })
  try {
    const disabledBase = `http://127.0.0.1:${disabledServer.address().port}`
    const dp = await (await fetch(`${disabledBase}/api/auth/providers`)).json()
    assert.deepEqual(dp.heybox, { enabled: false })
    const dl = await fetch(`${disabledBase}/api/auth/heybox/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-szms-csrf': '1' },
      body: JSON.stringify({ code: 'any' }),
    })
    assert.equal(dl.status, 503)
    assert.equal((await dl.json()).error.code, 'heybox_not_configured')
  } finally {
    disabledServer.closeAllConnections?.()
    await new Promise((resolve) => disabledServer.close(resolve))
  }
})

