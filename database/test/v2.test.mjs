import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database } from '../scripts/build-v2.mjs'

const sourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))

function withDb(run) {
  const dir = mkdtempSync(join(tmpdir(), 'szms-v2-import-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    const result = buildV2Database({ sourcePath, dbPath })
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      run(db, result)
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('builds shops, recommendation rows and reports without losing source rows', () => {
  withDb((db, result) => {
    assert.equal(result.recommendations, 276)
    assert.equal(result.reports, 27)
    assert.equal(result.shops, 288)
    assert.equal(result.blackOnlyShops, 24)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'active'").get().n, 288)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recommendations').get().n, 276)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 27)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recommendations WHERE shop_id IS NULL").get().n, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_kind = 'shop' AND shop_id IS NULL").get().n, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_kind <> 'shop' AND shop_id IS NOT NULL").get().n, 0)
    assert.equal(db.prepare("SELECT value FROM app_meta WHERE key = 'schema_version'").get().value, '2')
  })
})

test('drink and snack rows without an address become one brand-level shop', () => {
  withDb((db) => {
    const brand = db.prepare(`
      SELECT s.id, s.name, s.scope, s.address,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s
      WHERE s.name = '一点点'
    `).get()
    assert.equal(brand.scope, 'brand')
    assert.equal(brand.address, null)
    assert.equal(brand.recs, 4)

    const oneDot = db.prepare(`
      SELECT s.id, s.name, s.scope,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s
      WHERE s.name = '1点点'
    `).get()
    assert.equal(oneDot.scope, 'brand')
    assert.equal(oneDot.recs, 2)
    assert.notEqual(oneDot.id, brand.id)

    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM shops WHERE scope = 'brand'").get().n,
      43,
    )
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM shops WHERE scope = 'brand' AND (address IS NOT NULL AND TRIM(address) <> '')").get().n,
      0,
    )
  })
})

test('keeps every source recommendation id and original field', () => {
  withDb((db) => {
    const one = db.prepare(`
      SELECT r.id, r.recommender_name, r.source_tab, r.source_row, r.raw,
             r.source_likes_sheet, r.source_likes_log, s.name, s.district, s.address
      FROM recommendations r JOIN shops s ON s.id = r.shop_id
      WHERE r.id = 'xucXdV-2'
    `).get()
    assert.ok(one)
    assert.equal(one.name, '潮汕食代168')
    assert.equal(one.district, '福田区')
    assert.equal(one.address, '福保地铁站附近')
    assert.equal(one.recommender_name, 'E')
    assert.equal(one.source_tab, '福田区')
    assert.equal(one.source_row, 2)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM recommendations WHERE raw IS NULL OR raw = ''").get().n, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recommendations WHERE recommender_name IS NOT NULL').get().n, 264)
    assert.equal(db.prepare("SELECT COUNT(DISTINCT recommender_name) AS n FROM recommendations WHERE TRIM(COALESCE(recommender_name, '')) <> ''").get().n, 82)
  })
})

test('migrates source likes, praise and feedback to shop-level aggregates', () => {
  withDb((db) => {
    const stats = db.prepare(`
      SELECT recommendation_count, source_like_count, site_like_count, site_dislike_count,
             praise_count, criticism_count, report_count
      FROM shop_stats WHERE name = '麓叔三不炒'
    `).get()
    assert.equal(stats.recommendation_count, 1)
    assert.equal(stats.source_like_count, 4)
    assert.equal(stats.site_like_count, 0)
    assert.equal(stats.site_dislike_count, 0)

    const all = db.prepare(`
      SELECT SUM(source_like_count) AS likes, SUM(praise_count) AS praise,
             SUM(criticism_count) AS criticism, SUM(report_count) AS reports
      FROM shop_stats
    `).get()
    assert.deepEqual({ ...all }, { likes: 15, praise: 16, criticism: 4, reports: 25 })
  })
})

test('keeps specific-shop warnings as blacklist-only shops and broad warnings as reports', () => {
  withDb((db) => {
    const black = db.prepare(`
      SELECT s.id, s.name,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs,
             (SELECT COUNT(*) FROM reports x WHERE x.shop_id = s.id) AS reports
      FROM shops s
      WHERE s.normalized_name = '阿文螺蛳粉宝安坪洲店'
    `).get()
    assert.ok(black)
    assert.equal(black.recs, 0)
    assert.equal(black.reports, 2)

    const broad = db.prepare(`
      SELECT name, target_kind, shop_id FROM reports
      WHERE name IN ('深圳所有歌志轩拉面', '地铁站所有的新疆烧烤')
      ORDER BY name
    `).all()
    assert.equal(broad.length, 2)
    assert.ok(broad.every((row) => row.shop_id === null))
    assert.deepEqual(new Set(broad.map((row) => row.target_kind)), new Set(['brand', 'area']))
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS n FROM shops s
      WHERE NOT EXISTS (SELECT 1 FROM recommendations r WHERE r.shop_id = s.id)
    `).get().n, 24)
  })
})

test('copies the unchanged source tables', () => {
  withDb((db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source_tabs').get().n, 20)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tips').get().n, 7)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM districts').get().n, 12)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM categories').get().n, 4)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM likes_entries').get().n, 4)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM actions').get().n, 9)
    assert.equal(
      db.prepare("SELECT COUNT(*) AS n FROM about_notes WHERE kind = 'quality_issue'").get().n,
      6,
    )
  })
})

test('refuses to rebuild a database that already has community data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-v2-guard-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    buildV2Database({ sourcePath, dbPath })
    const writable = new DatabaseSync(dbPath)
    writable.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-test', '测试用户', 'admin')").run()
    writable.close()

    assert.throws(
      () => buildV2Database({ sourcePath, dbPath }),
      /已经包含用户\/社区数据/,
    )

    const check = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(check.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-test'").get().n, 1)
    check.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
