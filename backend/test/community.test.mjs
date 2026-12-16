import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { createCommunityStore } from '../src/community.mjs'
import { createServer } from '../src/server.mjs'

const sourcePath = fileURLToPath(new URL('../../database/source/sheet-data.json', import.meta.url))
const frontendDir = fileURLToPath(new URL('../../frontend', import.meta.url))

let server
let baseUrl
let tmpDir
let adminCode
let reviewerCode
let memberCode
let adminCookie
let reviewerCookie
let memberCookie

before(async () => {
  tmpDir = mkdtempSync(join(tmpdir(), 'szms-community-'))
  const dbPath = join(tmpDir, 'test.sqlite')
  buildV2Database({ sourcePath, dbPath })

  const store = createCommunityStore(dbPath)
  try {
    const admin = store.createUserWithCode({ displayName: '管理员', role: 'admin', label: '测试管理员' })
    const reviewer = store.createUserWithCode({ displayName: '审核员', role: 'reviewer', label: '测试审核员' })
    const member = store.createUserWithCode({ displayName: '投稿人', role: 'member', label: '测试成员' })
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

  server = createServer({ dbPath, frontendDir })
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

async function call(path, { method = 'GET', body, cookie, csrf = method !== 'GET' } = {}) {
  const headers = {}
  if (cookie) headers.cookie = cookie
  if (body !== undefined) headers['content-type'] = 'application/json'
  if (csrf) headers['x-szms-csrf'] = '1'
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') ?? ''
  const parsed = type.includes('application/json') ? await response.json() : await response.text()
  return { response, body: parsed }
}

function cookieFrom(response) {
  const values = response.headers.getSetCookie?.() ?? [response.headers.get('set-cookie')]
  return values.filter(Boolean).map((value) => value.split(';')[0]).join('; ')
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

test('invite-code login, me and logout', async () => {
  const anonymous = await call('/api/auth/me')
  assert.equal(anonymous.response.status, 200)
  assert.equal(anonymous.body.user, null)

  const me = await call('/api/auth/me', { cookie: adminCookie })
  assert.equal(me.body.user.displayName, '管理员')
  assert.equal(me.body.user.role, 'admin')

  const bad = await call('/api/auth/login', { method: 'POST', body: { code: 'not-a-code' } })
  assert.equal(bad.response.status, 401)

  const noCsrf = await call('/api/auth/login', { method: 'POST', body: { code: adminCode }, csrf: false })
  assert.equal(noCsrf.response.status, 403)

  const loggedOut = await call('/api/auth/logout', { method: 'POST', cookie: memberCookie })
  assert.equal(loggedOut.response.status, 200)
  const afterLogout = await call('/api/auth/me', { cookie: memberCookie })
  assert.equal(afterLogout.body.user, null)
  memberCookie = await login(memberCode)
})

test('admin-only user and invite-code creation', async () => {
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

  const users = await call('/api/admin/users', { cookie: adminCookie })
  assert.equal(users.response.status, 200)
  assert.ok(users.body.users.some((user) => user.displayName === '管理员'))
  assert.ok(users.body.users.every((user) => !('code' in user)))
})

test('shop options only contain normal recommendation shops', async () => {
  const options = await call('/api/shop-options')
  assert.equal(options.response.status, 200)
  assert.equal(options.body.shops.length, 264)
  assert.ok(options.body.shops.some((shop) => shop.name === '潮汕食代168'))
  assert.ok(!options.body.shops.some((shop) => shop.name === '阿文螺蛳粉（宝安坪洲店）'))
})

test('member new shop submission stays private until reviewer approves', async () => {
  const name = `测试新店${Date.now()}`
  const submitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name, category: 'food', district: '福田区', address: '测试路 1 号', scope: 'branch' },
    recommendation: { extra: '测试牛肉饭', notes: ['测试推荐备注'] },
  })
  assert.equal(submitted.response.status, 201)
  assert.equal(submitted.body.submission.status, 'pending')

  const before = await call('/api/items?q=' + encodeURIComponent(name))
  assert.equal(before.body.total, 0)

  const approved = await review(reviewerCookie, submitted.body.submission.id)
  assert.equal(approved.response.status, 200)
  assert.equal(approved.body.submission.status, 'approved')
  assert.ok(approved.body.result.shopId)
  assert.ok(approved.body.result.recommendationId)

  const after = await call('/api/items?q=' + encodeURIComponent(name))
  assert.equal(after.body.total, 1)
  assert.equal(after.body.items[0].name, name)
  assert.equal(after.body.items[0].recommendationCount, 1)
})

test('reviewers cannot self-approve, admins can', async () => {
  const reviewerName = `审核员自投${Date.now()}`
  const reviewerSubmitted = await createSubmission(reviewerCookie, 'new_shop', {
    shop: { name: reviewerName, category: 'food', district: '南山区', address: '审核员路 1 号', scope: 'branch' },
    recommendation: { extra: '审核员测试菜', notes: ['自审测试'] },
  })
  assert.equal(reviewerSubmitted.response.status, 201)
  const denied = await review(reviewerCookie, reviewerSubmitted.body.submission.id)
  assert.equal(denied.response.status, 403)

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

test('recommendation and report submissions join the right canonical shop', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent('潮汕食代168'))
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
  assert.ok(recApproved.body.result.recommendationId)

  const after = await call(`/api/items/${encodeURIComponent(shopId)}`)
  assert.equal(after.body.recommendations.length, before.body.recommendations.length + 1)
  assert.ok(after.body.recommendations.some((rec) => rec.recommender === '投稿人'))

  const reportPayload = {
    targetKind: 'shop',
    shopId,
    avoidDishes: '测试避雷菜',
    feedback: `这是一条测试避雷说明${Date.now()}`,
  }
  const reportSubmitted = await createSubmission(memberCookie, 'report', reportPayload)
  assert.equal(reportSubmitted.response.status, 201)
  const reportApproved = await review(reviewerCookie, reportSubmitted.body.submission.id)
  assert.equal(reportApproved.response.status, 200)
  assert.ok(reportApproved.body.result.reportId)

  const warnings = await call('/api/warnings?q=' + encodeURIComponent('这是一条测试避雷说明'))
  assert.equal(warnings.response.status, 200)
  assert.equal(warnings.body.totalReports, 1)
  assert.equal(warnings.body.groups[0].shopId, shopId)
})

test('member submissions are listed for the owner, and review needs a reviewer', async () => {
  const submitted = await createSubmission(memberCookie, 'new_shop', {
    shop: { name: `待审列表店${Date.now()}`, category: 'food', district: '福田区', address: '列表路 1 号', scope: 'branch' },
    recommendation: { extra: '列表菜', notes: ['列表测试'] },
  })
  assert.equal(submitted.response.status, 201)

  const mine = await call('/api/submissions', { cookie: memberCookie })
  assert.equal(mine.response.status, 200)
  assert.ok(mine.body.submissions.some((row) => row.id === submitted.body.submission.id))

  const denied = await review(memberCookie, submitted.body.submission.id)
  assert.equal(denied.response.status, 403)

  const reviewerList = await call('/api/submissions?status=pending', { cookie: reviewerCookie })
  assert.equal(reviewerList.response.status, 200)
  assert.ok(reviewerList.body.submissions.some((row) => row.id === submitted.body.submission.id))
})

test('logged-in users can rate a shop 夯 or 拉, switch, cancel, one vote per shop', async () => {
  const found = await call('/api/items?q=' + encodeURIComponent('潮汕食代168'), { cookie: memberCookie })
  const shopId = found.body.items[0].id
  const vote = (value, cookie = memberCookie) => call(`/api/shops/${encodeURIComponent(shopId)}/vote`, {
    method: 'POST',
    cookie,
    body: { value },
  })

  const before = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  assert.equal(before.body.item.liked, false)
  assert.equal(before.body.item.disliked, false)
  assert.equal(before.body.item.siteLikes, 0)
  assert.equal(before.body.item.siteDislikes, 0)

  const anonymous = await vote(1, null)
  assert.equal(anonymous.response.status, 401)

  const positive = await vote(1)
  assert.equal(positive.response.status, 200)
  assert.equal(positive.body.value, 1)
  assert.equal(positive.body.liked, true)
  assert.equal(positive.body.disliked, false)
  assert.equal(positive.body.siteLikes, 1)
  assert.equal(positive.body.siteDislikes, 0)

  const detail = await call(`/api/items/${encodeURIComponent(shopId)}`, { cookie: memberCookie })
  assert.equal(detail.body.item.liked, true)
  assert.equal(detail.body.item.disliked, false)
  assert.equal(detail.body.item.siteLikes, 1)

  const anonymousDetail = await call(`/api/items/${encodeURIComponent(shopId)}`)
  assert.equal(anonymousDetail.body.item.liked, false)
  assert.equal(anonymousDetail.body.item.disliked, false)
  assert.equal(anonymousDetail.body.item.siteLikes, 1)

  const negative = await vote(-1)
  assert.equal(negative.response.status, 200)
  assert.equal(negative.body.value, -1)
  assert.equal(negative.body.liked, false)
  assert.equal(negative.body.disliked, true)
  assert.equal(negative.body.siteLikes, 0)
  assert.equal(negative.body.siteDislikes, 1)

  const cancelled = await vote(-1)
  assert.equal(cancelled.response.status, 200)
  assert.equal(cancelled.body.value, 0)
  assert.equal(cancelled.body.liked, false)
  assert.equal(cancelled.body.disliked, false)
  assert.equal(cancelled.body.siteLikes, 0)
  assert.equal(cancelled.body.siteDislikes, 0)

  const invalid = await vote(0)
  assert.equal(invalid.response.status, 400)

  const warnings = await call('/api/warnings?q=' + encodeURIComponent('阿文'))
  const blackOnlyShopId = warnings.body.groups[0].shopId
  const blackVote = await call(`/api/shops/${encodeURIComponent(blackOnlyShopId)}/vote`, {
    method: 'POST',
    cookie: memberCookie,
    body: { value: 1 },
  })
  assert.equal(blackVote.response.status, 404)
})

