import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../scripts/build-v2.mjs'
import { importSourceDatabase } from '../scripts/import-source.mjs'
import { createCommunityStore } from '../../backend/src/community.mjs'
import { createRepository } from '../../backend/src/repository.mjs'

const sourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))

function snapshotCommunity(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return {
      users: db.prepare('SELECT * FROM users ORDER BY id').all(),
      invite_codes: db.prepare('SELECT * FROM invite_codes ORDER BY id').all(),
      sessions: db.prepare('SELECT * FROM sessions ORDER BY id').all(),
      submissions: db.prepare('SELECT * FROM submissions ORDER BY id').all(),
      votes: db.prepare('SELECT * FROM votes ORDER BY user_id, shop_id').all(),
      moderation_log: db.prepare('SELECT * FROM moderation_log ORDER BY id').all(),
      userShops: db.prepare("SELECT * FROM shops WHERE origin <> 'sheet' ORDER BY id").all(),
      userRecommendations: db.prepare("SELECT * FROM recommendations WHERE origin = 'user' ORDER BY id").all(),
      userReports: db.prepare("SELECT * FROM reports WHERE origin = 'user' ORDER BY id").all(),
    }
  } finally {
    db.close()
  }
}

test('source import updates source rows, hides removed rows, and preserves all community data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-import-source-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const modifiedSource = join(dir, 'sheet-data.json')
  try {
    buildV2Database({ sourcePath, dbPath })

    const raw = new DatabaseSync(dbPath, { readOnly: true })
    const targetShopId = raw.prepare("SELECT shop_id FROM recommendations WHERE id = 'xucXdV-2'").get().shop_id
    raw.close()

    const userShopName = `导入测试用户店${Date.now()}`
    const store = createCommunityStore(dbPath)
    try {
      const admin = store.createUserWithCode({ displayName: '管理员', role: 'admin' })
      const member = store.createUserWithCode({ displayName: '投稿人', role: 'member' })
      store.loginWithCode(admin.inviteCode)
      store.loginWithCode(member.inviteCode)

      store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'recommendation',
        payload: { shopId: targetShopId, extra: '用户专属推荐ZZ', notes: ['用户推荐备注'] },
      })
      const memberRecommendation = store.listSubmissions({ viewerId: member.user.id, status: 'pending' })[0]
      store.reviewSubmission({
        submissionId: memberRecommendation.id,
        reviewerUserId: admin.user.id,
        decision: 'approve',
        note: '导入测试通过',
      })

      const newShop = store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'new_shop',
        payload: {
          shop: { name: userShopName, category: 'food', district: '福田区', address: '导入测试路 1 号', scope: 'branch' },
          recommendation: { extra: '导入测试菜', notes: ['导入测试备注'] },
        },
      })
      store.reviewSubmission({
        submissionId: newShop.id,
        reviewerUserId: admin.user.id,
        decision: 'approve',
      })

      const report = store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'report',
        payload: { targetKind: 'shop', shopId: targetShopId, avoidDishes: '用户避雷菜', feedback: '用户避雷反馈' },
      })
      store.reviewSubmission({
        submissionId: report.id,
        reviewerUserId: admin.user.id,
        decision: 'approve',
      })

      store.createSubmission({
        submitterUserId: member.user.id,
        kind: 'new_shop',
        payload: {
          shop: { name: `待审用户店${Date.now()}`, category: 'food', district: '福田区', address: '待审路 1 号', scope: 'branch' },
          recommendation: { extra: '待审菜', notes: ['待审备注'] },
        },
      })

      store.toggleShopVote({ userId: member.user.id, shopId: targetShopId, value: 1 })
      store.toggleShopVote({ userId: admin.user.id, shopId: targetShopId, value: -1 })
    } finally {
      store.close()
    }

    const beforeCommunity = snapshotCommunity(dbPath)

    const source = JSON.parse(readFileSync(sourcePath, 'utf8'))
    const futian = source.sheets.find((sheet) => sheet.name === '福田区')
    futian.rows[1][4] = { v: 'E2' }
    futian.rows[2] = []
    writeFileSync(modifiedSource, JSON.stringify(source))

    importSourceDatabase({ sourcePath: modifiedSource, dbPath, backup: false })

    const afterCommunity = snapshotCommunity(dbPath)
    assert.deepEqual(afterCommunity, beforeCommunity)

    const check = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(check.prepare("SELECT recommender_name FROM recommendations WHERE id = 'xucXdV-2'").get().recommender_name, 'E2')
    assert.equal(check.prepare("SELECT status FROM recommendations WHERE id = 'xucXdV-3'").get().status, 'hidden')
    check.close()

    const repo = createRepository(dbPath)
    try {
      const userRecSearch = repo.listItems({ q: '用户专属推荐ZZ' })
      assert.ok(userRecSearch.items.some((item) => item.id === targetShopId))
      const userShopSearch = repo.listItems({ q: userShopName })
      assert.ok(userShopSearch.items.some((item) => item.name === userShopName))
      assert.ok(repo.listWarnings('用户避雷反馈').groups.length > 0)
    } finally {
      repo.close()
    }

    importSourceDatabase({ sourcePath: modifiedSource, dbPath, backup: false })
    assert.deepEqual(snapshotCommunity(dbPath), beforeCommunity)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
