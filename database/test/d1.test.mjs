import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'

import { buildDatabase } from '../scripts/build-db.mjs'
import { buildV2Database } from '../scripts/build-v2.mjs'
import { importSourceDatabase } from '../scripts/import-source.mjs'
import { exportD1Sql } from '../scripts/export-d1.mjs'
import { generateCreateUserSql } from '../scripts/d1-create-user.mjs'
import { generateD1UpgradeSql } from '../scripts/d1-upgrade-sql.mjs'
import {
  backupPayloadToD1Sql,
  exportSqliteToBackupPayload,
  restoreBackupToSqlite,
} from '../scripts/d1-backup.mjs'
import { extractShopStatsViewDefinition, migrateVotes } from '../scripts/migrate-votes.mjs'
import { migrateHeybox } from '../scripts/migrate-heybox.mjs'
import { migrateAll } from '../scripts/migrate-all.mjs'
import { parseSheetPayload, parseSheetPayloadAsync, walk } from '../scripts/sheet-codec.mjs'
import { decodeEntities, mergeCookies, validateTabResponse } from '../scripts/fetch-sheet.mjs'
import { parseCreateUserArgs } from '../scripts/create-user.mjs'
import {
  DEFAULT_DOC_ID,
  fetchSheetSnapshot,
  fetchSheetWeb,
} from '../lib/sheet-fetch-web.mjs'
import {
  compareCodePoints,
  computeSourceContentHash,
  formatUserRecommendationSearchText,
  normalizeSheetSnapshot,
  normalizeSheetToV2,
  SOURCE_APP_META_KEYS,
} from '../lib/sheet-normalize.mjs'
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  formatBackupKey,
  isBackupKey,
  SCHEMA_VERSION,
  TABLE_INSERT_ORDER,
  verifyBackupPayload,
} from '../lib/backup-format.mjs'
import { D1_MAX_STATEMENT_BYTES, sqlLiteral, utf8ByteLength } from '../lib/sql-format.mjs'
import { createCommunityStore } from '../../backend/src/community.mjs'

const d1InitPath = fileURLToPath(new URL('../d1/0001_init.sql', import.meta.url))
const fixturePath = fileURLToPath(new URL('./fixtures/minimal-sheet.json', import.meta.url))
const liveSourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))

function inspectSchema(sql) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(sql)
    const tables = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all().map((row) => row.name)
    const columns = Object.fromEntries(
      tables.map((table) => [
        table,
        db.prepare(`PRAGMA table_info("${table}")`).all().map((col) => ({
          name: col.name,
          type: col.type,
          notnull: col.notnull,
          pk: col.pk,
        })),
      ]),
    )
    const views = db.prepare("SELECT name FROM sqlite_master WHERE type = 'view' ORDER BY name").all().map((row) => row.name)
    const indexes = db.prepare(`
      SELECT name FROM sqlite_master
      WHERE type = 'index' AND name NOT LIKE 'sqlite_%'
      ORDER BY name
    `).all().map((row) => row.name)
    return { tables, columns, views, indexes }
  } finally {
    db.close()
  }
}

function executeD1Statements(db, sqlText) {
  const lines = sqlText.split(/\r?\n/).filter((line) => line.trim() && !line.trim().startsWith('--'))
  for (const stmt of lines) {
    assert.ok(
      utf8ByteLength(stmt) <= D1_MAX_STATEMENT_BYTES,
      `statement exceeded ${D1_MAX_STATEMENT_BYTES} bytes: ${stmt.slice(0, 80)}`,
    )
    assert.ok(
      !/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/i.test(stmt),
      `disallowed D1 statement: ${stmt.slice(0, 80)}`,
    )
    assert.ok(!/sqlite_sequence/i.test(stmt), `sqlite_sequence must not be modified: ${stmt.slice(0, 80)}`)
    db.exec(stmt)
  }
}

function buildEncodedOpendocJsonp({ title, padSub, cells }) {
  const encodeVarint = (num) => {
    const out = []
    let v = BigInt(num)
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n))
      v >>= 7n
    }
    out.push(Number(v))
    return Uint8Array.from(out)
  }
  const fieldBytes = (fn, bytes) => Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(bytes.length), bytes])
  const fieldInt = (fn, num) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(num)])

  const sstEntries = []
  const cellEntries = []
  cells.forEach(([row, col, text], idx) => {
    sstEntries.push(fieldBytes(1, fieldBytes(1, Buffer.from(text, 'utf8'))))
    const cellPayload = Buffer.concat([fieldInt(1, 4), fieldBytes(2, fieldInt(1, idx))])
    cellEntries.push(fieldBytes(6, Buffer.concat([fieldInt(1, row), fieldInt(2, col), fieldBytes(3, cellPayload)])))
  })
  const sheetData = Buffer.concat([fieldBytes(5, Buffer.concat(sstEntries)), ...cellEntries])
  const cellBlob = fieldBytes(19, sheetData)
  const innerEntry = fieldBytes(5, Buffer.concat([fieldInt(1, 18), fieldBytes(2, cellBlob)]))
  const outer = fieldBytes(1, innerEntry)
  const relatedSheet = zlib.deflateSync(outer).toString('base64')
  return `clientVarsCallback(${JSON.stringify({
    clientVars: {
      title,
      collab_client_vars: {
        padSubId: padSub,
        header: [{ d: [] }],
        initialAttributedText: { text: [{ block_datas: [{ related_sheet: relatedSheet }] }] },
      },
    },
  })});`
}

function assertNormalizedMatchesSqlite(normalized, db) {
  const stripVolatileMeta = (rows) => rows
    .filter((r) => r.key !== 'imported_at')
    .map((r) => ({ key: r.key, value: r.value }))
    .sort((a, b) => compareCodePoints(a.key, b.key))
  const stripTimes = (rows, extraKeys = []) => rows
    .map((row) => {
      const copy = { ...row }
      delete copy.created_at
      delete copy.updated_at
      for (const k of extraKeys) delete copy[k]
      return copy
    })
    .sort((a, b) => compareCodePoints(a.id, b.id))

  assert.deepEqual(stripVolatileMeta(normalized.appMeta), stripVolatileMeta(db.prepare('SELECT key, value FROM app_meta').all()))
  assert.deepEqual(
    normalized.categories,
    db.prepare('SELECT key, label, description, sort_order FROM categories ORDER BY sort_order').all().map((r) => ({ ...r })),
  )
  assert.deepEqual(
    normalized.districts,
    db.prepare('SELECT name, sort_order, kind FROM districts ORDER BY sort_order').all().map((r) => ({ ...r })),
  )
  assert.deepEqual(
    normalized.sourceTabs,
    db.prepare('SELECT id, name, kind, cells, rows FROM source_tabs ORDER BY rowid').all().map((r) => ({ ...r })),
  )
  assert.deepEqual(
    normalized.tips,
    db.prepare('SELECT id, source_row, method, name, icon, example, description, raw FROM tips ORDER BY rowid').all().map((r) => ({ ...r })),
  )
  assert.deepEqual(
    normalized.actions,
    db.prepare('SELECT id, store, action, district, source_row, matched_place_id, raw FROM actions ORDER BY rowid').all().map((r) => ({ ...r })),
  )
  assert.deepEqual(
    normalized.likesEntries,
    db.prepare('SELECT id, name, normalized_name, district, likes, source_row FROM likes_entries ORDER BY rowid').all().map((r) => ({ ...r })),
  )
  assert.deepEqual(
    normalized.aboutNotes,
    db.prepare('SELECT id, kind, position, payload FROM about_notes ORDER BY id').all().map((r) => ({ ...r })),
  )
  assert.deepEqual(
    stripTimes(normalized.shops),
    stripTimes(db.prepare('SELECT * FROM shops').all()),
  )
  assert.deepEqual(
    stripTimes(normalized.recommendations, ['published_at']),
    stripTimes(db.prepare('SELECT * FROM recommendations').all(), ['published_at']),
  )
  assert.deepEqual(
    stripTimes(normalized.reports, ['published_at']),
    stripTimes(db.prepare('SELECT * FROM reports').all(), ['published_at']),
  )
}

test('d1/0001_init.sql is the single v2 schema source of truth (25 tables + 2 views, no PRAGMA/BEGIN/COMMIT, idempotent)', () => {
  const d1Sql = readFileSync(d1InitPath, 'utf8')

  assert.equal(existsSync(fileURLToPath(new URL('../schema-v2.sql', import.meta.url))), false, 'duplicate schema-v2.sql must not exist')
  assert.ok(!/^\s*PRAGMA\b/im.test(d1Sql), '0001_init.sql must not contain PRAGMA statements')
  assert.ok(!/^\s*(?:BEGIN|COMMIT|ROLLBACK)\b/im.test(d1Sql), '0001_init.sql must not contain transaction statements')

  const d1Meta = inspectSchema(d1Sql)
  assert.equal(d1Meta.tables.length, 25)
  assert.deepEqual(d1Meta.tables, [...TABLE_INSERT_ORDER].sort())
  assert.deepEqual(d1Meta.views, ['shop_stats', 'user_contribution_stats'])
  assert.ok(d1Meta.indexes.includes('idx_guest_recommendation_votes_rec'))
  assert.ok(d1Meta.indexes.includes('idx_shop_checkins_shop'))
  assert.ok(d1Meta.indexes.includes('ux_recommendations_sheet_row'))
  assert.ok(d1Meta.indexes.includes('ux_reports_sheet_row'))

  const d1Dir = fileURLToPath(new URL('../d1', import.meta.url))
  const entries = readdirSync(d1Dir)
  assert.ok(entries.length >= 1)
  assert.ok(entries.every((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name)))

  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(d1Sql)
    db.exec(d1Sql)
  } finally {
    db.close()
  }
})

test('guest_recommendation_votes, legacy_shop_votes, and shop_checkins enforce CHECK constraints and aggregate in shop_stats', () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(readFileSync(d1InitPath, 'utf8'))
    db.prepare("INSERT INTO users(id, display_name, role) VALUES ('u1', '测试成员', 'member')").run()
    db.prepare("INSERT INTO shops(id, name, normalized_name, category, status, origin) VALUES ('s1', '测试店', '测试店', 'food', 'active', 'sheet')").run()
    db.prepare("INSERT INTO recommendations(id, shop_id, origin, user_id, dishes, status) VALUES ('r1', 's1', 'user', 'u1', '测试菜', 'published')").run()

    db.prepare("INSERT INTO recommendation_votes(user_id, recommendation_id, value) VALUES ('u1', 'r1', 1)").run()
    db.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('gh1', 'r1', 1)").run()
    db.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('gh2', 'r1', -1)").run()
    db.prepare("INSERT INTO legacy_shop_votes(user_id, shop_id, value) VALUES ('u1', 's1', -1)").run()

    db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('user:u1', 's1', 'u1')").run()
    db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:gh1', 's1', NULL)").run()

    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:', 's1', NULL)").run())
    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('user:wrong', 's1', 'u1')").run())
    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:gh2', 's1', 'u1')").run())
    assert.throws(() => db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('user:u1', 's1', NULL)").run())

    const stats = db.prepare(`
      SELECT site_like_count, site_dislike_count, legacy_like_count, legacy_dislike_count, site_checkin_count
      FROM shop_stats WHERE shop_id = ?
    `).get('s1')
    assert.equal(stats.site_like_count, 2)
    assert.equal(stats.site_dislike_count, 2)
    assert.equal(stats.legacy_like_count, 0)
    assert.equal(stats.legacy_dislike_count, 1)
    assert.equal(stats.site_checkin_count, 2)
  } finally {
    db.close()
  }
})

test('export-d1.mjs produces D1-safe sync SQL with BRAND_ALIASES stubs, hidden shop resurrection, cleared app_meta cleanup, and unified search_text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-sync-'))
  const d1Path = join(dir, 'd1-sim.sqlite')
  try {
    const d1 = new DatabaseSync(d1Path)
    d1.exec('PRAGMA foreign_keys = ON')
    d1.exec(readFileSync(d1InitPath, 'utf8'))

    const initial = exportD1Sql({ sourcePath: fixturePath, syncTs: '2026-12-30T01:00:00.000Z' })
    assert.equal(initial.counts.shops, 12)
    assert.equal(initial.counts.totalShops, 13)
    assert.equal(initial.counts.aliasStubShops, 1)
    assert.equal(initial.counts.recommendations, 11)
    assert.equal(initial.counts.reports, 5)
    executeD1Statements(d1, initial.sql)

    const targetShopId = d1.prepare("SELECT shop_id FROM recommendations WHERE id = 'tFutian-2'").get().shop_id
    const orphanShopId = d1.prepare("SELECT shop_id FROM recommendations WHERE id = 'tFutian-3'").get().shop_id
    const keptShopId = d1.prepare("SELECT shop_id FROM recommendations WHERE id = 'tNanshan-2'").get().shop_id
    const mergedShopId = d1.prepare("SELECT shop_id FROM recommendations WHERE id = 'tOutside-2'").get().shop_id

    // Seed community, guest, review, auth tables + custom runtime meta + admin-merged shop.
    d1.prepare("INSERT INTO app_meta(key, value) VALUES ('last_sync_at', '2026-12-30T01:00:00.000Z')").run()
    d1.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-d1', 'D1测试推荐人', 'member')").run()
    d1.prepare(`
      INSERT INTO recommendations(
        id, shop_id, origin, user_id, recommender_name, dishes, notes, sort_order, status, published_at
      ) VALUES ('rec-u1', ?, 'user', 'u-d1', 'D1测试推荐人', '用户独家菜品AA', ?, 999, 'published', '2026-12-30T01:05:00.000Z')
    `).run(targetShopId, JSON.stringify(['用户备注换行\n第二行']))
    d1.prepare(`
      INSERT INTO recommendations(
        id, shop_id, origin, user_id, recommender_name, dishes, notes, sort_order, status, published_at
      ) VALUES ('rec-u2', ?, 'user', 'u-d1', 'D1测试推荐人', '孤儿店保留菜BB', '["仍需可搜"]', 1000, 'published', '2026-12-30T01:06:00.000Z')
    `).run(keptShopId)
    d1.prepare("INSERT INTO recommendation_votes(user_id, recommendation_id, value) VALUES ('u-d1', 'tFutian-2', 1)").run()
    d1.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('d1_guest_1', 'tFutian-2', -1)").run()
    d1.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:d1_guest_1', ?, NULL)").run(targetShopId)
    d1.prepare("INSERT INTO shop_reviews(id, shop_id, user_id, content) VALUES ('rev-1', ?, 'u-d1', '好吃推荐')").run(targetShopId)
    d1.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(targetShopId, mergedShopId)

    // Verify multiline address link and BRAND_ALIASES stub.
    const linkShop = d1.prepare("SELECT address FROM shops WHERE name = '测试带地图链接小馆'").get()
    assert.ok(linkShop.address.includes('\nhttps://j.map.baidu.com/1e/testMap'))
    const aliasStub = d1.prepare("SELECT status, merged_into FROM shops WHERE name = '1点点'").get()
    assert.equal(aliasStub.status, 'merged')

    // Mutate snapshot: update tFutian-2, remove tFutian-3 & tNanshan-2, clear summary_note, rename 宝安区 sheet.id.
    const modified = JSON.parse(readFileSync(fixturePath, 'utf8'))
    const futian = modified.sheets.find((s) => s.name === '福田区')
    futian.rows[1][4] = { v: '推荐人甲D1更新' }
    futian.rows[2] = []
    modified.sheets.find((s) => s.name === '南山区').rows[1] = []
    modified.sheets.find((s) => s.name === '数据总结').rows[1] = []
    modified.sheets.find((s) => s.name === '宝安区').id = 'tBaoanNew'
    modified.tabs.find((t) => t.name === '宝安区').id = 'tBaoanNew'
    const modPath = join(dir, 'mod.json')
    writeFileSync(modPath, JSON.stringify(modified))

    const sync2 = exportD1Sql({ sourcePath: modPath, syncTs: '2026-12-30T02:00:00.000Z' })
    executeD1Statements(d1, sync2.sql)
    executeD1Statements(d1, sync2.sql)

    assert.equal(d1.prepare("SELECT value FROM app_meta WHERE key = 'summary_note'").get(), undefined, 'cleared summary_note must be deleted in D1 sync')
    assert.equal(d1.prepare("SELECT value FROM app_meta WHERE key = 'last_sync_at'").get().value, '2026-12-30T01:00:00.000Z')
    assert.equal(d1.prepare("SELECT recommender_name FROM recommendations WHERE id = 'tFutian-2'").get().recommender_name, '推荐人甲D1更新')
    assert.equal(d1.prepare("SELECT status FROM recommendations WHERE id = 'tFutian-3'").get().status, 'hidden')
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(orphanShopId).status, 'hidden')
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(keptShopId).status, 'active')
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(mergedShopId).status, 'merged')
    assert.equal(d1.prepare('SELECT merged_into FROM shops WHERE id = ?').get(mergedShopId).merged_into, targetShopId)

    // Community/guest/review rows preserved intact.
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM recommendation_votes').get().n, 1)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM guest_recommendation_votes').get().n, 1)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM shop_checkins').get().n, 1)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM shop_reviews').get().n, 1)

    // Unified search_text verification (matching formatUserRecommendationSearchText).
    const expectedTerms = formatUserRecommendationSearchText(
      { dishes: '用户独家菜品AA', recommender_name: 'D1测试推荐人', notes: ['用户备注换行\n第二行'] },
      'food',
    )
    const targetSearch = d1.prepare('SELECT search_text FROM shops WHERE id = ?').get(targetShopId).search_text
    assert.ok(targetSearch.includes(expectedTerms), `expected D1 search_text to include unified terms: ${expectedTerms}`)
    assert.equal(targetSearch.split('用户独家菜品aa').length - 1, 1)

    const keptSearch = d1.prepare('SELECT search_text FROM shops WHERE id = ?').get(keptShopId).search_text
    assert.ok(keptSearch.includes('孤儿店保留菜bb'))
    assert.ok(keptSearch.includes('d1测试推荐人'))
    assert.ok(!keptSearch.includes('清淡鲜甜'))

    // P1-2: Hidden orphanShopId MUST resurrect to 'active' when source row reappears, while admin-merged stays 'merged'!
    const sync3 = exportD1Sql({ sourcePath: fixturePath, syncTs: '2026-12-30T03:00:00.000Z' })
    executeD1Statements(d1, sync3.sql)
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(orphanShopId).status, 'active', 'hidden shop must resurrect on D1 sync')
    assert.equal(d1.prepare('SELECT status FROM shops WHERE id = ?').get(mergedShopId).status, 'merged', 'merged shop must stay merged on D1 sync')
    assert.ok(d1.prepare("SELECT value FROM app_meta WHERE key = 'summary_note'").get()?.value)

    assert.deepEqual(d1.prepare('PRAGMA foreign_key_check').all(), [])
    d1.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('d1-create-user.mjs emits hash-only SQL compatible with community.mjs loginWithCode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-user-'))
  const dbPath = join(dir, 'd1-user.sqlite')
  try {
    const created = generateCreateUserSql({
      displayName: '云端管理员',
      role: 'admin',
      label: 'D1 初始化',
    })
    assert.ok(created.inviteCode.startsWith('szms-'))
    assert.ok(!created.sql.includes(created.inviteCode), 'SQL must NEVER contain plaintext invite code')
    assert.ok(created.sql.includes(created.invite.codeHash), 'SQL must contain SHA-256 code hash')
    assert.ok(!/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA)\b/im.test(created.sql))

    const db = new DatabaseSync(dbPath)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(readFileSync(d1InitPath, 'utf8'))
    executeD1Statements(db, created.sql)
    db.close()

    const store = createCommunityStore(dbPath)
    try {
      const login = await store.loginWithCode(created.inviteCode)
      assert.ok(login)
      assert.equal(login.user.id, created.user.id)
      assert.equal(login.user.displayName, '云端管理员')
      assert.equal(login.user.role, 'admin')
    } finally {
      store.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backup-format.mjs and d1-backup.mjs round-trip all 25 tables including merged_into chains, auth, reviews, and guest data', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-backup-'))
  const srcDbPath = join(dir, 'src.sqlite')
  const restoredD1Path = join(dir, 'restored-d1.sqlite')
  const restoredLocalPath = join(dir, 'restored-local.sqlite')
  try {
    buildV2Database({ sourcePath: fixturePath, dbPath: srcDbPath })
    const store = createCommunityStore(srcDbPath)
    let admin
    try {
      admin = await store.createUserWithCode({ displayName: '备份管理员', role: 'admin', label: '主管理员' })
      await store.loginWithCode(admin.inviteCode)
      await store.loginWithWechat({
        channel: 'service_account',
        appId: 'wx-backup',
        openid: 'open-backup',
        unionid: 'union-backup',
        nickname: '微信备份测试',
      })
      await store.createOAuthState({ channel: 'service_account', mode: 'login' })
    } finally {
      store.close()
    }

    const db = new DatabaseSync(srcDbPath)
    db.exec('PRAGMA foreign_keys = ON')
    const shops = db.prepare("SELECT id FROM shops WHERE origin = 'sheet' AND status = 'active' ORDER BY id ASC LIMIT 3").all()
    const [shopA, shopB, shopC] = shops.map((r) => r.id)
    const recC = db.prepare('SELECT id FROM recommendations WHERE shop_id = ? LIMIT 1').get(shopC)?.id
      ?? db.prepare("SELECT id FROM recommendations WHERE origin = 'sheet' LIMIT 1").get().id
    db.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(shopC, shopA)
    db.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(shopA, shopB)
    db.prepare('INSERT INTO recommendation_votes(user_id, recommendation_id, value) VALUES (?, ?, 1)').run(admin.user.id, recC)
    db.prepare("INSERT INTO guest_recommendation_votes(guest_hash, recommendation_id, value) VALUES ('guest_abc', ?, -1)").run(recC)
    db.prepare('INSERT INTO legacy_shop_votes(user_id, shop_id, value) VALUES (?, ?, 1)').run(admin.user.id, shopC)
    db.prepare('INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES (?, ?, ?)').run(`user:${admin.user.id}`, shopC, admin.user.id)
    db.prepare("INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:guest_abc', ?, NULL)").run(shopC)
    db.prepare("INSERT INTO shop_reviews(id, shop_id, user_id, content) VALUES ('rev-bak-1', ?, ?, '备份文字评价')").run(shopC, admin.user.id)
    db.prepare("INSERT INTO source_commenter_accounts(normalized_name, author_name, user_id) VALUES ('追评测试人', '追评测试人', ?)").run(admin.user.id)
    db.prepare("INSERT INTO source_reviews(id, user_id, shop_id, recommendation_id, author_name, content) VALUES ('sr-bak-1', ?, ?, ?, '追评测试人', '追评备份测试')").run(admin.user.id, shopC, recC)
    db.prepare(`
      INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
      VALUES (?, 'merge_shop', 'shop', ?, '{"note":"merge test"}')
    `).run(admin.user.id, shopA)
    db.close()

    const payload = await exportSqliteToBackupPayload(srcDbPath)
    assert.equal(payload.format, BACKUP_FORMAT)
    assert.equal(payload.formatVersion, BACKUP_FORMAT_VERSION)
    assert.equal(payload.schemaVersion, SCHEMA_VERSION)
    assert.equal(payload.tableOrder.length, 25)
    assert.deepEqual(payload.tableOrder, [...TABLE_INSERT_ORDER])

    const verified = await verifyBackupPayload(payload)
    assert.equal(verified.ok, true, `expected valid backup, errors: ${verified.errors.join(', ')}`)

    const tampered = structuredClone(payload)
    tampered.tables.users[0].display_name = '被篡改'
    const badCheck = await verifyBackupPayload(tampered)
    assert.equal(badCheck.ok, false)
    assert.ok(badCheck.errors.some((err) => /tablesSha256/.test(err)))

    const sqlOut = await backupPayloadToD1Sql(payload)
    const d1 = new DatabaseSync(restoredD1Path)
    d1.exec('PRAGMA foreign_keys = ON')
    d1.exec(readFileSync(d1InitPath, 'utf8'))
    executeD1Statements(d1, sqlOut.sql)
    executeD1Statements(d1, sqlOut.sql)
    assert.deepEqual(d1.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(d1.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    d1.close()

    const reExported = await exportSqliteToBackupPayload(restoredD1Path)
    assert.equal(reExported.integrity.tablesSha256, payload.integrity.tablesSha256)

    const restored = await restoreBackupToSqlite(payload, restoredLocalPath)
    assert.equal(restored.tablesSha256, payload.integrity.tablesSha256)
    const checkWal = new DatabaseSync(restoredLocalPath, { readOnly: true })
    try {
      assert.equal(checkWal.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
    } finally {
      checkWal.close()
    }
    const { extractInitStatements } = await import('../scripts/_sqlite.mjs')
    assert.throws(() => extractInitStatements(['nonexistent_table_xyz']), /未找到以下 DDL 对象.*nonexistent_table_xyz/)
    const reExportedLocal = await exportSqliteToBackupPayload(restoredLocalPath)
    assert.equal(reExportedLocal.integrity.tablesSha256, payload.integrity.tablesSha256)

    const key = formatBackupKey(new Date('2026-12-30T06:30:00.123Z'))
    assert.equal(key, 'backups/szms-20261230T063000123Z.json')
    assert.equal(isBackupKey(key), true)
    assert.equal(isBackupKey('snapshots/sheet-data.json'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('d1-upgrade-sql.mjs upgrades pre-d038e1e pilot DB (preserving admin account & votes) and upstream-d038e1e DB cleanly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-upgrade-'))
  const pilotPath = join(dir, 'pilot-old.sqlite')
  const upstreamPath = join(dir, 'upstream.sqlite')
  try {
    // 1. Simulate a pre-d038e1e 19-table D1 database (`votes` + `guest_votes` + `shop_checkins`).
    const pilot = new DatabaseSync(pilotPath)
    pilot.exec('PRAGMA foreign_keys = ON')
    pilot.exec(readFileSync(d1InitPath, 'utf8'))
    pilot.exec(`
      DROP VIEW shop_stats;
      DROP TABLE auth_identities; DROP TABLE oauth_states;
      DROP TABLE recommendation_votes; DROP TABLE guest_recommendation_votes; DROP TABLE legacy_shop_votes;
      DROP TABLE shop_reviews; DROP TABLE source_reviews; DROP TABLE source_commenter_accounts;
      CREATE TABLE votes (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE, value INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, shop_id));
      CREATE TABLE guest_votes (guest_hash TEXT NOT NULL, shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE, value INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (guest_hash, shop_id));
    `)
    const adminHash = createHash('sha256').update('pilot-test-secret-code').digest('hex')
    pilot.exec(`
      INSERT INTO users(id, display_name, role) VALUES ('u-pilot-admin', 'admin', 'admin');
      INSERT INTO invite_codes(id, user_id, code_hash, label) VALUES ('inv-pilot', 'u-pilot-admin', '${adminHash}', '试点管理员');
      INSERT INTO shops(id, name, category, scope, origin) VALUES ('s-one', '单菜店', 'food', 'branch', 'sheet');
      INSERT INTO recommendations(id, shop_id, origin, source_tab, source_row, dishes, status) VALUES ('r-one', 's-one', 'sheet', '福田区', 99, '测试菜', 'published');
      INSERT INTO votes(user_id, shop_id, value) VALUES ('u-pilot-admin', 's-one', 1);
      INSERT INTO guest_votes(guest_hash, shop_id, value) VALUES ('gh-pilot', 's-one', -1);
      INSERT INTO shop_checkins(actor_key, shop_id, user_id) VALUES ('guest:gh-pilot', 's-one', NULL);
    `)

    const upgradePre = generateD1UpgradeSql({ from: 'pre-d038e1e' })
    executeD1Statements(pilot, upgradePre.sql)

    assert.equal(pilot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='votes'").get(), undefined)
    assert.equal(pilot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_votes'").get(), undefined)
    assert.equal(pilot.prepare('SELECT COUNT(*) AS n FROM recommendation_votes').get().n, 1)
    assert.equal(pilot.prepare('SELECT COUNT(*) AS n FROM guest_recommendation_votes').get().n, 1)
    assert.equal(pilot.prepare('SELECT COUNT(*) AS n FROM shop_checkins').get().n, 1)
    const stats = pilot.prepare("SELECT site_like_count, site_dislike_count, site_checkin_count FROM shop_stats WHERE shop_id = 's-one'").get()
    assert.equal(stats.site_like_count, 1)
    assert.equal(stats.site_dislike_count, 1)
    assert.equal(stats.site_checkin_count, 1)
    assert.deepEqual(pilot.prepare('PRAGMA foreign_key_check').all(), [])

    // Syncing Route 2 fixture onto the upgraded pilot DB succeeds and preserves admin!
    const syncOut = exportD1Sql({ sourcePath: fixturePath, syncTs: '2026-12-30T04:00:00.000Z' })
    executeD1Statements(pilot, syncOut.sql)
    pilot.close()

    const store = createCommunityStore(pilotPath)
    try {
      const login = await store.loginWithCode('pilot-test-secret-code')
      assert.ok(login)
      assert.equal(login.user.displayName, 'admin')
      assert.equal(login.user.role, 'admin')
    } finally {
      store.close()
    }

    // 2. Additive upgrade from upstream d038e1e.
    const up = new DatabaseSync(upstreamPath)
    up.exec('PRAGMA foreign_keys = ON')
    up.exec(readFileSync(d1InitPath, 'utf8'))
    up.exec('DROP VIEW shop_stats; DROP TABLE guest_recommendation_votes; DROP TABLE shop_checkins;')
    const upgradeUp = generateD1UpgradeSql({ from: 'upstream-d038e1e' })
    executeD1Statements(up, upgradeUp.sql)
    assert.ok(up.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='guest_recommendation_votes'").get())
    assert.ok(up.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='shop_checkins'").get())
    assert.ok(up.prepare("SELECT sql FROM sqlite_master WHERE type='view' AND name='shop_stats'").get().sql.includes('site_checkin_count'))
    up.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-all.mjs upgrades a legacy pre-d038e1e local VPS DB in one step with one backup and rejects v1 DB', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-migrate-all-'))
  const oldVpsPath = join(dir, 'old-vps.sqlite')
  const v1Path = join(dir, 'v1.sqlite')
  const backupDir = join(dir, 'backups')
  try {
    buildDatabase({ sourcePath: fixturePath, dbPath: v1Path })
    assert.throws(() => migrateVotes({ dbPath: v1Path, backup: true, backupDir }), /缺少 shops\/recommendations/)
    assert.equal(existsSync(backupDir) ? readdirSync(backupDir).length : 0, 0)

    buildV2Database({ sourcePath: fixturePath, dbPath: oldVpsPath })
    const oldDb = new DatabaseSync(oldVpsPath)
    oldDb.exec('PRAGMA foreign_keys = OFF')
    oldDb.exec(`
      DROP VIEW shop_stats;
      DROP TABLE auth_identities;
      DROP TABLE oauth_states;
      DROP TABLE shop_reviews;
      DROP TABLE source_reviews;
      DROP TABLE source_commenter_accounts;
      DROP TABLE recommendation_votes;
      DROP TABLE guest_recommendation_votes;
      DROP TABLE legacy_shop_votes;
      DROP TABLE shop_checkins;
      CREATE TABLE votes (
        user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
        value INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (user_id, shop_id)
      );
    `)
    const singleShop = oldDb.prepare(`
      SELECT shop_id FROM recommendations WHERE status = 'published'
      GROUP BY shop_id HAVING COUNT(*) = 1 LIMIT 1
    `).get().shop_id
    oldDb.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-vps', '旧站用户', 'member')").run()
    oldDb.prepare('INSERT INTO votes(user_id, shop_id, value) VALUES (?, ?, 1)').run('u-vps', singleShop)
    oldDb.close()

    const first = migrateAll({ dbPath: oldVpsPath, backup: true, backupDir })
    assert.equal(first.changed, true)
    assert.ok(first.backup && existsSync(first.backup))
    assert.equal(readdirSync(backupDir).filter((n) => n.endsWith('.sqlite')).length, 1, 'migrate-all must take only 1 backup')

    const second = migrateAll({ dbPath: oldVpsPath, backup: true, backupDir })
    assert.equal(second.changed, false)

    const upgraded = new DatabaseSync(oldVpsPath, { readOnly: true })
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM recommendation_votes').get().n, 1)
    assert.equal(upgraded.prepare('SELECT site_like_count, site_checkin_count FROM shop_stats WHERE shop_id = ?').get(singleShop).site_like_count, 1)
    upgraded.close()

    const crlfSchema = join(dir, 'crlf-schema.sql')
    writeFileSync(crlfSchema, readFileSync(d1InitPath, 'utf8').replace(/\n/g, '\r\n'))
    assert.match(extractShopStatsViewDefinition(crlfSchema), /^CREATE VIEW(?:\s+IF NOT EXISTS)?\s+shop_stats/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sheet-codec handles >=2^31 varints without infinite loop, decodes multi-block payloads, and matches Web DecompressionStream', async () => {
  const malicious = Uint8Array.from([0x0a, 0x80, 0x80, 0x80, 0x80, 0x08, 0x01, 0x02])
  assert.deepEqual(walk(malicious), [])

  const bigVal = Uint8Array.from([0x08, 0x87, 0x80, 0x80, 0x80, 0x10])
  const parsedBig = walk(bigVal)
  assert.equal(parsedBig.length, 1)
  assert.equal(parsedBig[0][2], 4294967303)

  const encodeVarint = (num) => {
    const out = []
    let v = BigInt(num)
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n))
      v >>= 7n
    }
    out.push(Number(v))
    return Uint8Array.from(out)
  }
  const fieldBytes = (fn, bytes) => Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(bytes.length), bytes])
  const fieldInt = (fn, num) => Buffer.concat([encodeVarint((fn << 3) | 0), encodeVarint(num)])
  const makeBlock = (row, col, text) => {
    const sstStr = fieldBytes(1, fieldBytes(1, Buffer.from(text, 'utf8')))
    const cellPayload = Buffer.concat([fieldInt(1, 4), fieldBytes(2, fieldInt(1, 0))])
    const cell = fieldBytes(6, Buffer.concat([fieldInt(1, row), fieldInt(2, col), fieldBytes(3, cellPayload)]))
    const sheetData = Buffer.concat([fieldBytes(5, sstStr), cell])
    const cellBlob = fieldBytes(19, sheetData)
    const innerEntry = fieldBytes(5, Buffer.concat([fieldInt(1, 18), fieldBytes(2, cellBlob)]))
    const outer = fieldBytes(1, innerEntry)
    return { related_sheet: zlib.deflateSync(outer).toString('base64') }
  }

  const fakeOpendoc = {
    clientVars: {
      title: '测试多块表',
      collab_client_vars: {
        padSubId: 'tabMulti',
        header: [{ d: [] }],
        initialAttributedText: {
          text: [{ block_datas: [makeBlock(0, 0, '第一块A1'), makeBlock(1, 0, '第二块A2')] }],
        },
      },
    },
  }

  const syncRes = parseSheetPayload(fakeOpendoc)
  const webRes = await parseSheetPayloadAsync(fakeOpendoc)
  assert.equal(syncRes.grid.get('0,0')?.value, '第一块A1')
  assert.equal(syncRes.grid.get('1,0')?.value, '第二块A2')
  assert.equal(webRes.grid.get('0,0')?.value, '第一块A1')
  assert.equal(webRes.grid.get('1,0')?.value, '第二块A2')
})

test('fetch-sheet helpers prevent double-unescaping, prioritize user cookies, and reject missing padSub', () => {
  assert.equal(decodeEntities('&amp;lt;tag&amp;gt; &quot;hi&quot; &#39;x&#39;'), '&lt;tag&gt; "hi" \'x\'')
  assert.equal(mergeCookies('sid=anon; keep=1', 'sid=real_user; extra=2'), 'sid=real_user; keep=1; extra=2')
  assert.throws(() => validateTabResponse({ padSub: '' }, 't1'), /缺少 padSubId/)
  assert.throws(() => validateTabResponse({ padSub: 'wrong' }, 't1'), /而不是请求的 t1/)
  assert.doesNotThrow(() => validateTabResponse({ padSub: 't1' }, 't1'))
})

test('CLI flag parsing rejects missing values and supports --flag=value', () => {
  assert.throws(() => parseCreateUserArgs(['--name', '--role', 'admin']), /缺少取值/)
  const parsed = parseCreateUserArgs(['--name=测试管', '--role=reviewer', '--label=测试'])
  assert.equal(parsed.name, '测试管')
  assert.equal(parsed.role, 'reviewer')
  assert.equal(parsed.label, '测试')
  assert.equal(sqlLiteral("a'b"), "'a''b'")
  assert.match(sqlLiteral('line1\nline2'), /^CAST\(X'[0-9a-f]+' AS TEXT\)$/)
  assert.ok(SOURCE_APP_META_KEYS.includes('summary_note'))
})

test('database/lib/*.mjs modules contain zero node:* imports (Cloudflare Workers pure-Web safe)', () => {
  const libDir = fileURLToPath(new URL('../lib', import.meta.url))
  const files = readdirSync(libDir).filter((name) => name.endsWith('.mjs')).sort()
  assert.ok(files.includes('backup-format.mjs'))
  assert.ok(files.includes('sheet-codec-web.mjs'))
  assert.ok(files.includes('sheet-fetch-web.mjs'))
  assert.ok(files.includes('sheet-normalize.mjs'))
  for (const name of files) {
    const code = readFileSync(join(libDir, name), 'utf8')
    assert.ok(!/from\s+['"]node:/.test(code), `database/lib/${name} must not import node:*`)
    assert.ok(!/import\s*\(\s*['"]node:/.test(code), `database/lib/${name} must not dynamically import node:*`)
    assert.ok(!/\.localeCompare\s*\(/.test(code), `database/lib/${name} must not use locale-dependent localeCompare()`)
  }
})

test('sheet-fetch-web.mjs fetches all tabs with cookie priority and aborts on any tab/padSub error', async () => {
  assert.equal(DEFAULT_DOC_ID, 'DR1h3c3drWVZIUkN3')
  assert.equal(fetchSheetSnapshot, fetchSheetWeb)

  const seenCookies = []
  const tabsJson = JSON.stringify([
    { id: 't1', name: '表一', hidden: false, type: 'grid' },
    { id: 't2', name: '表二', hidden: false, type: 'grid' },
  ])
  const encodedTabs = tabsJson.replaceAll('"', '&quot;')
  const mockFetch = async (url, init) => {
    seenCookies.push({ url, cookie: init?.headers?.Cookie ?? '' })
    if (url.includes('/sheet/')) {
      return new Response(`<div id="footerDomStr">${encodedTabs}</div>`, {
        status: 200,
        headers: { 'set-cookie': 'sid=anon; Path=/' },
      })
    }
    const tab = new URL(url).searchParams.get('tab')
    return new Response(
      buildEncodedOpendocJsonp({
        title: '测试同步表',
        padSub: tab,
        cells: [[0, 0, `${tab}-A1`], [1, 1, `${tab}-B2`]],
      }),
      { status: 200 },
    )
  }

  const snap = await fetchSheetSnapshot({
    docId: 'DOC_TEST',
    cookie: 'sid=user_override; token=xyz',
    fetchImpl: mockFetch,
    timeoutMs: 5000,
  })
  assert.equal(snap.docId, 'DOC_TEST')
  assert.equal(snap.sheets.length, 2)
  assert.equal(snap.sheets[0].rows[0][0].v, 't1-A1')
  assert.equal(snap.sheets[1].rows[1][1].v, 't2-B2')
  assert.ok(seenCookies[0].cookie.includes('sid=user_override'))
  assert.ok(!seenCookies[1].cookie.includes('sid=anon'))

  const badPadSubFetch = async (url) => {
    if (url.includes('/sheet/')) return new Response(`<div id="footerDomStr">${encodedTabs}</div>`, { status: 200 })
    return new Response(buildEncodedOpendocJsonp({ title: '测试', padSub: 't1', cells: [[0, 0, 'x']] }), { status: 200 })
  }
  await assert.rejects(() => fetchSheetSnapshot({ docId: 'DOC_TEST', fetchImpl: badPadSubFetch }), /表二.*t1.*t2/)
})

test('sheet-normalize.mjs matches build-v2.mjs table-by-table, rejects missing PLACE_TABS, and is locale-independent across C vs zh_CN', async () => {
  assert.equal(normalizeSheetToV2, normalizeSheetSnapshot)

  const dir = mkdtempSync(join(tmpdir(), 'szms-norm-fixture-'))
  const dbPath = join(dir, 'v2.sqlite')
  try {
    const rawSnap = JSON.parse(readFileSync(fixturePath, 'utf8'))
    const built = buildV2Database({ sourcePath: fixturePath, dbPath })
    const normalized = await normalizeSheetToV2(rawSnap, { importedAt: '2026-12-30T03:00:00.000Z' })

    assert.equal(normalized.contentHash, built.contentHash)
    assert.equal(await computeSourceContentHash(normalized), normalized.contentHash)
    assert.equal(normalized.counts.shops, built.shops)
    assert.equal(normalized.counts.totalShops, built.totalShops)
    assert.equal(normalized.counts.aliasStubShops, 1)

    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      assertNormalizedMatchesSqlite(normalized, db)
    } finally {
      db.close()
    }

    // Volatile timestamps do not alter contentHash; real edits do.
    const normalizedAgain = await normalizeSheetToV2(
      { ...structuredClone(rawSnap), exportedAt: '2099-01-01T12:34:56.789Z' },
      { importedAt: '2099-01-02T00:00:00.000Z' },
    )
    assert.equal(normalizedAgain.contentHash, normalized.contentHash)

    const edited = structuredClone(rawSnap)
    edited.sheets.find((s) => s.name === '福田区').rows[1][3] = { v: '牛腩饭（改菜测试）' }
    assert.notEqual((await normalizeSheetToV2(edited)).contentHash, normalized.contentHash)

    // Missing required summary tab OR missing PLACE_TABS aborts cleanly.
    const missingSummary = { ...structuredClone(rawSnap), sheets: rawSnap.sheets.filter((s) => s.name !== '数据总结') }
    await assert.rejects(() => normalizeSheetToV2(missingSummary), /missing expected tabs/)

    const missingDistrict = { ...structuredClone(rawSnap), sheets: rawSnap.sheets.filter((s) => s.name !== '福田区') }
    await assert.rejects(() => normalizeSheetToV2(missingDistrict), /缺少必需的内容子表.*福田区/)

    const emptySummaryRows = structuredClone(rawSnap)
    delete emptySummaryRows.sheets.find((s) => s.name === '数据总结').rows
    assert.deepEqual((await normalizeSheetToV2(emptySummaryRows)).aboutNotes, [])

    // P2-1: Cross-locale determinism test in real subprocesses (LANG=C vs LANG=zh_CN.UTF-8).
    const hashScript = `
      import { readFileSync } from 'node:fs';
      import { normalizeSheetToV2 } from './database/lib/sheet-normalize.mjs';
      const snap = JSON.parse(readFileSync(${JSON.stringify(fixturePath)}, 'utf8'));
      const res = await normalizeSheetToV2(snap);
      process.stdout.write(res.contentHash);
    `
    const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
    const hashC = execFileSync(process.execPath, ['--input-type=module', '-e', hashScript], {
      cwd: repoRoot,
      env: { ...process.env, LANG: 'C', LC_ALL: 'C' },
      encoding: 'utf8',
    })
    const hashZh = execFileSync(process.execPath, ['--input-type=module', '-e', hashScript], {
      cwd: repoRoot,
      env: { ...process.env, LANG: 'zh_CN.UTF-8', LC_ALL: 'zh_CN.UTF-8' },
      encoding: 'utf8',
    })
    assert.equal(hashC, normalized.contentHash)
    assert.equal(hashZh, normalized.contentHash)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('import-source.mjs and export-d1.mjs store source_content_hash and skip writes/backups when unchanged (--if-changed)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-if-changed-'))
  const dbPath = join(dir, 'runtime.sqlite')
  const backupDir = join(dir, 'backups')
  const copySnapPath = join(dir, 'snap-copy.json')
  const changedSnapPath = join(dir, 'snap-changed.json')
  const outSqlPath = join(dir, 'sync.sql')
  const hashFile = join(dir, 'last-hash.txt')
  try {
    const built = buildV2Database({ sourcePath: fixturePath, dbPath })
    assert.match(built.contentHash, /^[0-9a-f]{64}$/)

    const copySnap = JSON.parse(readFileSync(fixturePath, 'utf8'))
    copySnap.exportedAt = '2027-01-01T00:00:00.000Z'
    writeFileSync(copySnapPath, JSON.stringify(copySnap))

    const skippedImport = importSourceDatabase({
      sourcePath: copySnapPath,
      dbPath,
      backup: true,
      backupDir,
      ifChanged: true,
    })
    assert.equal(skippedImport.changed, false)
    assert.equal(skippedImport.skipped, true)
    assert.equal(skippedImport.contentHash, built.contentHash)
    assert.equal(existsSync(backupDir) ? readdirSync(backupDir).length : 0, 0)

    const exp1 = exportD1Sql({ sourcePath: fixturePath, outPath: outSqlPath, hashFile, ifChanged: true })
    assert.equal(exp1.changed, true)
    assert.equal(exp1.skipped, false)
    assert.equal(readFileSync(hashFile, 'utf8').trim(), built.contentHash)

    const exp2 = exportD1Sql({ sourcePath: copySnapPath, outPath: outSqlPath, hashFile, ifChanged: true })
    assert.equal(exp2.changed, false)
    assert.equal(exp2.skipped, true)
    assert.equal(exp2.statementCount, 0)

    const changedSnap = structuredClone(copySnap)
    changedSnap.sheets.find((s) => s.name === '福田区').rows[1][5] = { v: '分量很足且更新了备注' }
    writeFileSync(changedSnapPath, JSON.stringify(changedSnap))

    const appliedImport = importSourceDatabase({
      sourcePath: changedSnapPath,
      dbPath,
      backup: true,
      backupDir,
      ifChanged: true,
    })
    assert.equal(appliedImport.changed, true)
    assert.equal(appliedImport.skipped, false)
    assert.notEqual(appliedImport.contentHash, built.contentHash)
    assert.ok(appliedImport.backup && existsSync(appliedImport.backup))

    const exp3 = exportD1Sql({ sourcePath: changedSnapPath, outPath: outSqlPath, hashFile, ifChanged: true })
    assert.equal(exp3.changed, true)
    assert.equal(exp3.contentHash, appliedImport.contentHash)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('live snapshot: sheet-normalize.mjs & export-d1.mjs match build-v2.mjs row-for-row across all 11 content tables of DR1h3c3drWVZIUkN3', {
  skip: !existsSync(liveSourcePath) && '缺少本地 database/source/sheet-data.json（见 pnpm fetch:sheet）',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-live-'))
  const v2Path = join(dir, 'live-v2.sqlite')
  const d1Path = join(dir, 'live-d1.sqlite')
  try {
    const rawSnap = JSON.parse(readFileSync(liveSourcePath, 'utf8'))
    const built = buildV2Database({ sourcePath: liveSourcePath, dbPath: v2Path })
    const normalized = await normalizeSheetToV2(rawSnap)
    assert.equal(normalized.contentHash, built.contentHash)

    const v2Db = new DatabaseSync(v2Path, { readOnly: true })
    try {
      assertNormalizedMatchesSqlite(normalized, v2Db)
    } finally {
      v2Db.close()
    }

    const exported = exportD1Sql({ sourcePath: liveSourcePath })
    assert.equal(exported.contentHash, built.contentHash)
    assert.equal(exported.counts.shops, built.shops)
    assert.equal(exported.counts.totalShops, built.totalShops)
    assert.equal(exported.counts.aliasStubShops, 2)

    const d1 = new DatabaseSync(d1Path)
    d1.exec('PRAGMA foreign_keys = ON')
    d1.exec(readFileSync(d1InitPath, 'utf8'))
    executeD1Statements(d1, exported.sql)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM shops').get().n, built.totalShops)
    assert.equal(d1.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'merged'").get().n, 2)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM recommendations').get().n, built.recommendations)
    assert.equal(d1.prepare('SELECT COUNT(*) AS n FROM reports').get().n, built.reports)
    assert.deepEqual(d1.prepare('PRAGMA foreign_key_check').all(), [])
    d1.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('catalog_version is volatile for contentHash and export-d1.mjs atomically increments remote D1 catalog_version without local overwrite', async () => {
  const { canonicalSourceContentJson } = await import('../lib/sheet-normalize.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'szms-d1-catver-'))
  const localDbPath = join(dir, 'local.sqlite')
  const remoteDbPath = join(dir, 'remote-d1.sqlite')
  try {
    // 1) canonicalSourceContentJson ignores catalog_version changes.
    const raw = JSON.parse(readFileSync(fixturePath, 'utf8'))
    const norm = await normalizeSheetToV2(raw)
    const baseJson = canonicalSourceContentJson(norm)
    const withCatVerJson = canonicalSourceContentJson({
      ...norm,
      appMeta: [...norm.appMeta, { key: 'catalog_version', value: '999' }],
    })
    assert.equal(withCatVerJson, baseJson, 'catalog_version must not affect canonical source content hash')

    // 2) Export from a local DB with catalog_version='2' and NO pre-stored source_content_hash
    //    must compute the exact same contentHash AND increment remote D1 catalog_version from '50' to '51'.
    buildV2Database({ sourcePath: fixturePath, dbPath: localDbPath })
    const localDb = new DatabaseSync(localDbPath)
    localDb.prepare("DELETE FROM app_meta WHERE key = 'source_content_hash'").run()
    localDb.prepare("INSERT INTO app_meta(key, value) VALUES ('catalog_version', '2')").run()
    localDb.close()

    const exported = exportD1Sql({ dbPath: localDbPath, syncTs: '2026-12-30T04:00:00.000Z' })
    assert.equal(exported.contentHash, norm.contentHash)
    assert.ok(!exported.sql.includes("VALUES ('catalog_version', '2')"), 'must never export local literal catalog_version')

    const remoteD1 = new DatabaseSync(remoteDbPath)
    remoteD1.exec('PRAGMA foreign_keys = ON')
    remoteD1.exec(readFileSync(d1InitPath, 'utf8'))
    remoteD1.prepare("INSERT INTO app_meta(key, value) VALUES ('catalog_version', '50')").run()
    executeD1Statements(remoteD1, exported.sql)
    assert.equal(
      remoteD1.prepare("SELECT value FROM app_meta WHERE key = 'catalog_version'").get()?.value,
      '51',
      'export-d1.mjs must atomically increment remote D1 catalog_version (50 -> 51) instead of overwriting with local 2',
    )
    remoteD1.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('migrate-heybox.mjs and d1-upgrade-sql (pre-heybox) upgrade legacy auth_identities idempotently while preserving rows and indexes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'szms-migrate-heybox-'))
  const localPath = join(dir, 'legacy-auth.sqlite')
  const d1Path = join(dir, 'd1-legacy-auth.sqlite')
  const backupDir = join(dir, 'backups')
  const LEGACY_AUTH_DDL = `
    CREATE TABLE auth_identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      provider TEXT NOT NULL DEFAULT 'wechat' CHECK (provider IN ('wechat')),
      channel TEXT NOT NULL CHECK (channel IN ('service_account', 'website_app')),
      app_id TEXT NOT NULL,
      openid TEXT NOT NULL,
      unionid TEXT,
      nickname TEXT,
      avatar_url TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      last_login_at TEXT,
      UNIQUE (provider, app_id, openid),
      UNIQUE (user_id, channel)
    );
    CREATE INDEX idx_auth_identities_user ON auth_identities(user_id);
    CREATE INDEX idx_auth_identities_unionid ON auth_identities(provider, unionid);
  `
  try {
    // 1) Local SQLite migration via migrate-heybox.mjs
    buildV2Database({ sourcePath: fixturePath, dbPath: localPath })
    const db = new DatabaseSync(localPath)
    db.exec('PRAGMA foreign_keys = ON')
    db.exec('DROP TABLE auth_identities;')
    db.exec(LEGACY_AUTH_DDL)
    db.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-wx-1', '微信老用户', 'member')").run()
    db.prepare(`
      INSERT INTO auth_identities(id, user_id, provider, channel, app_id, openid, unionid, nickname, avatar_url)
      VALUES ('ai-wx-1', 'u-wx-1', 'wechat', 'service_account', 'wx-app', 'wx-open-1', 'wx-union-1', '微信老用户', 'https://wx.example/a.png')
    `).run()
    assert.throws(() => {
      db.prepare(`
        INSERT INTO auth_identities(id, user_id, provider, channel, app_id, openid)
        VALUES ('ai-hb-fail', 'u-wx-1', 'heybox', 'miniapp', 'hb-app', 'hb-user-1')
      `).run()
    }, /CHECK constraint failed/)
    db.close()

    const first = migrateHeybox({ dbPath: localPath, backup: true, backupDir })
    assert.equal(first.changed, true)
    assert.ok(first.backup && existsSync(first.backup))
    assert.equal(readdirSync(backupDir).filter((n) => n.endsWith('.sqlite')).length, 1)

    // Second run is a no-op and takes no extra backup.
    const second = migrateHeybox({ dbPath: localPath, backup: true, backupDir })
    assert.equal(second.changed, false)
    assert.equal(second.backup, null)
    assert.equal(readdirSync(backupDir).filter((n) => n.endsWith('.sqlite')).length, 1)

    const upgraded = new DatabaseSync(localPath)
    upgraded.exec('PRAGMA foreign_keys = ON')
    const preserved = upgraded.prepare("SELECT * FROM auth_identities WHERE id = 'ai-wx-1'").get()
    assert.equal(preserved?.user_id, 'u-wx-1')
    assert.equal(preserved?.provider, 'wechat')
    assert.equal(preserved?.channel, 'service_account')
    assert.equal(preserved?.unionid, 'wx-union-1')
    assert.equal(preserved?.nickname, '微信老用户')

    const indexes = upgraded.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'auth_identities'")
      .all().map((r) => r.name)
    assert.ok(indexes.includes('idx_auth_identities_user'))
    assert.ok(indexes.includes('idx_auth_identities_unionid'))

    // Same user can now also bind a heybox miniapp identity.
    upgraded.prepare(`
      INSERT INTO auth_identities(id, user_id, provider, channel, app_id, openid, nickname)
      VALUES ('ai-hb-1', 'u-wx-1', 'heybox', 'miniapp', 'hb-app', 'hb-user-1', '小黑盒老用户')
    `).run()
    assert.equal(upgraded.prepare('SELECT COUNT(*) AS n FROM auth_identities WHERE user_id = ?').get('u-wx-1').n, 2)
    assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), [])
    upgraded.close()

    // 2) D1 upgrade SQL (`--from pre-heybox`) has zero PRAGMA/BEGIN/COMMIT and upgrades cleanly.
    const d1 = new DatabaseSync(d1Path)
    d1.exec('PRAGMA foreign_keys = ON')
    d1.exec(readFileSync(d1InitPath, 'utf8'))
    d1.exec('DROP TABLE auth_identities;')
    d1.exec(LEGACY_AUTH_DDL)
    d1.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-d1-wx', 'D1微信用户', 'member')").run()
    d1.prepare(`
      INSERT INTO auth_identities(id, user_id, provider, channel, app_id, openid)
      VALUES ('ai-d1-wx', 'u-d1-wx', 'wechat', 'website_app', 'wx-web', 'wx-web-1')
    `).run()

    const upgradeHeybox = generateD1UpgradeSql({ from: 'pre-heybox' })
    assert.ok(!/^\s*(?:BEGIN|COMMIT|ROLLBACK|PRAGMA|VACUUM)\b/im.test(upgradeHeybox.sql))
    executeD1Statements(d1, upgradeHeybox.sql)

    assert.equal(d1.prepare("SELECT openid FROM auth_identities WHERE id = 'ai-d1-wx'").get()?.openid, 'wx-web-1')
    d1.prepare(`
      INSERT INTO auth_identities(id, user_id, provider, channel, app_id, openid)
      VALUES ('ai-d1-hb', 'u-d1-wx', 'heybox', 'miniapp', 'hb-d1', 'hb-d1-user')
    `).run()
    const d1Indexes = d1.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'auth_identities'")
      .all().map((r) => r.name)
    assert.ok(d1Indexes.includes('idx_auth_identities_user'))
    assert.ok(d1Indexes.includes('idx_auth_identities_unionid'))
    assert.deepEqual(d1.prepare('PRAGMA foreign_key_check').all(), [])
    d1.close()

    // 3) Default `d1:upgrade` (`pre-d038e1e`) also rebuilds pre-heybox auth_identities on an existing 25-table D1 DB.
    const d1DefaultPath = join(dir, 'd1-default-upgrade.sqlite')
    const d1Def = new DatabaseSync(d1DefaultPath)
    d1Def.exec('PRAGMA foreign_keys = ON')
    d1Def.exec(readFileSync(d1InitPath, 'utf8'))
    d1Def.exec('DROP TABLE auth_identities;')
    d1Def.exec(LEGACY_AUTH_DDL)
    d1Def.exec('CREATE TABLE votes (user_id TEXT NOT NULL, shop_id TEXT NOT NULL, value INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (user_id, shop_id));')
    d1Def.exec('CREATE TABLE guest_votes (guest_hash TEXT NOT NULL, shop_id TEXT NOT NULL, value INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (guest_hash, shop_id));')
    d1Def.prepare("INSERT INTO users(id, display_name, role) VALUES ('u-def-wx', '默认升级用户', 'member')").run()
    d1Def.prepare(`
      INSERT INTO auth_identities(id, user_id, provider, channel, app_id, openid)
      VALUES ('ai-def-wx', 'u-def-wx', 'wechat', 'service_account', 'wx-def', 'wx-def-1')
    `).run()
    const defaultUpgrade = generateD1UpgradeSql()
    executeD1Statements(d1Def, defaultUpgrade.sql)
    assert.equal(d1Def.prepare("SELECT openid FROM auth_identities WHERE id = 'ai-def-wx'").get()?.openid, 'wx-def-1')
    d1Def.prepare(`
      INSERT INTO auth_identities(id, user_id, provider, channel, app_id, openid)
      VALUES ('ai-def-hb', 'u-def-wx', 'heybox', 'miniapp', 'hb-def', 'hb-def-1')
    `).run()
    assert.deepEqual(d1Def.prepare('PRAGMA foreign_key_check').all(), [])
    d1Def.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

