import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../scripts/build-v2.mjs'
import { migrateSourceReviews } from '../scripts/migrate-source-reviews.mjs'
import { approveSourceCommenters } from '../scripts/approve-source-commenters.mjs'
import { importSourceDatabase } from '../scripts/import-source.mjs'
import { createCommunityStore } from '../../backend/src/community.mjs'
import { createRepository } from '../../backend/src/repository.mjs'

const fixturePath = fileURLToPath(new URL('./fixtures/minimal-sheet.json', import.meta.url))
const sourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))
const hasLiveSnapshot = existsSync(sourcePath)

async function withDb(activeSource, run) {
  const dir = mkdtempSync(join(tmpdir(), 'szms-source-reviews-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    buildV2Database({ sourcePath: activeSource, dbPath })
    await run(dbPath)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('fixture: extracts approved named follow-ups, supports alias, preserves across source sync, and migrates idempotently', async () => {
  await withDb(fixturePath, async (dbPath) => {
    const store = createCommunityStore(dbPath)
    try {
      await store.createUserWithCode({ displayName: '正式追评账号', role: 'member' })
    } finally {
      store.close()
    }

    const res = approveSourceCommenters({
      dbPath,
      sourcePath: fixturePath,
      names: [],
      aliases: { 追评测试人: '正式追评账号' },
      backup: false,
    })
    assert.equal(res.createdUsers, 0)
    assert.equal(res.reusedUsers, 1)
    assert.equal(res.addedMappings, 1)
    assert.equal(res.reviews, 1)

    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const review = db.prepare('SELECT author_name, content FROM source_reviews').get()
      assert.equal(review.author_name, '追评测试人')
      assert.equal(review.content, '确实下饭好吃')
      const rec = db.prepare("SELECT extra_notes FROM recommendations WHERE id = 'tBaoan-2'").get()
      assert.deepEqual(JSON.parse(rec.extra_notes), [])
    } finally {
      db.close()
    }

    importSourceDatabase({ sourcePath: fixturePath, dbPath, backup: false })
    const dbAfterSync = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(dbAfterSync.prepare('SELECT COUNT(*) AS n FROM source_reviews').get().n, 1)
      assert.equal(dbAfterSync.prepare('SELECT COUNT(*) AS n FROM source_commenter_accounts').get().n, 1)
    } finally {
      dbAfterSync.close()
    }

    const writable = new DatabaseSync(dbPath)
    writable.exec('DROP TABLE source_reviews; DROP TABLE source_commenter_accounts;')
    writable.close()
    assert.equal(migrateSourceReviews({ dbPath, backup: false }).changed, true)
    assert.equal(migrateSourceReviews({ dbPath, backup: false }).changed, false)
  })
})

test('live snapshot: named follow-ups move to source_reviews while recommendation text stays', {
  skip: !hasLiveSnapshot && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, async () => {
  const names = ['yui', 'yuxiao', '星野', '火鸡味锅巴', '熬夜冠军', '苏幕遮', '外卖的话，订单一定一定备注']
  await withDb(sourcePath, async (dbPath) => {
    const store = createCommunityStore(dbPath)
    try {
      await store.createUserWithCode({ displayName: 'yui', role: 'reviewer' })
    } finally {
      store.close()
    }

    const result = approveSourceCommenters({ dbPath, names, backup: false })
    assert.equal(result.createdUsers, 6)
    assert.equal(result.reusedUsers, 1)
    assert.equal(result.addedMappings, 7)
    assert.ok(result.reviews >= 15)

    const again = approveSourceCommenters({ dbPath, names, backup: false })
    assert.equal(again.createdUsers, 0)
    assert.equal(again.reusedUsers, 0)
    assert.equal(again.addedMappings, 0)
    assert.equal(again.reviews, 0)
    assert.equal(again.totalReviews, result.reviews)

    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source_reviews').get().n, result.reviews)
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE display_name = 'yui'").get().n, 1)
      const yuiReviews = db.prepare(`
        SELECT sr.content FROM source_reviews sr JOIN users u ON u.id = sr.user_id
        WHERE u.display_name = 'yui'
      `).all()
      assert.ok(yuiReviews.length >= 4)
      assert.ok(yuiReviews.some((review) => review.content.includes('肉品质很好')))
      const suReviews = db.prepare(`
        SELECT sr.content FROM source_reviews sr JOIN users u ON u.id = sr.user_id
        WHERE u.display_name = '苏幕遮'
      `).all()
      assert.ok(suReviews.length >= 2)
      assert.ok(suReviews.some((review) => review.content === '好吃'))

      const rec = db.prepare("SELECT extra_notes FROM recommendations WHERE id = 'iSErKs-28'").get()
      assert.deepEqual(JSON.parse(rec.extra_notes), ['牛油爆鸭脚筋一绝，基本上天天都会排队，价格便宜好吃，快成我家食堂了'])

      const good = db.prepare("SELECT good_notes FROM recommendations WHERE id = 'xucXdV-9'").get()
      assert.deepEqual(JSON.parse(good.good_notes), [])

      const night = db.prepare("SELECT extra_notes FROM recommendations WHERE id = 'iSErKs-19'").get()
      assert.ok(JSON.parse(night.extra_notes).some((line) => line.includes('晫荦')))

      const lunch = db.prepare("SELECT notes FROM recommendations WHERE id = '8bpu3j-9'").get()
      assert.ok(JSON.parse(lunch.notes).some((line) => line.startsWith('外卖的话，订单一定一定备注')))

      const aka = db.prepare("SELECT extra_notes FROM recommendations WHERE id = 'dVU6P5-4'").get()
      assert.ok(JSON.parse(aka.extra_notes).some((line) => line.startsWith('aka 方便面反馈')))
    } finally {
      db.close()
    }

    const repo = createRepository(dbPath)
    try {
      const detail = await repo.getItem('sheet-shop-99a2e8cd0763fbd1')
      assert.deepEqual(detail.sourceReviews.map((review) => review.userName).sort(), ['yuxiao', '星野', '火鸡味锅巴'].sort())
      const star = detail.sourceReviews.find((review) => review.userName === '星野')
      assert.match(star.content, /无敌下饭的湘菜/)
      assert.equal(star.recommendationId, 'iSErKs-28')
      assert.ok(!detail.recommendations.find((rec) => rec.id === 'iSErKs-28').extraNotes.some((line) => line.includes('星野')))
    } finally {
      repo.close()
    }
  })
})

test('live snapshot: a source nickname can alias an existing account', {
  skip: !hasLiveSnapshot && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, async () => {
  await withDb(sourcePath, async (dbPath) => {
    const store = createCommunityStore(dbPath)
    try {
      await store.createUserWithCode({ displayName: '牛蛙', role: 'admin' })
    } finally {
      store.close()
    }

    const result = approveSourceCommenters({
      dbPath,
      names: [],
      aliases: { 牛蛙刺身: '牛蛙' },
      backup: false,
    })
    assert.equal(result.createdUsers, 0)
    assert.equal(result.reusedUsers, 1)
    assert.equal(result.addedMappings, 1)
    assert.ok(result.reviews >= 3)

    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE display_name = '牛蛙刺身'").get().n, 0)
      const mapping = db.prepare(`
        SELECT u.display_name FROM source_commenter_accounts m JOIN users u ON u.id = m.user_id
        WHERE m.author_name = '牛蛙刺身'
      `).get()
      assert.equal(mapping.display_name, '牛蛙')
      assert.equal(db.prepare(`
        SELECT COUNT(*) AS n FROM source_reviews sr JOIN users u ON u.id = sr.user_id
        WHERE u.display_name = '牛蛙' AND sr.author_name = '牛蛙刺身'
      `).get().n, result.reviews)
      const rec = db.prepare("SELECT extra_notes FROM recommendations WHERE id = 'iSErKs-19'").get()
      const lines = JSON.parse(rec.extra_notes).join('\n')
      assert.ok(!lines.includes('牛蛙刺身'))
      assert.ok(lines.includes('CROW'))
      assert.ok(lines.includes('晫荦'))
    } finally {
      db.close()
    }
  })
})

test('live snapshot: source sync re-extracts follow-ups and preserves approved mappings', {
  skip: !hasLiveSnapshot && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, async () => {
  await withDb(sourcePath, async (dbPath) => {
    const first = approveSourceCommenters({ dbPath, names: ['yuxiao', '星野', '火鸡味锅巴'], backup: false })
    importSourceDatabase({ sourcePath, dbPath, backup: false })

    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source_reviews').get().n, first.totalReviews)
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source_commenter_accounts').get().n, 3)
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM users WHERE display_name IN ('yuxiao', '星野', '火鸡味锅巴')").get().n, 3)
      const rec = db.prepare("SELECT extra_notes FROM recommendations WHERE id = 'iSErKs-28'").get()
      assert.deepEqual(JSON.parse(rec.extra_notes), ['牛油爆鸭脚筋一绝，基本上天天都会排队，价格便宜好吃，快成我家食堂了'])
      const sourceStar = db.prepare(`
        SELECT sr.content FROM source_reviews sr JOIN users u ON u.id = sr.user_id
        WHERE u.display_name = '星野'
      `).get()
      assert.match(sourceStar.content, /无敌下饭的湘菜/)
    } finally {
      db.close()
    }
  })
})
