import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildV2Database, hasCommunityData } from '../scripts/build-v2.mjs'
import { migrateVotes } from '../scripts/migrate-votes.mjs'

const fixturePath = fileURLToPath(new URL('./fixtures/minimal-sheet.json', import.meta.url))
const liveSourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))
const schemaV2Path = fileURLToPath(new URL('../d1/0001_init.sql', import.meta.url))
const hasLiveSnapshot = existsSync(liveSourcePath)

function withDb(sourcePath, run) {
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

test('fixture: builds canonical shops, BRAND_ALIASES merged stubs, blacklist-only shops, broad reports and shop_stats', () => {
  withDb(fixturePath, (db, result) => {
    assert.equal(result.recommendations, 11)
    assert.equal(result.reports, 5)
    assert.equal(result.shops, 12)
    assert.equal(result.totalShops, 13)
    assert.equal(result.aliasStubShops, 1)
    assert.equal(result.blackOnlyShops, 2)
    assert.equal(result.brandShops, 2)

    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'active'").get().n, 12)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'merged'").get().n, 1)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recommendations').get().n, 11)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, 5)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recommendations WHERE shop_id IS NULL').get().n, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_kind = 'shop' AND shop_id IS NULL").get().n, 0)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_kind <> 'shop' AND shop_id IS NOT NULL").get().n, 0)
    assert.equal(db.prepare("SELECT value FROM app_meta WHERE key = 'schema_version'").get().value, '2')
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')

    // Upstream BRAND_ALIASES: 1点点 -> 一点点 merged stub, recommendations moved to 一点点.
    const brand = db.prepare(`
      SELECT s.id, s.name, s.scope, s.address,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s WHERE s.name = '一点点'
    `).get()
    assert.equal(brand.scope, 'brand')
    assert.equal(brand.address, null)
    assert.equal(brand.recs, 2)

    const oneDot = db.prepare(`
      SELECT s.id, s.name, s.scope, s.status, s.merged_into,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s WHERE s.name = '1点点'
    `).get()
    assert.equal(oneDot.scope, 'brand')
    assert.equal(oneDot.status, 'merged')
    assert.equal(oneDot.merged_into, brand.id)
    assert.equal(oneDot.recs, 0)

    const black = db.prepare(`
      SELECT s.id, s.name, st.recommendation_count AS recs, st.report_count AS reports
      FROM shops s JOIN shop_stats st ON st.shop_id = s.id
      WHERE s.name = '测试踩雷螺蛳粉（坪洲店）'
    `).get()
    assert.equal(black.recs, 0)
    assert.equal(black.reports, 2)

    const broad = db.prepare("SELECT name, target_kind, shop_id FROM reports WHERE target_kind <> 'shop' ORDER BY name").all()
    assert.equal(broad.length, 2)
    assert.deepEqual(new Set(broad.map((row) => row.target_kind)), new Set(['brand', 'area']))
    assert.ok(broad.every((row) => row.shop_id === null))

    const stats = db.prepare(`
      SELECT recommendation_count, source_like_count, site_like_count, site_dislike_count,
             legacy_like_count, legacy_dislike_count, site_checkin_count,
             praise_count, criticism_count, checkin_count, report_count
      FROM shop_stats WHERE name = '测试老牌炒菜馆'
    `).get()
    assert.equal(stats.recommendation_count, 1)
    assert.equal(stats.source_like_count, 3)
    assert.equal(stats.site_like_count, 0)
    assert.equal(stats.site_dislike_count, 0)
    assert.equal(stats.legacy_like_count, 0)
    assert.equal(stats.legacy_dislike_count, 0)
    assert.equal(stats.site_checkin_count, 0)
    assert.equal(stats.checkin_count, 1)
  })
})

test('votes migration keeps old shop votes, moves attributable ones to recommendations, and migrates pre-upstream guest_votes', () => {
  const schema = readFileSync(schemaV2Path, 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'szms-votes-migration-'))
  const dbPath = join(dir, 'old.sqlite')
  try {
    const old = new DatabaseSync(dbPath)
    old.exec(schema)
    old.exec(`
      DROP VIEW shop_stats;
      DROP TABLE recommendation_votes;
      DROP TABLE guest_recommendation_votes;
      DROP TABLE legacy_shop_votes;
      DROP TABLE shop_checkins;
      CREATE TABLE votes (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
        recommendation_id TEXT REFERENCES recommendations(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, shop_id)
      );
      CREATE TABLE guest_votes (
        guest_hash TEXT NOT NULL,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (guest_hash, shop_id)
      );
      INSERT INTO users(id, display_name, role) VALUES
        ('u-mig', '用户一', 'member'), ('u-mig2', '用户二', 'member');
      INSERT INTO shops(id, name, category, scope, origin) VALUES
        ('s-one', '单推荐店', 'food', 'branch', 'sheet'),
        ('s-multi', '多推荐店', 'drink', 'brand', 'sheet');
      INSERT INTO recommendations(id, shop_id, origin, user_id, item, status) VALUES
        ('r-one', 's-one', 'user', 'u-mig', '菜一', 'published'),
        ('r-multi-a', 's-multi', 'user', 'u-mig', '饮品一', 'published'),
        ('r-multi-b', 's-multi', 'user', 'u-mig', '饮品二', 'published');
      INSERT INTO votes(user_id, shop_id, value, recommendation_id) VALUES
        ('u-mig', 's-one', 1, NULL),
        ('u-mig', 's-multi', -1, NULL),
        ('u-mig2', 's-multi', 1, 'r-multi-b');
      INSERT INTO guest_votes(guest_hash, shop_id, value) VALUES
        ('gh-one', 's-one', 1),
        ('gh-multi', 's-multi', -1);
    `)
    old.close()

    assert.equal(migrateVotes({ dbPath, backup: false }).changed, true)
    const db = new DatabaseSync(dbPath)
    try {
      assert.equal(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'votes'").get(), undefined)
      assert.equal(db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'guest_votes'").get(), undefined)
      assert.deepEqual(
        db.prepare('SELECT user_id, recommendation_id, value FROM recommendation_votes ORDER BY user_id, recommendation_id').all()
          .map((row) => ({ ...row })),
        [
          { user_id: 'u-mig', recommendation_id: 'r-one', value: 1 },
          { user_id: 'u-mig2', recommendation_id: 'r-multi-b', value: 1 },
        ],
      )
      assert.deepEqual(
        db.prepare('SELECT guest_hash, recommendation_id, value FROM guest_recommendation_votes ORDER BY guest_hash').all()
          .map((row) => ({ ...row })),
        [{ guest_hash: 'gh-one', recommendation_id: 'r-one', value: 1 }],
      )
      assert.deepEqual(
        db.prepare('SELECT user_id, shop_id, value FROM legacy_shop_votes ORDER BY user_id, shop_id').all()
          .map((row) => ({ ...row })),
        [{ user_id: 'u-mig', shop_id: 's-multi', value: -1 }],
      )
      const one = db.prepare("SELECT * FROM shop_stats WHERE shop_id = 's-one'").get()
      assert.equal(one.site_like_count, 2)
      assert.equal(one.site_dislike_count, 0)
      assert.equal(one.legacy_like_count, 0)
      assert.equal(one.site_checkin_count, 0)
      const multi = db.prepare("SELECT * FROM shop_stats WHERE shop_id = 's-multi'").get()
      assert.equal(multi.site_like_count, 1)
      assert.equal(multi.site_dislike_count, 1)
      assert.equal(multi.legacy_like_count, 0)
      assert.equal(multi.legacy_dislike_count, 1)
    } finally {
      db.close()
    }
    assert.equal(migrateVotes({ dbPath, backup: false }).changed, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('votes migration also accepts the original shop-vote table without value or recommendation columns', () => {
  const schema = readFileSync(schemaV2Path, 'utf8')
  const dir = mkdtempSync(join(tmpdir(), 'szms-votes-legacy-'))
  const dbPath = join(dir, 'old.sqlite')
  try {
    const old = new DatabaseSync(dbPath)
    old.exec(schema)
    old.exec(`
      DROP VIEW shop_stats;
      DROP TABLE recommendation_votes;
      DROP TABLE legacy_shop_votes;
      CREATE TABLE votes (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, shop_id)
      );
      INSERT INTO users(id, display_name, role) VALUES
        ('u-old', '老用户一', 'member'), ('u-old2', '老用户二', 'member');
      INSERT INTO shops(id, name, category, scope, origin) VALUES
        ('s-one', '老单推荐店', 'food', 'branch', 'sheet'),
        ('s-multi', '老多推荐店', 'drink', 'brand', 'sheet');
      INSERT INTO recommendations(id, shop_id, origin, user_id, item, status) VALUES
        ('r-old', 's-one', 'user', 'u-old', '老菜', 'published'),
        ('r-old-a', 's-multi', 'user', 'u-old', '老饮品一', 'published'),
        ('r-old-b', 's-multi', 'user', 'u-old', '老饮品二', 'published');
      INSERT INTO votes(user_id, shop_id) VALUES
        ('u-old', 's-one'), ('u-old2', 's-multi');
    `)
    old.close()

    assert.equal(migrateVotes({ dbPath, backup: false }).changed, true)
    const db = new DatabaseSync(dbPath)
    try {
      assert.deepEqual(
        db.prepare('SELECT user_id, recommendation_id, value FROM recommendation_votes ORDER BY user_id').all()
          .map((row) => ({ ...row })),
        [{ user_id: 'u-old', recommendation_id: 'r-old', value: 1 }],
      )
      assert.deepEqual(
        db.prepare('SELECT user_id, shop_id, value FROM legacy_shop_votes ORDER BY user_id').all()
          .map((row) => ({ ...row })),
        [{ user_id: 'u-old2', shop_id: 's-multi', value: 1 }],
      )
    } finally {
      db.close()
    }
    assert.equal(migrateVotes({ dbPath, backup: false }).changed, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('fixture: refuses to rebuild a database that has users, guest_recommendation_votes, or shop_checkins', () => {
  for (const kind of ['users', 'guest_recommendation_votes', 'shop_checkins']) {
    const dir = mkdtempSync(join(tmpdir(), `szms-v2-guard-${kind}-`))
    const dbPath = join(dir, 'test.sqlite')
    try {
      buildV2Database({ sourcePath: fixturePath, dbPath })
      const writable = new DatabaseSync(dbPath)
      const firstShopId = writable.prepare("SELECT id FROM shops WHERE origin = 'sheet' AND status = 'active' LIMIT 1").get().id
      const firstRecId = writable.prepare("SELECT id FROM recommendations WHERE origin = 'sheet' LIMIT 1").get().id
      if (kind === 'users') {
        writable.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-test', '测试用户', 'admin')").run()
      } else if (kind === 'guest_recommendation_votes') {
        writable.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('deadbeef', ?, 1)").run(firstRecId)
      } else {
        writable.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:deadbeef', ?, NULL)").run(firstShopId)
      }
      writable.close()

      assert.equal(hasCommunityData(dbPath), true, `hasCommunityData must detect ${kind}`)
      assert.throws(
        () => buildV2Database({ sourcePath: fixturePath, dbPath }),
        /已经包含用户\/社区数据/,
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('fixture: hasCommunityData fails closed when database is locked (SQLITE_BUSY)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-v2-lock-'))
  const dbPath = join(dir, 'locked.sqlite')
  let locker = null
  try {
    buildV2Database({ sourcePath: fixturePath, dbPath })
    locker = new DatabaseSync(dbPath)
    locker.exec('BEGIN EXCLUSIVE')
    locker.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-lock', '锁测试', 'admin')").run()

    assert.throws(
      () => buildV2Database({ sourcePath: fixturePath, dbPath }),
      /无法检查目标数据库是否包含社区数据|locked|busy/i,
    )
    locker.exec('COMMIT')
    locker.close()
    locker = null

    const verify = new DatabaseSync(dbPath, { readOnly: true })
    assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'u-lock'").get().n, 1)
    verify.close()
  } finally {
    try { locker?.exec('ROLLBACK') } catch { /* ignore */ }
    try { locker?.close() } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live snapshot: preserves upstream BRAND_ALIASES, v2 canonical invariants, black-only shops and aggregates', {
  skip: !hasLiveSnapshot && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, () => {
  withDb(liveSourcePath, (db, result) => {
    assert.ok(result.recommendations >= 276)
    assert.ok(result.reports >= 27)
    assert.ok(result.shops >= 286)
    assert.ok(result.blackOnlyShops >= 24)
    assert.ok(result.brandShops >= 41)
    assert.equal(result.aliasStubShops, 2)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'active'").get().n, result.shops)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM shops').get().n, result.totalShops)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recommendations').get().n, result.recommendations)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM reports').get().n, result.reports)
    assert.equal(db.prepare("SELECT value FROM app_meta WHERE key = 'schema_version'").get().value, '2')

    const brand = db.prepare(`
      SELECT s.id, s.name, s.scope, s.address,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s WHERE s.name = '一点点'
    `).get()
    assert.equal(brand.id, 'sheet-shop-3588463639c71d02')
    assert.equal(brand.scope, 'brand')
    assert.equal(brand.address, null)
    assert.ok(brand.recs >= 6)
    assert.equal(db.prepare("SELECT shop_id FROM recommendations WHERE id = '8bpu3j-5'").get().shop_id, brand.id)

    const oneDot = db.prepare(`
      SELECT s.id, s.name, s.scope, s.status, s.merged_into,
             (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s WHERE s.name = '1点点'
    `).get()
    assert.equal(oneDot.id, 'sheet-shop-a70a4ec6de5f253d')
    assert.equal(oneDot.status, 'merged')
    assert.equal(oneDot.merged_into, brand.id)
    assert.equal(oneDot.recs, 0)

    const lucky = db.prepare(`
      SELECT s.id, (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s WHERE s.name = '瑞幸咖啡'
    `).get()
    assert.equal(lucky.id, 'sheet-shop-9af942885200498d')
    assert.ok(lucky.recs >= 5)

    const luckyAlias = db.prepare(`
      SELECT s.id, s.status, s.merged_into, (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id) AS recs
      FROM shops s WHERE s.name = '瑞星咖啡'
    `).get()
    assert.equal(luckyAlias.id, 'sheet-shop-08b924a32b153610')
    assert.equal(luckyAlias.status, 'merged')
    assert.equal(luckyAlias.merged_into, lucky.id)
    assert.equal(luckyAlias.recs, 0)

    const rawSums = db.prepare(`
      SELECT SUM(source_likes_sheet + source_likes_log) AS likes,
             SUM(source_praise) AS praise,
             SUM(source_criticism) AS criticism
      FROM recommendations WHERE status = 'published'
    `).get()
    const statsSums = db.prepare(`
      SELECT SUM(source_like_count) AS likes, SUM(praise_count) AS praise,
             SUM(criticism_count) AS criticism, SUM(report_count) AS reports,
             SUM(site_checkin_count) AS site_checkins
      FROM shop_stats
    `).get()
    assert.equal(statsSums.likes, rawSums.likes)
    assert.equal(statsSums.praise, rawSums.praise)
    assert.equal(statsSums.criticism, rawSums.criticism)
    assert.equal(statsSums.site_checkins, 0)
    assert.equal(
      statsSums.reports,
      db.prepare("SELECT COUNT(*) AS n FROM reports WHERE target_kind = 'shop' AND status = 'published'").get().n,
    )
  })
})
