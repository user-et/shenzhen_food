import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { buildDatabase } from '../scripts/build-db.mjs'

const sourcePath = fileURLToPath(new URL('../source/sheet-data.json', import.meta.url))

function withDb(run) {
  const dir = mkdtempSync(join(tmpdir(), 'szms-import-'))
  const dbPath = join(dir, 'test.sqlite')
  try {
    const result = buildDatabase({ sourcePath, dbPath })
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

test('normalizes every usable row in the source snapshot', () => {
  withDb((db, result) => {
    assert.equal(result.places, 276)
    assert.equal(result.warnings, 27)
    assert.equal(result.tips, 7)

    const count = (sql, ...params) => db.prepare(sql).get(...params).n
    assert.equal(count('SELECT COUNT(*) AS n FROM places'), 276)
    assert.deepEqual(
      Object.fromEntries(
        db.prepare('SELECT category, COUNT(*) AS n FROM places GROUP BY category ORDER BY category').all()
          .map((row) => [row.category, row.n]),
      ),
      { drink: 29, entertainment: 2, food: 219, snack: 26 },
    )
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '福田区'"), 35)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '宝安区'"), 45)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '深圳市外'"), 15)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE district = '深汕合作区'"), 0)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE TRIM(name) = '' OR name IS NULL"), 0)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE name = '（未填店名）'"), 1)
    assert.equal(count("SELECT COUNT(*) AS n FROM places WHERE name = '子弟土豆片（麻辣味、原味）'"), 1)
  })
})

test('keeps the meaningful fields behind a recommendation row', () => {
  withDb((db) => {
    const place = db.prepare("SELECT * FROM places WHERE name = '潮汕食代168'").get()
    assert.ok(place)
    assert.equal(place.category, 'food')
    assert.equal(place.district, '福田区')
    assert.equal(place.address, '福保地铁站附近')
    assert.equal(place.dishes, '牛腩饭')
    assert.equal(place.recommender, 'E')
    assert.equal(place.source_tab, '福田区')
    assert.equal(place.source_row, 2)

    const drink = db.prepare("SELECT * FROM places WHERE name = '茉酸奶'").get()
    assert.equal(drink.category, 'drink')
    assert.equal(drink.item, '巴旦木牛油果')
    assert.equal(drink.price, '30(用完券一般24)')

    const entertainment = db.prepare("SELECT * FROM places WHERE name = 'sleep spa按摩洗头足疗'").get()
    assert.equal(entertainment.category, 'entertainment')
    assert.equal(entertainment.dishes, '头疗、按摩')

    const outside = db.prepare("SELECT * FROM places WHERE name = '村头榕边烧烤龙虾馆（虎门村头店）'").get()
    assert.equal(outside.district, '深圳市外')

    const unnamed = db.prepare("SELECT * FROM places WHERE name = '（未填店名）'").get()
    assert.equal(unnamed.district, '宝安区')
    assert.match(unnamed.dishes, /老友粉/)
  })
})

test('reads 夯/拉 feedback without dropping the notes beside it', () => {
  withDb((db) => {
    const praise = db.prepare("SELECT praise FROM places WHERE name = '拌将麻辣烫'").get()
    assert.equal(praise.praise, 3)

    const drink = db.prepare("SELECT * FROM places WHERE category = 'drink' AND name = '瑞幸咖啡' AND item = '茉莉花香拿铁'").get()
    assert.equal(drink.praise, 1)
    assert.equal(drink.criticism, 3)

    const tea = db.prepare("SELECT * FROM places WHERE category = 'drink' AND name = '茶百道'").get()
    assert.equal(tea.criticism, 1)
    assert.match(tea.extra_notes, /五分糖也挺腻的/)

    const comment = db.prepare("SELECT feedback FROM warnings WHERE name = '舟市海鲜自助'").get()
    assert.match(comment.feedback, /食物中毒/)
  })
})

test('merges like counts with the registration log', () => {
  withDb((db) => {
    const place = db.prepare("SELECT * FROM places WHERE name = '麓叔三不炒'").get()
    assert.equal(place.likes_sheet, 3)
    assert.equal(place.likes_log, 1)
    assert.equal(place.likes, 4)

    const other = db.prepare("SELECT * FROM places WHERE name = '汶和记粥底火锅'").get()
    assert.equal(other.likes, 1)
    assert.equal(other.likes_log, 1)

    const total = db.prepare('SELECT SUM(likes) AS n FROM places').get().n
    assert.equal(total, 15)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM actions').get().n, 9)
  })
})

test('groups duplicate warnings without losing reports', () => {
  withDb((db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM warnings').get().n, 27)
    const groups = db.prepare('SELECT normalized_name, COUNT(*) AS n FROM warnings GROUP BY normalized_name').all()
    assert.equal(groups.length, 26)
    const duplicate = groups.find((row) => row.n === 2)
    assert.ok(duplicate)
    assert.match(duplicate.normalized_name, /阿文螺蛳粉/)
  })
})

test('imports tips, source tabs, districts and the curator notes', () => {
  withDb((db) => {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tips').get().n, 7)
    const tip = db.prepare("SELECT * FROM tips WHERE name = '闲鱼'").get()
    assert.match(tip.description, /7~9折/)
    assert.equal(tip.method, 'APP')

    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM source_tabs').get().n, 20)
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM source_tabs WHERE name = '深汕合作区'").get().n, 1)

    const districts = db.prepare('SELECT name FROM districts ORDER BY sort_order').all().map((row) => row.name)
    assert.equal(districts.length, 12)
    assert.ok(districts.includes('深汕合作区'))
    assert.ok(districts.includes('深圳市外'))

    const kinds = Object.fromEntries(
      db.prepare('SELECT kind, COUNT(*) AS n FROM about_notes GROUP BY kind').all().map((row) => [row.kind, row.n]),
    )
    assert.equal(kinds.quality_issue, 6)
    assert.equal(kinds.next_step, 4)
    assert.equal(kinds.content_profile, 6)

    const issue = db.prepare("SELECT payload FROM about_notes WHERE kind = 'quality_issue' ORDER BY position LIMIT 1").get()
    assert.match(issue.payload, /总览合计与实际差/)
  })
})
