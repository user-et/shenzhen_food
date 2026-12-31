import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../scripts/build-v2.mjs'
import { importSourceDatabase } from '../scripts/import-source.mjs'
import { createCommunityStore } from '../../backend/src/community.mjs'
import { createRepository } from '../../backend/src/repository.mjs'

const fixturePath = fileURLToPath(new URL('./fixtures/minimal-sheet.json', import.meta.url))
const liveSourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))
const hasLiveSnapshot = existsSync(liveSourcePath)

function snapshotCommunity(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return {
      users: db.prepare('SELECT * FROM users ORDER BY id').all(),
      invite_codes: db.prepare('SELECT * FROM invite_codes ORDER BY id').all(),
      auth_identities: db.prepare('SELECT * FROM auth_identities ORDER BY id').all(),
      oauth_states: db.prepare('SELECT * FROM oauth_states ORDER BY id').all(),
      sessions: db.prepare('SELECT * FROM sessions ORDER BY id').all(),
      submissions: db.prepare('SELECT * FROM submissions ORDER BY id').all(),
      recommendation_votes: db.prepare('SELECT * FROM recommendation_votes ORDER BY user_id, recommendation_id').all(),
      guest_recommendation_votes: db.prepare('SELECT * FROM guest_recommendation_votes ORDER BY guest_hash, recommendation_id').all(),
      legacy_shop_votes: db.prepare('SELECT * FROM legacy_shop_votes ORDER BY user_id, shop_id').all(),
      shop_checkins: db.prepare('SELECT * FROM shop_checkins ORDER BY actor_key, shop_id').all(),
      shop_reviews: db.prepare('SELECT * FROM shop_reviews ORDER BY id').all(),
      source_commenter_accounts: db.prepare('SELECT * FROM source_commenter_accounts ORDER BY normalized_name').all(),
      moderation_log: db.prepare('SELECT * FROM moderation_log ORDER BY id').all(),
      userShops: db.prepare("SELECT * FROM shops WHERE origin <> 'sheet' ORDER BY id").all(),
      userRecommendations: db.prepare("SELECT * FROM recommendations WHERE origin = 'user' ORDER BY id").all(),
      userReports: db.prepare("SELECT * FROM reports WHERE origin = 'user' ORDER BY id").all(),
    }
  } finally {
    db.close()
  }
}

test('fixture: source import preserves community/guest/auth/review data, hides orphan shops, resurrects reappearing shops, deletes cleared app_meta, bumps catalog_version, and keeps merged status', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-import-source-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const modifiedSource = join(dir, 'sheet-data.json')
  try {
    buildV2Database({ sourcePath: fixturePath, dbPath })

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    const targetShopId = raw.prepare("SELECT shop_id FROM recommendations WHERE id = 'tFutian-2'").get().shop_id
    const removedShopId = raw.prepare("SELECT shop_id FROM recommendations WHERE id = 'tFutian-3'").get().shop_id
    const userKeptShopId = raw.prepare("SELECT shop_id FROM recommendations WHERE id = 'tNanshan-2'").get().shop_id
    const mergedSourceShopId = raw.prepare("SELECT shop_id FROM recommendations WHERE id = 'tOutside-2'").get().shop_id
    raw.close()

    const userShopName = `导入测试用户店${Date.now()}`
    const store = createCommunityStore(dbPath)
    try {
      const admin = await store.createUserWithCode({ displayName: '管理员', role: 'admin' })
      const member = await store.createUserWithCode({ displayName: '特别投稿昵称QQ', role: 'member' })
      await store.loginWithCode(admin.inviteCode)
      await store.loginWithCode(member.inviteCode)

      const memberRec = await store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'recommendation',
        payload: { shopId: targetShopId, extra: '用户专属推荐ZZ', notes: ['用户推荐备注'] },
      })
      await store.reviewSubmission({
        submissionId: memberRec.id,
        reviewerUserId: admin.user.id,
        decision: 'approve',
        note: '导入测试通过',
      })

      const keptRec = await store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'recommendation',
        payload: { shopId: userKeptShopId, extra: '保留用户专属菜YY', notes: ['旧源消失后仍可搜'] },
      })
      await store.reviewSubmission({
        submissionId: keptRec.id,
        reviewerUserId: admin.user.id,
        decision: 'approve',
      })

      const newShop = await store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'new_shop',
        payload: {
          shop: { name: userShopName, category: 'food', district: '福田区', address: '导入测试路 1 号', scope: 'branch' },
          recommendation: { extra: '导入测试菜', notes: ['导入测试备注'] },
        },
      })
      await store.reviewSubmission({
        submissionId: newShop.id,
        reviewerUserId: admin.user.id,
        decision: 'approve',
      })

      const report = await store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'report',
        payload: { targetKind: 'shop', shopId: targetShopId, avoidDishes: '用户避雷菜', feedback: '用户避雷反馈' },
      })
      await store.reviewSubmission({
        submissionId: report.id,
        reviewerUserId: admin.user.id,
        decision: 'approve',
      })

      await store.toggleRecommendationVote({ userId: member.user.id, recommendationId: 'tFutian-2', value: 1 })
      await store.toggleRecommendationVote({ userId: admin.user.id, recommendationId: 'tFutian-2', value: -1 })
      await store.saveShopReview({ userId: member.user.id, shopId: targetShopId, content: '导入保留测试评价' })
      await store.loginWithWechat({
        channel: 'service_account',
        appId: 'wx-import-test',
        openid: 'import-openid',
        unionid: 'import-unionid',
        nickname: '微信导入测试',
      })
      await store.createOAuthState({ channel: 'service_account', mode: 'login' })
    } finally {
      store.close()
    }

    // Seed guest_recommendation_votes, shop_checkins, custom runtime app_meta key, and admin-merged shop.
    const direct = new DatabaseSync(dbPath)
    direct.exec('PRAGMA foreign_keys = ON')
    direct.prepare("INSERT INTO app_meta(key, value) VALUES ('last_sync_at', '2026-12-30T00:00:00.000Z')").run()
    const catVerBefore = Number(direct.prepare("SELECT value FROM app_meta WHERE key = 'catalog_version'").get()?.value ?? 0)
    direct.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('guest_hash_1', 'tFutian-2', 1)").run()
    direct.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:guest_hash_1', ?, NULL)").run(targetShopId)
    direct.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(targetShopId, mergedSourceShopId)
    direct.close()

    const beforeCommunity = snapshotCommunity(dbPath)

    const source = JSON.parse(readFileSync(fixturePath, 'utf8'))
    const futian = source.sheets.find((sheet) => sheet.name === '福田区')
    futian.rows[1][4] = { v: '推荐人甲V2' }
    futian.rows[2] = []
    source.sheets.find((sheet) => sheet.name === '南山区').rows[1] = []
    source.sheets.find((sheet) => sheet.name === '数据总结').rows[1] = []
    const baoan = source.sheets.find((sheet) => sheet.name === '宝安区')
    baoan.id = 'tBaoanV2'
    source.tabs.find((tab) => tab.name === '宝安区').id = 'tBaoanV2'
    writeFileSync(modifiedSource, JSON.stringify(source))

    const stats = importSourceDatabase({ sourcePath: modifiedSource, dbPath, backup: false })
    assert.ok(stats.shops.hidden >= 1, 'disappeared orphan source shop must be hidden')
    assert.deepEqual(snapshotCommunity(dbPath), beforeCommunity)

    const check = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(check.prepare("SELECT recommender_name FROM recommendations WHERE id = 'tFutian-2'").get().recommender_name, '推荐人甲V2')
      assert.equal(check.prepare("SELECT status FROM recommendations WHERE id = 'tFutian-3'").get().status, 'hidden')
      assert.equal(check.prepare('SELECT status FROM shops WHERE id = ?').get(removedShopId).status, 'hidden')
      assert.equal(check.prepare('SELECT status FROM shops WHERE id = ?').get(userKeptShopId).status, 'active')
      assert.equal(check.prepare("SELECT value FROM app_meta WHERE key = 'summary_note'").get(), undefined, 'cleared summary_note must be deleted')
      assert.equal(check.prepare("SELECT value FROM app_meta WHERE key = 'last_sync_at'").get().value, '2026-12-30T00:00:00.000Z')
      const catVerAfter = Number(check.prepare("SELECT value FROM app_meta WHERE key = 'catalog_version'").get()?.value ?? 0)
      assert.equal(catVerAfter, catVerBefore + 1, 'import-source must atomically bump catalog_version')

      const keptSearch = check.prepare('SELECT search_text FROM shops WHERE id = ?').get(userKeptShopId).search_text
      assert.ok(keptSearch.includes('保留用户专属菜yy'))
      assert.ok(keptSearch.includes('特别投稿昵称qq'))
      assert.ok(!keptSearch.includes('清淡鲜甜'))

      const mergedRow = check.prepare('SELECT status, merged_into FROM shops WHERE id = ?').get(mergedSourceShopId)
      assert.equal(mergedRow.status, 'merged')
      assert.equal(mergedRow.merged_into, targetShopId)

      assert.equal(check.prepare("SELECT status FROM recommendations WHERE id = 'tBaoan-2'").get().status, 'hidden')
      assert.equal(check.prepare("SELECT status FROM recommendations WHERE id = 'tBaoanV2-2'").get().status, 'published')
    } finally {
      check.close()
    }

    const resurrectedStats = importSourceDatabase({ sourcePath: fixturePath, dbPath, backup: false })
    assert.ok(resurrectedStats.shops.resurrected >= 1, 'reappearing hidden source shop must resurrect to active')
    const checkRevived = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(checkRevived.prepare('SELECT status FROM shops WHERE id = ?').get(removedShopId).status, 'active')
      assert.equal(checkRevived.prepare("SELECT status FROM recommendations WHERE id = 'tFutian-3'").get().status, 'published')
      assert.equal(checkRevived.prepare('SELECT status FROM shops WHERE id = ?').get(mergedSourceShopId).status, 'merged', 'admin-merged shop must stay merged')
      assert.ok(checkRevived.prepare("SELECT value FROM app_meta WHERE key = 'summary_note'").get()?.value)
    } finally {
      checkRevived.close()
    }

    const repo = createRepository(dbPath)
    try {
      const userRecSearch = await repo.listItems({ q: '用户专属推荐ZZ' })
      assert.ok(userRecSearch.items.some((item) => item.id === targetShopId))
      const userRecommenderSearch = await repo.listItems({ q: '特别投稿昵称QQ' })
      assert.ok(userRecommenderSearch.items.some((item) => item.id === targetShopId))
      const userShopSearch = await repo.listItems({ q: userShopName })
      assert.ok(userShopSearch.items.some((item) => item.name === userShopName))
      assert.ok((await repo.listWarnings('用户避雷反馈')).groups.length > 0)
    } finally {
      repo.close()
    }

    assert.deepEqual(snapshotCommunity(dbPath), beforeCommunity)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fixture: importSourceDatabase enforces mass-hide guard (aborts without backup unless force=true) and validates missing sourcePath', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-import-guard-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const backupDir = join(dir, 'backups')
  const emptiedSource = join(dir, 'emptied.json')
  try {
    buildV2Database({ sourcePath: fixturePath, dbPath })
    assert.throws(
      () => importSourceDatabase({ sourcePath: join(dir, 'missing.json'), dbPath, backup: true, backupDir }),
      /源快照不存在/,
    )
    assert.equal(existsSync(backupDir) ? readdirSync(backupDir).length : 0, 0)

    const emptied = JSON.parse(readFileSync(fixturePath, 'utf8'))
    emptied.sheets.find((s) => s.name === '福田区').rows = [emptied.sheets.find((s) => s.name === '福田区').rows[0]]
    emptied.sheets.find((s) => s.name === '宝安区').rows = [emptied.sheets.find((s) => s.name === '宝安区').rows[0]]
    writeFileSync(emptiedSource, JSON.stringify(emptied))

    assert.throws(
      () => importSourceDatabase({ sourcePath: emptiedSource, dbPath, backup: true, backupDir, minHideThreshold: 2, maxHideRatio: 0.2 }),
      /大面积隐藏保护已中止同步/,
    )
    assert.equal(existsSync(backupDir) ? readdirSync(backupDir).length : 0, 0, 'aborted mass-hide must not create backup')

    const forced = importSourceDatabase({ sourcePath: emptiedSource, dbPath, backup: false, force: true, minHideThreshold: 2, maxHideRatio: 0.2 })
    assert.equal(forced.recommendations.hidden, 5)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live snapshot: source import preserves community/review/auth data and hides removed source row', {
  skip: !hasLiveSnapshot && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-import-live-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const modifiedSource = join(dir, 'sheet-data.json')
  try {
    buildV2Database({ sourcePath: liveSourcePath, dbPath })
    const raw = new DatabaseSync(dbPath, { readOnly: true })
    const targetShopId = raw.prepare("SELECT shop_id FROM recommendations WHERE id = 'xucXdV-2'").get().shop_id
    raw.close()

    const store = createCommunityStore(dbPath)
    try {
      const admin = await store.createUserWithCode({ displayName: '管理员', role: 'admin' })
      await store.toggleRecommendationVote({ userId: admin.user.id, recommendationId: 'xucXdV-2', value: 1 })
      await store.saveShopReview({ userId: admin.user.id, shopId: targetShopId, content: '实测保留评价' })
    } finally {
      store.close()
    }

    const beforeCommunity = snapshotCommunity(dbPath)
    const source = JSON.parse(readFileSync(liveSourcePath, 'utf8'))
    const futian = source.sheets.find((sheet) => sheet.name === '福田区')
    futian.rows[1][4] = { v: 'E2' }
    futian.rows[2] = []
    writeFileSync(modifiedSource, JSON.stringify(source))

    importSourceDatabase({ sourcePath: modifiedSource, dbPath, backup: false })
    assert.deepEqual(snapshotCommunity(dbPath), beforeCommunity)

    const check = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(check.prepare("SELECT recommender_name FROM recommendations WHERE id = 'xucXdV-2'").get().recommender_name, 'E2')
    assert.equal(check.prepare("SELECT status FROM recommendations WHERE id = 'xucXdV-3'").get().status, 'hidden')
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
