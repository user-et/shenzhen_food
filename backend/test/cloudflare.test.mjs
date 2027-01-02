/**
 * End-to-end Cloudflare Workers, Pages Functions, D1, R2, guest anti-abuse,
 * startup schema verification, and Tencent Docs auto-sync integration tests.
 *
 * Uses:
 * - A strict Mock D1 backed by real in-memory `node:sqlite` initialized from
 *   `database/d1/0001_init.sql` (25 tables + 2 views), enforcing:
 *     * forbids BEGIN / COMMIT / ROLLBACK / SAVEPOINT / PRAGMA / VACUUM
 *     * throws D1_TYPE_ERROR on raw `undefined` bound parameters
 *     * enforces 100 bound-parameter limit per statement
 *     * atomic transaction rollback semantics for `batch([...])`
 *     * tracks read & write query counts to verify 0-write unchanged sync & <=50 query budget
 * - A strict Mock R2 enforcing `include: ['customMetadata']` on `list()`.
 * - Zero dependency on `database/source/sheet-data.json` (uses `minimal-sheet.json`).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { deflateSync } from 'node:zlib'

import { buildV2Database } from '../../database/scripts/build-v2.mjs'
import { migrateAll } from '../../database/scripts/migrate-all.mjs'
import { TABLE_COLUMNS, TABLE_INSERT_ORDER, verifyBackupPayload } from '../../database/lib/backup-format.mjs'
import { mintSignedGuestToken, sha256Hex, verifySignedGuestToken } from '../src/crypto.mjs'
import { createRateLimiter } from '../src/rate-limit.mjs'
import { createD1Adapter } from '../src/db-adapter.mjs'
import { createAsyncCommunityStore } from '../src/community-core.mjs'
import { createAsyncRepository } from '../src/repository-core.mjs'
import { createBaiduMapResolver } from '../src/baidu-map.mjs'
import { handleCloudflareRequest, handleCloudflareScheduled } from '../src/cloudflare.mjs'
import { syncSheetToDatabase } from '../src/sheet-sync.mjs'
import { createServer } from '../src/server.mjs'
import worker from '../../worker/index.mjs'
import { onRequest as pagesApiOnRequest } from '../../functions/api/[[path]].js'
import { onRequest as pagesMapOnRequest } from '../../functions/go/map/[id].js'

const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const FIXTURE_SOURCE = resolve(ROOT, 'database/test/fixtures/minimal-sheet.json')
const FRONTEND_DIR = resolve(ROOT, 'frontend')
const D1_INIT_SQL = readFileSync(resolve(ROOT, 'database/d1/0001_init.sql'), 'utf8')

const D1_FORBIDDEN_SQL = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA|VACUUM)\b/i
const D1_READ_SQL = /^\s*(SELECT|WITH|EXPLAIN)\b/i
const D1_RETURNING_SQL = /\bRETURNING\b/i
const D1_MAX_PARAMS = 100

function createMockD1(sqliteDb) {
  let readCount = 0
  let writeCount = 0

  function validateStatement(sql, params) {
    if (D1_FORBIDDEN_SQL.test(sql)) {
      throw new Error(`D1_ERROR: not authorized to execute forbidden SQL: ${sql.trim().slice(0, 48)}`)
    }
    if (params.length > D1_MAX_PARAMS) {
      throw new Error(`D1_ERROR: too many SQL variables (${params.length} > ${D1_MAX_PARAMS})`)
    }
    for (let i = 0; i < params.length; i += 1) {
      if (params[i] === undefined) {
        throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported for value at index ${i}`)
      }
    }
  }

  function execOne(sql, params) {
    validateStatement(sql, params)
    const stmt = sqliteDb.prepare(sql)
    if (D1_READ_SQL.test(sql) || D1_RETURNING_SQL.test(sql)) {
      readCount += 1
      const results = stmt.all(...params).map((row) => ({ ...row }))
      return { results, success: true, meta: { changes: 0, last_row_id: null } }
    }
    writeCount += 1
    const info = stmt.run(...params)
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info?.changes ?? 0),
        last_row_id: info?.lastInsertRowid ?? null,
      },
    }
  }

  function makePrepared(sql, boundParams = []) {
    return {
      _sql: sql,
      _params: boundParams,
      bind(...params) {
        for (let i = 0; i < params.length; i += 1) {
          if (params[i] === undefined) {
            throw new Error(`D1_TYPE_ERROR: Type 'undefined' not supported for value at index ${i}`)
          }
        }
        return makePrepared(sql, params)
      },
      async all() {
        return execOne(sql, boundParams)
      },
      async first(colName) {
        const res = execOne(sql, boundParams)
        const row = res.results[0] ?? null
        if (!row) return null
        return colName ? row[colName] : row
      },
      async run() {
        return execOne(sql, boundParams)
      },
    }
  }

  return {
    prepare(sql) {
      return makePrepared(sql)
    },
    async batch(preparedStatements) {
      sqliteDb.exec('BEGIN IMMEDIATE')
      try {
        const out = []
        for (const stmt of preparedStatements) {
          out.push(execOne(stmt._sql, stmt._params))
        }
        sqliteDb.exec('COMMIT')
        return out
      } catch (error) {
        try { sqliteDb.exec('ROLLBACK') } catch { /* ignore */ }
        throw error
      }
    },
    getQueryCount() {
      return readCount + writeCount
    },
    getReadCount() {
      return readCount
    },
    getWriteCount() {
      return writeCount
    },
    resetQueryCount() {
      readCount = 0
      writeCount = 0
    },
  }
}

function createMockR2() {
  const store = new Map()
  function toBytes(value) {
    if (typeof value === 'string') return new TextEncoder().encode(value)
    if (value instanceof Uint8Array) return new Uint8Array(value)
    if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
    return new TextEncoder().encode(String(value))
  }
  return {
    _store: store,
    async put(key, value, options = {}) {
      const bytes = toBytes(value)
      const entry = {
        key,
        bytes,
        size: bytes.byteLength,
        etag: createHash('md5').update(bytes).digest('hex'),
        uploaded: options.uploaded instanceof Date ? options.uploaded : new Date(),
        httpMetadata: { ...(options.httpMetadata ?? {}) },
        customMetadata: { ...(options.customMetadata ?? {}) },
      }
      store.set(key, entry)
      return { key, size: entry.size, etag: entry.etag, uploaded: entry.uploaded, customMetadata: entry.customMetadata }
    },
    async head(key) {
      const entry = store.get(key)
      if (!entry) return null
      return {
        key: entry.key,
        size: entry.size,
        etag: entry.etag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
      }
    },
    async get(key) {
      const entry = store.get(key)
      if (!entry) return null
      return {
        key: entry.key,
        size: entry.size,
        etag: entry.etag,
        uploaded: entry.uploaded,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        async text() {
          return new TextDecoder().decode(entry.bytes)
        },
        async json() {
          return JSON.parse(new TextDecoder().decode(entry.bytes))
        },
        async arrayBuffer() {
          return entry.bytes.buffer.slice(entry.bytes.byteOffset, entry.bytes.byteOffset + entry.bytes.byteLength)
        },
      }
    },
    async list(options = {}) {
      const prefix = options.prefix ?? ''
      const limit = options.limit ?? 1000
      const include = Array.isArray(options.include) ? options.include : []
      const includeCustom = include.includes('customMetadata')
      const includeHttp = include.includes('httpMetadata')
      const startIndex = options.cursor ? Number.parseInt(options.cursor, 10) : 0
      const matched = [...store.values()]
        .filter((entry) => entry.key.startsWith(prefix))
        .sort((a, b) => a.key.localeCompare(b.key))
      const slice = matched.slice(startIndex, startIndex + limit)
      const nextIndex = startIndex + slice.length
      const truncated = nextIndex < matched.length
      return {
        objects: slice.map((entry) => ({
          key: entry.key,
          size: entry.size,
          etag: entry.etag,
          uploaded: entry.uploaded,
          ...(includeHttp ? { httpMetadata: entry.httpMetadata } : {}),
          ...(includeCustom ? { customMetadata: entry.customMetadata } : {}),
        })),
        truncated,
        cursor: truncated ? String(nextIndex) : undefined,
      }
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys]
      for (const key of list) store.delete(key)
    },
  }
}

function createSeededD1Fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'szms-cf-seed-'))
  const seedPath = join(dir, 'seed.sqlite')
  try {
    buildV2Database({ sourcePath: FIXTURE_SOURCE, dbPath: seedPath })
    const seed = new DatabaseSync(seedPath, { readOnly: true })
    const mem = new DatabaseSync(':memory:')
    mem.exec('PRAGMA foreign_keys = ON')
    mem.exec(D1_INIT_SQL)

    for (const table of TABLE_INSERT_ORDER) {
      const cols = TABLE_COLUMNS[table]
      const rows = seed.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${table}"`).all()
      if (rows.length === 0) continue
      // Insert non-merged shops before merged stubs so FK merged_into -> shops.id succeeds.
      const orderedRows = table === 'shops'
        ? [...rows.filter((r) => r.status !== 'merged'), ...rows.filter((r) => r.status === 'merged')]
        : rows
      const stmt = mem.prepare(
        `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
      )
      for (const row of orderedRows) {
        stmt.run(...cols.map((c) => row[c]))
      }
    }
    seed.close()
    return { sqliteDb: mem, d1: createMockD1(mem) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function stripJsonComments(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    const next = text[i + 1]
    if (inString) {
      out += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      out += ch
      continue
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1
      out += '\n'
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }
  return out
}

function makeCtx() {
  const promises = []
  return {
    waitUntil(promise) {
      promises.push(Promise.resolve(promise))
    },
    async flush() {
      await Promise.all(promises)
    },
  }
}

function createMockTencentDocsFetch(snapshotObj) {
  function varint(n) {
    const out = []
    let v = BigInt(n)
    while (v >= 0x80n) {
      out.push(Number((v & 0x7fn) | 0x80n))
      v >>= 7n
    }
    out.push(Number(v))
    return Buffer.from(out)
  }
  function fieldBytes(fieldNum, buf) {
    return Buffer.concat([varint((fieldNum << 3) | 2), varint(buf.length), buf])
  }
  function fieldVarint(fieldNum, val) {
    return Buffer.concat([varint((fieldNum << 3) | 0), varint(val)])
  }
  function encodeSheetRows(rows) {
    const strEntries = []
    const strIdx = new Map()
    const numEntries = []
    const internStr = (s) => {
      if (strIdx.has(s)) return strIdx.get(s)
      const idx = strEntries.length
      strEntries.push(fieldBytes(1, fieldBytes(1, Buffer.from(s, 'utf8'))))
      strIdx.set(s, idx)
      return idx
    }
    const internNum = (n) => {
      const idx = 129 + numEntries.length
      const f64 = Buffer.alloc(8)
      f64.writeDoubleLE(n, 0)
      numEntries.push(fieldBytes(3, Buffer.concat([varint((1 << 3) | 1), f64])))
      return idx
    }
    const cellFields = []
    for (let r = 0; r < rows.length; r += 1) {
      const row = rows[r] ?? []
      for (let c = 0; c < row.length; c += 1) {
        const cell = row[c]
        if (!cell || cell.v === null || cell.v === undefined || cell.v === '') continue
        let payload
        if (typeof cell.v === 'number') {
          const idx = internNum(cell.v)
          payload = Buffer.concat([fieldVarint(1, 2), fieldBytes(2, fieldVarint(1, idx))])
        } else {
          const textVal = cell.l && !String(cell.v).includes(cell.l) ? `${cell.v}\n${cell.l}` : String(cell.v)
          const idx = internStr(textVal)
          payload = Buffer.concat([fieldVarint(1, 4), fieldBytes(2, fieldVarint(1, idx))])
        }
        const cellEntry = Buffer.concat([fieldVarint(1, r), fieldVarint(2, c), fieldBytes(3, payload)])
        cellFields.push(fieldBytes(6, cellEntry))
      }
    }
    const sstBlob = Buffer.concat([...strEntries, ...numEntries])
    const sheetData = Buffer.concat([fieldBytes(5, sstBlob), ...cellFields])
    const cellBlob = fieldBytes(19, sheetData)
    const blockEntry = Buffer.concat([fieldVarint(1, 18), fieldBytes(2, cellBlob)])
    const inner = fieldBytes(5, blockEntry)
    const outer = fieldBytes(1, inner)
    return deflateSync(outer).toString('base64')
  }

  const sheetById = new Map(snapshotObj.sheets.map((s) => [s.id, s]))
  const tabsHtml = `<div id="footerDomStr">${JSON.stringify(snapshotObj.tabs)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')}</div>`

  return async function mockFetch(url) {
    const u = new URL(String(url))
    if (u.pathname.startsWith('/sheet/')) {
      return new Response(tabsHtml, { status: 200, headers: { 'content-type': 'text/html' } })
    }
    const tabId = u.searchParams.get('tab')
    const sheet = sheetById.get(tabId)
    if (!sheet) return new Response('not found', { status: 404 })
    const payload = {
      clientVars: {
        title: snapshotObj.title,
        collab_client_vars: {
          padSubId: sheet.id,
          initialAttributedText: {
            text: [{ block_datas: [{ related_sheet: encodeSheetRows(sheet.rows ?? []) }] }],
          },
        },
      },
    }
    return new Response(`clientVarsCallback(${JSON.stringify(payload)})`, {
      status: 200,
      headers: { 'content-type': 'application/javascript' },
    })
  }
}

test('Cloudflare runtime module graph has zero node:* imports, hardened wrangler.jsonc and optional sync workflow hardening', async () => {
  const cfFiles = [
    'worker/index.mjs',
    'functions/api/[[path]].js',
    'functions/go/map/[id].js',
    'backend/src/cloudflare.mjs',
    'backend/src/app.mjs',
    'backend/src/db-adapter.mjs',
    'backend/src/repository-core.mjs',
    'backend/src/repository-sql.mjs',
    'backend/src/community-core.mjs',
    'backend/src/community-shared.mjs',
    'backend/src/baidu-map.mjs',
    'backend/src/wechat.mjs',
    'backend/src/rate-limit.mjs',
    'backend/src/r2-backup.mjs',
    'backend/src/sheet-sync.mjs',
    'backend/src/crypto.mjs',
    'database/lib/backup-format.mjs',
    'database/lib/sheet-codec-web.mjs',
    'database/lib/sheet-fetch-web.mjs',
    'database/lib/sheet-normalize.mjs',
    'frontend/src/lib/map.js',
  ]
  for (const relPath of cfFiles) {
    const source = readFileSync(resolve(ROOT, relPath), 'utf8')
    assert.doesNotMatch(source, /from\s+['"]node:/, `${relPath} must not import node:* modules`)
    assert.doesNotMatch(source, /require\(\s*['"]node:/, `${relPath} must not require node:* modules`)
  }

  // Verify Web Crypto SHA-256 and canonical HMAC-SHA256 signed guest token verification (no base64url padding malleability).
  const sample = 'szms-test-invite-code-深圳焚诀-2026'
  assert.equal(await sha256Hex(sample), createHash('sha256').update(sample).digest('hex'))
  const B64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const minted = await mintSignedGuestToken('unit-test-secret')
  const verified = await verifySignedGuestToken(minted.cookieValue, 'unit-test-secret')
  assert.equal(verified.valid, true)
  assert.equal(verified.guestHash, minted.guestHash)
  const [, rawId, sigText] = minted.cookieValue.split('.')
  const lastIndex = B64URL.indexOf(sigText.at(-1))
  // Mutating ANY of the 2 unused trailing base64url padding bits (xor 1, 2, 3) MUST be rejected!
  for (const mask of [1, 2, 3]) {
    const mutated = `v1.${rawId}.${sigText.slice(0, -1)}${B64URL[lastIndex ^ mask]}`
    assert.equal(
      (await verifySignedGuestToken(mutated, 'unit-test-secret')).valid,
      false,
      `trailing base64url padding-bit mutation (mask=${mask}) must be rejected`,
    )
  }
  assert.equal((await verifySignedGuestToken(minted.cookieValue, 'wrong-secret')).valid, false)
  assert.equal((await verifySignedGuestToken('unsigned-raw-token-12345678901234567890', 'unit-test-secret')).valid, false)

  // Verify no hardcoded fallback guest secret remains in backend/src/app.mjs or cloudflare.mjs.
  const appSource = readFileSync(resolve(ROOT, 'backend/src/app.mjs'), 'utf8')
  assert.doesNotMatch(appSource, /DEFAULT_FALLBACK_GUEST_SECRET/)

  // Verify wrangler.jsonc: not_found_handling: "none", SZMS_AUTO_SYNC: "0", single default backup cron.
  const config = JSON.parse(stripJsonComments(readFileSync(resolve(ROOT, 'wrangler.jsonc'), 'utf8')))
  assert.equal(config.main, 'worker/index.mjs')
  assert.equal(config.assets.directory, './frontend')
  assert.equal(config.assets.binding, 'ASSETS')
  assert.equal(config.assets.not_found_handling, 'none')
  assert.deepEqual(config.assets.run_worker_first, ['/api', '/api/*', '/go/map/*'])
  assert.equal(config.d1_databases[0].binding, 'DB')
  assert.equal(config.d1_databases[0].migrations_dir, 'database/d1')
  assert.equal(config.r2_buckets[0].binding, 'R2')
  assert.deepEqual(config.triggers.crons, ['0 3 * * *'])
  assert.equal(config.vars.SZMS_AUTO_SYNC, '0')
  assert.equal(config.vars.SZMS_SYNC_DOC_ID, 'DR1h3c3drWVZIUkN3')

  // Cloudflare Actions sync is intentionally not committed until Cloudflare is enabled.
  // If the workflow is added later, keep its hardening checks ready.
  const workflowPath = resolve(ROOT, '.github/workflows/sync-sheet.yml')
  if (existsSync(workflowPath)) {
    const workflowText = readFileSync(workflowPath, 'utf8')
    assert.match(workflowText, /workflow_dispatch:/)
    assert.match(workflowText, /WRANGLER_VERSION:\s*'[0-9]+\.[0-9]+\.[0-9]+'/)
    assert.doesNotMatch(workflowText, /wrangler@latest/)
    assert.match(workflowText, /actions\/checkout@[0-9a-f]{40}/)
    assert.match(workflowText, /actions\/setup-node@[0-9a-f]{40}/)
    // TENCENT_DOCS_COOKIE must NOT appear in job-level env and secrets.TENCENT_DOCS_COOKIE appears strictly once.
    const jobBeforeSteps = workflowText.split('steps:')[0]
    assert.doesNotMatch(jobBeforeSteps, /TENCENT_DOCS_COOKIE/)
    assert.doesNotMatch(jobBeforeSteps, /CLOUDFLARE_API_TOKEN/)
    assert.equal((workflowText.match(/secrets\.TENCENT_DOCS_COOKIE/g) ?? []).length, 1)
  }
})

test('Cloudflare Workers fetch enforces not_found_handling:none 404, / SPA fallback avoiding 307, POST 404 before JSON, and /api/random', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const r2 = createMockR2()
  try {
    const mockAssets = {
      async fetch(request) {
        const pathname = new URL(request.url).pathname
        if (pathname === '/') {
          return new Response('<!doctype html><title>深圳焚诀</title>', {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        }
        if (pathname === '/index.html') {
          return new Response(null, { status: 307, headers: { location: '/' } })
        }
        if (pathname === '/assets/favicon.svg') {
          return new Response('<svg></svg>', { status: 200, headers: { 'content-type': 'image/svg+xml' } })
        }
        return new Response('Not found', { status: 404 })
      },
    }
    const env = { DB: d1, R2: r2, ASSETS: mockAssets, SZMS_BACKUP_KEEP_DAYS: '30' }

    const adapter = createD1Adapter(d1)
    assert.equal(await adapter.first('SELECT ? AS v', [undefined]).then((r) => r.v), null)

    const health = await worker.fetch(new Request('https://szms.example/api/health'), env, makeCtx())
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)

    const postUnknown = await worker.fetch(new Request('https://szms.example/api/not-found', {
      method: 'POST',
      headers: { 'x-szms-csrf': '1', origin: 'https://szms.example' },
    }), env, makeCtx())
    assert.equal(postUnknown.status, 404)

    const randRes = await worker.fetch(new Request('https://szms.example/api/random?category=food'), env, makeCtx())
    assert.equal(randRes.status, 200)
    const randBody = await randRes.json()
    assert.equal(randBody.item.category, 'food')
    assert.ok(randBody.item.primaryRecommendationId)

    for (const spaPath of ['/explore', '/districts']) {
      const res = await worker.fetch(new Request(`https://szms.example${spaPath}`), env, makeCtx())
      assert.equal(res.status, 200)
      assert.ok(res.headers.get('content-security-policy'))
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff')
    }

    for (const accept of ['*/*', 'text/html,application/xhtml+xml']) {
      const missingJs = await worker.fetch(new Request('https://szms.example/src/does-not-exist.js', {
        headers: { accept },
      }), env, makeCtx())
      assert.equal(missingJs.status, 404)
    }

    for (const p of ['/_headers', '/_redirects', '/_routes.json', '/.assetsignore', '/src/404.html', '/assets/404.html']) {
      assert.equal((await worker.fetch(new Request(`https://szms.example${p}`), env, makeCtx())).status, 404)
    }

    const svg = await worker.fetch(new Request('https://szms.example/assets/favicon.svg'), env, makeCtx())
    assert.equal(svg.status, 200)
  } finally {
    sqliteDb.close()
  }
})

test('Cloudflare Pages Functions handle HMAC guest vote/checkin, per-IP 429 zero-write blocking, optional Turnstile, WeChat OAuth, reviews, and R2 map-cache', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const r2 = createMockR2()
  try {
    const env = {
      DB: d1,
      R2: r2,
      SZMS_GUEST_SECRET: 'cf-pages-guest-hmac-secret-999',
      SZMS_GUEST_MINT_LIMIT: '2',
      SZMS_GUEST_WRITE_LIMIT: '20',
    }
    const ctx = makeCtx()

    const itemsRes = await pagesApiOnRequest({
      request: new Request('https://szms.pages.dev/api/items?q=' + encodeURIComponent('测试牛腩饭店')),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(itemsRes.status, 200)
    const shop = (await itemsRes.json()).items[0]
    const recId = shop.recommendations[0].id

    // Guest per-recommendation vote over HTTPS -> sets Secure HttpOnly HMAC-signed szms_guest cookie.
    const ipHeaders = { 'cf-connecting-ip': '203.0.113.10' }
    const voteRes = await pagesApiOnRequest({
      request: new Request(`https://szms.pages.dev/api/recommendations/${encodeURIComponent(recId)}/vote`, {
        method: 'POST',
        headers: {
          ...ipHeaders,
          'content-type': 'application/json',
          'x-szms-csrf': '1',
          origin: 'https://szms.pages.dev',
        },
        body: JSON.stringify({ value: 1 }),
      }),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(voteRes.status, 200)
    const voteBody = await voteRes.json()
    assert.equal(voteBody.liked, true)
    assert.equal(voteBody.siteLikes, 1)
    assert.equal(voteBody.shopSiteLikes, 1)
    const setCookie = voteRes.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /^szms_guest=v1\.[A-Za-z0-9_-]{32,64}\.[A-Za-z0-9_-]{43};/)
    assert.match(setCookie, /Secure/i)
    assert.match(setCookie, /HttpOnly/i)
    const guestCookie = setCookie.split(';')[0]

    // Guest shop check-in with same cookie.
    const checkinRes = await pagesApiOnRequest({
      request: new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: {
          ...ipHeaders,
          cookie: guestCookie,
          'x-szms-csrf': '1',
          origin: 'https://szms.pages.dev',
        },
      }),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(checkinRes.status, 200)
    const checkinBody = await checkinRes.json()
    assert.equal(checkinBody.checkedIn, true)
    assert.equal(checkinBody.siteCheckins, 1)

    // P1-1: Cookie-less flood from a single IP gets 429 with STRICTLY 0 D1 writes!
    const floodIp = { 'cf-connecting-ip': '203.0.113.55' }
    const freshLimiter = createRateLimiter()
    const doFlood = () => handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: { ...floodIp, 'x-szms-csrf': '1', origin: 'https://szms.pages.dev' },
      }),
      env,
      makeCtx(),
      { rateLimiter: freshLimiter, guestRateLimits: { mintLimit: 1, mintWindowMs: 60_000, writeLimit: 20, writeWindowMs: 60_000 } },
    )
    assert.equal((await doFlood()).status, 200)
    d1.resetQueryCount()
    const blocked = await doFlood()
    assert.equal(blocked.status, 429)
    assert.equal(d1.getWriteCount(), 0, 'rate-limited 429 request must execute 0 D1 writes')

    // Optional Turnstile verification: missing token -> 403 (0 D1 writes); valid token -> 200.
    d1.resetQueryCount()
    const turnstileDenied = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: { 'cf-connecting-ip': '203.0.113.70', 'x-szms-csrf': '1', origin: 'https://szms.pages.dev' },
      }),
      { ...env, SZMS_TURNSTILE_SECRET_KEY: 'turnstile-secret' },
      makeCtx(),
      { rateLimiter: createRateLimiter() },
    )
    assert.equal(turnstileDenied.status, 403)
    assert.equal((await turnstileDenied.json()).error.code, 'turnstile_required')
    assert.equal(d1.getWriteCount(), 0)

    const turnstileOk = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.70',
          'x-szms-csrf': '1',
          'x-turnstile-token': 'valid-token',
          origin: 'https://szms.pages.dev',
        },
      }),
      { ...env, SZMS_TURNSTILE_SECRET_KEY: 'turnstile-secret' },
      makeCtx(),
      {
        rateLimiter: createRateLimiter(),
        turnstileFetchImpl: async () => new Response(JSON.stringify({ success: true }), { status: 200 }),
      },
    )
    assert.equal(turnstileOk.status, 200)

    // P1-2b: When SZMS_GUEST_SECRET is unset, offline-forged tokens using any guessed secret MUST NOT bypass Turnstile!
    const forgedOffline = await mintSignedGuestToken('szms-guest-cookie-dev-fallback-set-SZMS_GUEST_SECRET-in-production')
    const forgedBypassAttempt = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/checkin`, {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.71',
          cookie: `szms_guest=${forgedOffline.cookieValue}`,
          'x-szms-csrf': '1',
          origin: 'https://szms.pages.dev',
        },
      }),
      { DB: d1, R2: r2, SZMS_TURNSTILE_SECRET_KEY: 'turnstile-secret' },
      makeCtx(),
      { rateLimiter: createRateLimiter() },
    )
    assert.equal(forgedBypassAttempt.status, 403)
    assert.equal((await forgedBypassAttempt.json()).error.code, 'turnstile_required')

    // WeChat OAuth + shop review end-to-end on D1!
    const fakeWechat = {
      channels: () => ({ service_account: true, website_app: false }),
      authorizationUrl: ({ state }) => `https://open.weixin.qq.com/mock?state=${encodeURIComponent(state)}`,
      exchangeCode: async () => ({ appId: 'wx-d1', openid: 'oid-d1', unionid: 'uid-d1', nickname: 'D1微信用户', avatarUrl: null }),
    }
    const wxStart = await handleCloudflareRequest(
      new Request('https://szms.pages.dev/api/auth/wechat/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-szms-csrf': '1', origin: 'https://szms.pages.dev' },
        body: JSON.stringify({ channel: 'service_account' }),
      }),
      env,
      makeCtx(),
      { wechatClient: fakeWechat },
    )
    assert.equal(wxStart.status, 200)
    const wxState = new URL((await wxStart.json()).url).searchParams.get('state')
    const wxStateCookie = (wxStart.headers.get('set-cookie') ?? '').split(';')[0]
    const wxCb = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/auth/wechat/callback?code=ok&state=${encodeURIComponent(wxState)}`, {
        headers: { cookie: wxStateCookie },
      }),
      env,
      makeCtx(),
      { wechatClient: fakeWechat },
    )
    assert.equal(wxCb.status, 302)
    assert.equal(wxCb.headers.get('location'), '/workspace')
    const wxSessionCookie = (wxCb.headers.getSetCookie?.() ?? []).find((c) => c.startsWith('szms_session='))?.split(';')[0]
    assert.ok(wxSessionCookie)

    const reviewRes = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/api/shops/${encodeURIComponent(shop.id)}/review`, {
        method: 'POST',
        headers: {
          cookie: wxSessionCookie,
          'content-type': 'application/json',
          'x-szms-csrf': '1',
          origin: 'https://szms.pages.dev',
        },
        body: JSON.stringify({ content: 'D1 端到端文字评价！' }),
      }),
      env,
      makeCtx(),
    )
    assert.equal(reviewRes.status, 200)
    assert.equal((await reviewRes.json()).review.userName, 'D1微信用户')

    // R2 map-cache persists across fresh isolates.
    let upstreamCalls = 0
    const mockMapFetch = async () => {
      upstreamCalls += 1
      return new Response(
        '<a data-uid="r2poi" data-poiname="测试牛腩饭店"></a><script>{"uid":"r2poi","x":1266740514,"y":257798615}</script>',
        { status: 200 },
      )
    }
    const coldCtx1 = makeCtx()
    const mapRes1 = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/go/map/${encodeURIComponent(shop.id)}`),
      env,
      coldCtx1,
      { mapResolver: createBaiduMapResolver({ fetchImpl: mockMapFetch, cache: new Map(), r2 }) },
    )
    await coldCtx1.flush()
    assert.equal(mapRes1.status, 302)
    assert.equal(upstreamCalls, 1)

    const mapRes2 = await handleCloudflareRequest(
      new Request(`https://szms.pages.dev/go/map/${encodeURIComponent(shop.id)}`),
      env,
      makeCtx(),
      { mapResolver: createBaiduMapResolver({ fetchImpl: mockMapFetch, cache: new Map(), r2 }) },
    )
    assert.equal(mapRes2.status, 302)
    assert.equal(upstreamCalls, 1)

    // Explicit link redirects directly via Pages map function.
    const explicitItems = await (await pagesApiOnRequest({
      request: new Request('https://szms.pages.dev/api/items?q=' + encodeURIComponent('测试带地图链接小馆')),
      env,
      waitUntil: ctx.waitUntil,
    })).json()
    const explicitMapRes = await pagesMapOnRequest({
      request: new Request(`https://szms.pages.dev/go/map/${encodeURIComponent(explicitItems.items[0].id)}`),
      env,
      waitUntil: ctx.waitUntil,
    })
    assert.equal(explicitMapRes.status, 302)
    assert.equal(explicitMapRes.headers.get('location'), 'https://j.map.baidu.com/1e/testMap')
  } finally {
    sqliteDb.close()
  }
})

test('D1 atomicity prevents double-approval, single-query listUsers avoids N+1, and IN-chunking stays <=51 params', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  try {
    const adapter = createD1Adapter(d1)
    const community = createAsyncCommunityStore(adapter)

    const admin = await community.createUserWithCode({ displayName: '管理员', role: 'admin' })
    const member = await community.createUserWithCode({ displayName: '投稿人', role: 'member' })

    for (let i = 0; i < 28; i += 1) {
      await community.createUserWithCode({ displayName: `成员${i}`, role: 'member' })
    }
    d1.resetQueryCount()
    const users = await community.listUsers()
    assert.equal(users.length, 30)
    assert.equal(d1.getQueryCount(), 1, 'listUsers must execute 1 LEFT JOIN query')

    const sub = await community.createSubmission({
      submitterUserId: member.user.id,
      kind: 'new_shop',
      payload: {
        shop: { name: '并发审批测试店', category: 'food', district: '福田区', address: '并发路 9 号', scope: 'branch' },
        recommendation: { extra: '并发招牌菜', notes: ['并发备注'] },
      },
    })
    const settled = await Promise.allSettled([
      community.reviewSubmission({ submissionId: sub.id, reviewerUserId: admin.user.id, decision: 'approve' }),
      community.reviewSubmission({ submissionId: sub.id, reviewerUserId: admin.user.id, decision: 'approve' }),
    ])
    assert.equal(settled.filter((r) => r.status === 'fulfilled').length, 1)
    assert.equal(settled.filter((r) => r.status === 'rejected').length, 1)
    assert.equal(sqliteDb.prepare("SELECT COUNT(*) AS n FROM shops WHERE name = '并发审批测试店'").get().n, 1)

    // 60-shop listItems with viewer stays <= 51 bound params per query.
    const insertShop = sqliteDb.prepare(`
      INSERT INTO shops(id, name, normalized_name, district, address, category, scope, search_text, sort_order, status, origin)
      VALUES (?, ?, ?, '福田区', ?, 'food', 'branch', ?, ?, 'active', 'sheet')
    `)
    const insertRec = sqliteDb.prepare(`
      INSERT INTO recommendations(id, shop_id, origin, recommender_name, source_tab, source_row, dishes, sort_order, status)
      VALUES (?, ?, 'sheet', '批量测试', '福田区', ?, '测试菜', ?, 'published')
    `)
    for (let i = 0; i < 55; i += 1) {
      const sid = `chunk-shop-${i}`
      insertShop.run(sid, `分片店${i}`, `分片店${i}`, `地址${i}`, `分片店${i}`, 1000 + i)
      insertRec.run(`chunk-rec-${i}`, sid, 1000 + i, 1000 + i)
    }
    let maxParamsSeen = 0
    const countingD1 = {
      prepare(sql) {
        const inner = d1.prepare(sql)
        const wrap = (stmt) => ({
          _sql: stmt._sql,
          _params: stmt._params,
          bind(...p) {
            if (p.length > maxParamsSeen) maxParamsSeen = p.length
            return wrap(stmt.bind(...p))
          },
          all: () => stmt.all(),
          first: (col) => stmt.first(col),
          run: () => stmt.run(),
        })
        return wrap(inner)
      },
      batch: (stmts) => d1.batch(stmts),
    }
    const chunkRepo = createAsyncRepository(createD1Adapter(countingD1))
    const page60 = await chunkRepo.listItems({ pageSize: 60 }, { userId: member.user.id })
    assert.equal(page60.items.length, 60)
    assert.ok(maxParamsSeen <= 51, `expected chunked IN params <= 51, got ${maxParamsSeen}`)
  } finally {
    sqliteDb.close()
  }
})

test('R2 25-table transactional single-batch backup archives, includes customMetadata, verifies, prunes, and guards downloads', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const r2 = createMockR2()
  try {
    const adapter = createD1Adapter(d1)
    const community = createAsyncCommunityStore(adapter)
    const admin = await community.createUserWithCode({ displayName: '管理员', role: 'admin' })
    const member = await community.createUserWithCode({ displayName: '成员', role: 'member' })

    const firstRec = sqliteDb.prepare("SELECT id, shop_id FROM recommendations WHERE origin = 'sheet' LIMIT 1").get()
    const guestHash = await sha256Hex('test-guest-token-for-backup-12345')
    await community.toggleRecommendationVote({ guestHash, recommendationId: firstRec.id, value: 1 })
    await community.toggleShopCheckin({ guestHash, shopId: firstRec.shop_id })
    await community.saveShopReview({ userId: member.user.id, shopId: firstRec.shop_id, content: '备份测试文字评价' })

    const oldDate = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000)
    await r2.put('backups/szms-20200101T000000000Z.json', '{}', { uploaded: oldDate })
    await r2.put('snapshots/sheet-keep.json', '{"keep":true}', { uploaded: oldDate })

    const env = { DB: d1, R2: r2, SZMS_BACKUP_KEEP_DAYS: '30' }

    const cronCtx = makeCtx()
    const cronResult = await worker.scheduled({ cron: '0 3 * * *' }, env, cronCtx)
    await cronCtx.flush()
    assert.equal(cronResult.consistency, 'transactional')
    assert.equal(cronResult.removed.length, 1)
    assert.equal(await r2.head('backups/szms-20200101T000000000Z.json'), null)
    assert.ok(await r2.head('snapshots/sheet-keep.json'))

    const stored = await (await r2.get(cronResult.key)).json()
    const check = await verifyBackupPayload(stored)
    assert.equal(check.ok, true, `backup verification failed: ${check.errors.join('; ')}`)
    assert.equal(Object.keys(stored.tables).length, 25)
    assert.equal(stored.counts.guest_recommendation_votes, 1)
    assert.equal(stored.counts.shop_checkins, 1)
    assert.equal(stored.counts.shop_reviews, 1)

    const loginRes = await worker.fetch(new Request('https://szms.example/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-szms-csrf': '1', origin: 'https://szms.example' },
      body: JSON.stringify({ code: admin.inviteCode }),
    }), env, makeCtx())
    const adminCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]

    const listRes = await worker.fetch(new Request('https://szms.example/api/admin/backups', {
      headers: { cookie: adminCookie },
    }), env, makeCtx())
    assert.equal(listRes.status, 200)
    const listBody = await listRes.json()
    const listed = listBody.backups.find((b) => b.name === cronResult.name)
    assert.equal(listed.metadata.tablesSha256, cronResult.tablesSha256)
    assert.equal(listed.metadata.consistency, 'transactional')

    const traversalRes = await worker.fetch(new Request('https://szms.example/api/admin/backups/..%2Fsnapshots%2Fsheet-keep.json', {
      headers: { cookie: adminCookie },
    }), env, makeCtx())
    assert.equal(traversalRes.status, 400)
  } finally {
    sqliteDb.close()
  }
})

test('auto-sync closes all #55/#56 P1/P2 findings: 0-write unchanged, <=50-query diff, hidden shop resurrection, CAS 409 conflict, mass-hide 422, removed app_meta cleanup, absolute sort_order, dual cron & Node timer', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const r2 = createMockR2()
  const tmpDir = mkdtempSync(join(tmpdir(), 'szms-node-autosync-'))
  let nodeServer = null
  try {
    const adapter = createD1Adapter(d1)
    const community = createAsyncCommunityStore(adapter)
    const admin = await community.createUserWithCode({ displayName: '同步管理员', role: 'admin' })
    const member = await community.createUserWithCode({ displayName: '普通成员', role: 'member' })

    const beefShop = sqliteDb.prepare("SELECT id FROM shops WHERE name = '测试牛腩饭店'").get()
    const beefRec = sqliteDb.prepare('SELECT id FROM recommendations WHERE shop_id = ? LIMIT 1').get(beefShop.id)
    const hotpotShop = sqliteDb.prepare("SELECT id FROM shops WHERE name = '测试粥底火锅'").get()
    sqliteDb.prepare("UPDATE shops SET status = 'merged', merged_into = ? WHERE id = ?").run(beefShop.id, hotpotShop.id)

    const userRecSub = await community.createSubmission({
      submitterUserId: member.user.id,
      kind: 'recommendation',
      payload: { shopId: beefShop.id, extra: '用户独家秘制牛筋', notes: ['同步保留测试'] },
    })
    await community.reviewSubmission({ submissionId: userRecSub.id, reviewerUserId: admin.user.id, decision: 'approve' })

    const guestHash = await sha256Hex('autosync-guest-token-987654321')
    await community.toggleRecommendationVote({ userId: member.user.id, recommendationId: beefRec.id, value: 1 })
    await community.toggleRecommendationVote({ guestHash, recommendationId: beefRec.id, value: 1 })
    await community.toggleShopCheckin({ userId: member.user.id, shopId: beefShop.id })
    await community.toggleShopCheckin({ guestHash, shopId: beefShop.id })
    await community.saveShopReview({ userId: member.user.id, shopId: beefShop.id, content: '同步保留的文字评价' })

    const secretCookie = 'super-secret-tencent-cookie=DO_NOT_LEAK'
    const env = {
      DB: d1,
      R2: r2,
      SZMS_AUTO_SYNC: '1',
      SZMS_SYNC_DOC_ID: 'DR1h3c3drWVZIUkN3',
      TENCENT_DOCS_COOKIE: secretCookie,
    }

    const adminLogin = await worker.fetch(new Request('https://szms.example/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-szms-csrf': '1', origin: 'https://szms.example' },
      body: JSON.stringify({ code: admin.inviteCode }),
    }), env, makeCtx())
    const adminCookie = (adminLogin.headers.get('set-cookie') ?? '').split(';')[0]

    // 1) Unchanged content -> strictly 0 D1 writes, 1 SELECT.
    const baseFixture = JSON.parse(readFileSync(FIXTURE_SOURCE, 'utf8'))
    const unchangedSnapshot = structuredClone(baseFixture)
    unchangedSnapshot.exportedAt = '2026-12-31T12:00:00.000Z'

    d1.resetQueryCount()
    const unchangedRes = await syncSheetToDatabase(adapter, { snapshot: unchangedSnapshot, r2, lockKey: 'sync-unchanged' })
    assert.equal(unchangedRes.status, 'unchanged')
    assert.equal(d1.getWriteCount(), 0)
    assert.equal(d1.getReadCount(), 1)

    // 2) Mutate: +2 shops, edit 1 shop, remove 测试潮汕砂锅粥, AND clear 数据总结 summary_note (P2-2).
    const mutatedSnapshot = structuredClone(baseFixture)
    const futian = mutatedSnapshot.sheets.find((s) => s.name === '福田区')
    futian.rows[1][3] = { v: '升级招牌牛腩饭' }
    futian.rows[2] = [] // remove 测试潮汕砂锅粥
    futian.rows.push(
      [{ v: 4 }, { v: '自动同步新店甲' }, { v: '福田同步路10号' }, { v: '同步猪脚饭' }, { v: '新推荐人' }, { v: '刚更新' }],
      [{ v: 5 }, { v: '自动同步新店乙' }, { v: '福田同步路20号' }, { v: '同步肠粉' }, { v: '新推荐人' }, { v: '热腾腾' }],
    )
    const summaryTab = mutatedSnapshot.sheets.find((s) => s.name === '数据总结')
    summaryTab.rows[1] = [{ v: '' }] // clear summary_note!

    d1.resetQueryCount()
    const syncRes = await worker.fetch(new Request('https://szms.example/api/admin/sync', {
      method: 'POST',
      headers: {
        cookie: adminCookie,
        'content-type': 'application/json',
        'x-szms-csrf': '1',
        origin: 'https://szms.example',
      },
      body: JSON.stringify({ snapshot: mutatedSnapshot }),
    }), env, makeCtx())
    assert.equal(syncRes.status, 200)
    const syncBody = await syncRes.json()
    assert.equal(syncBody.status, 'synced')
    assert.equal(syncBody.summary.shops.inserted, 2)
    assert.equal(syncBody.summary.shops.hidden, 1)
    // Strictly within Cloudflare Workers Free tier 50-query limit (including auth session SELECT!).
    assert.ok(d1.getQueryCount() <= 50, `expected <=50 D1 queries, got ${d1.getQueryCount()}`)

    // Verify removed shop is hidden, merged shop preserved, user/guest/review data preserved, AND cleared summary_note DELETED!
    assert.equal(sqliteDb.prepare("SELECT status FROM shops WHERE name = '测试潮汕砂锅粥'").get().status, 'hidden')
    assert.equal(sqliteDb.prepare('SELECT status FROM shops WHERE id = ?').get(hotpotShop.id).status, 'merged')
    assert.equal(sqliteDb.prepare('SELECT COUNT(*) AS n FROM recommendation_votes').get().n, 1)
    assert.equal(sqliteDb.prepare('SELECT COUNT(*) AS n FROM guest_recommendation_votes').get().n, 1)
    assert.equal(sqliteDb.prepare('SELECT COUNT(*) AS n FROM shop_checkins').get().n, 2)
    assert.equal(sqliteDb.prepare('SELECT COUNT(*) AS n FROM shop_reviews').get().n, 1)
    assert.equal(sqliteDb.prepare("SELECT value FROM app_meta WHERE key = 'summary_note'").get(), undefined)

    // 3) P1-2: Restore 测试潮汕砂锅粥 in the source sheet -> hidden source shop MUST revive to active!
    const revivedSnapshot = structuredClone(mutatedSnapshot)
    revivedSnapshot.sheets.find((s) => s.name === '福田区').rows[2] = structuredClone(
      baseFixture.sheets.find((s) => s.name === '福田区').rows[2],
    )
    const reviveRes = await syncSheetToDatabase(adapter, { snapshot: revivedSnapshot, r2, lockKey: 'sync-revive' })
    assert.equal(reviveRes.status, 'synced')
    assert.equal(reviveRes.summary.shops.revived, 1)
    assert.equal(sqliteDb.prepare("SELECT status FROM shops WHERE name = '测试潮汕砂锅粥'").get().status, 'active')
    assert.equal(sqliteDb.prepare('SELECT status FROM shops WHERE id = ?').get(hotpotShop.id).status, 'merged')

    // 4) P1-3: Atomic cross-process CAS guard aborts with 409 sync_conflict and 0 partial writes!
    const casSnapshot = structuredClone(revivedSnapshot)
    casSnapshot.sheets.find((s) => s.name === '福田区').rows.push(
      [{ v: 6 }, { v: 'CAS冲突测试店' }, { v: 'CAS路1号' }, { v: 'CAS面' }, { v: '人' }, { v: '注' }],
    )
    await assert.rejects(
      () => syncSheetToDatabase(adapter, {
        snapshot: casSnapshot,
        lockKey: 'sync-cas-test',
        beforeWrite: () => {
          // Simulate another Worker isolate or GH Actions committing first!
          sqliteDb.prepare("UPDATE app_meta SET value = 'concurrent-winner-hash' WHERE key = 'source_content_hash'").run()
        },
      }),
      (err) => err.status === 409 && err.code === 'sync_conflict',
    )
    assert.equal(
      sqliteDb.prepare("SELECT COUNT(*) AS n FROM shops WHERE name = 'CAS冲突测试店'").get().n,
      0,
      'CAS conflict must roll back entire batch with 0 partial writes',
    )
    // Restore expected hash so subsequent checks proceed cleanly.
    sqliteDb.prepare("UPDATE app_meta SET value = ? WHERE key = 'source_content_hash'").run(reviveRes.contentHash)

    // 5) P1-2: Mass-hide threshold blocks wiping >25% (& >10) active source shops unless force=true!
    // Add 12 extra active source shops so threshold triggers cleanly.
    const insShop = sqliteDb.prepare(`
      INSERT INTO shops(id, name, normalized_name, district, address, category, scope, search_text, sort_order, status, origin)
      VALUES (?, ?, ?, '福田区', ?, 'food', 'branch', ?, ?, 'active', 'sheet')
    `)
    const insRec = sqliteDb.prepare(`
      INSERT INTO recommendations(id, shop_id, origin, recommender_name, source_tab, source_row, dishes, sort_order, status)
      VALUES (?, ?, 'sheet', '批', '福田区', ?, '菜', ?, 'published')
    `)
    for (let i = 0; i < 12; i += 1) {
      insShop.run(`mass-s-${i}`, `批量店${i}`, `批量店${i}`, `路${i}`, `批量店${i}`, 500 + i)
      insRec.run(`mass-r-${i}`, `mass-s-${i}`, 500 + i, 500 + i)
    }
    d1.resetQueryCount()
    await assert.rejects(
      () => syncSheetToDatabase(adapter, { snapshot: casSnapshot, lockKey: 'sync-mass-hide' }),
      (err) => err.status === 422 && err.code === 'sync_mass_hide_blocked',
    )
    assert.equal(d1.getWriteCount(), 0, 'mass-hide block must perform 0 D1 writes')
    // Clean up temporary mass-hide rows.
    sqliteDb.prepare("DELETE FROM recommendations WHERE id LIKE 'mass-r-%'").run()
    sqliteDb.prepare("DELETE FROM shops WHERE id LIKE 'mass-s-%'").run()

    // 6) Budget overflow (422 sync_batch_too_large) with 0 partial writes.
    d1.resetQueryCount()
    await assert.rejects(
      () => syncSheetToDatabase(adapter, { snapshot: casSnapshot, maxStatements: 1, lockKey: 'sync-budget' }),
      (err) => err.status === 422 && err.code === 'sync_batch_too_large',
    )
    assert.equal(d1.getWriteCount(), 0)

    // 7) Workers Cron Trigger dispatch & Node timer with pre-write backup.
    assert.deepEqual(
      await handleCloudflareScheduled({ cron: '0 */6 * * *' }, { DB: d1, R2: r2, SZMS_AUTO_SYNC: '0' }, makeCtx()),
      { task: 'sync', skipped: true, reason: 'auto_sync_disabled' },
    )
    const mockDocsFetch = createMockTencentDocsFetch(casSnapshot)
    const cronCtx = makeCtx()
    const cronSync = await handleCloudflareScheduled(
      { cron: '0 */6 * * *' },
      env,
      cronCtx,
      { syncFetchImpl: mockDocsFetch, syncLockKey: 'sync-cron-test' },
    )
    await cronCtx.flush()
    assert.equal(cronSync.task, 'sync')
    assert.equal(cronSync.status, 'synced')
    assert.equal(sqliteDb.prepare("SELECT COUNT(*) AS n FROM shops WHERE name = 'CAS冲突测试店'").get().n, 1)

    const nodeDbPath = join(tmpDir, 'node-sync.sqlite')
    const nodeBackupDir = join(tmpDir, 'backups')
    buildV2Database({ sourcePath: FIXTURE_SOURCE, dbPath: nodeDbPath })
    nodeServer = createServer({
      dbPath: nodeDbPath,
      frontendDir: FRONTEND_DIR,
      backupDir: nodeBackupDir,
      backupIntervalMs: 0,
      syncIntervalMs: 30,
      syncFetchImpl: mockDocsFetch,
    })
    await new Promise((resolveListen, rejectListen) => {
      nodeServer.once('error', rejectListen)
      nodeServer.listen(0, '127.0.0.1', resolveListen)
    })
    const nodePort = nodeServer.address().port
    const started = Date.now()
    let syncedOnNode = false
    while (Date.now() - started < 4000) {
      const res = await fetch(`http://127.0.0.1:${nodePort}/api/items?q=${encodeURIComponent('CAS冲突测试店')}`)
      const data = await res.json()
      if (data.total === 1) {
        syncedOnNode = true
        break
      }
      await new Promise((r) => setTimeout(r, 40))
    }
    assert.equal(syncedOnNode, true)
    assert.ok(readdirSync(nodeBackupDir).some((name) => name.endsWith('.sqlite')))
  } finally {
    if (nodeServer) {
      nodeServer.closeAllConnections?.()
      await new Promise((r) => nodeServer.close(r))
    }
    sqliteDb.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('P1-4 startup schema validation rejects unmigrated old VPS DB with actionable migrate:all error, and explicit Baidu link stays ASCII-safe', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const tmpDir = mkdtempSync(join(tmpdir(), 'szms-schema-check-'))
  const oldDbPath = join(tmpDir, 'old-vps.sqlite')
  try {
    // Build a valid DB then drop shop_checkins + guest_recommendation_votes to simulate unmigrated VPS DB.
    buildV2Database({ sourcePath: FIXTURE_SOURCE, dbPath: oldDbPath })
    const oldDb = new DatabaseSync(oldDbPath)
    oldDb.exec('DROP VIEW shop_stats; DROP TABLE shop_checkins; DROP TABLE guest_recommendation_votes;')
    oldDb.close()

    assert.throws(
      () => createServer({ dbPath: oldDbPath, frontendDir: FRONTEND_DIR }),
      (err) => err?.code === 'schema_outdated' && /migrate:all/.test(err.message),
    )

    // Pre-heybox auth_identities CHECK constraint is also rejected at startup until migrated.
    const legacyAuthDbPath = join(tmpDir, 'legacy-auth-only.sqlite')
    buildV2Database({ sourcePath: FIXTURE_SOURCE, dbPath: legacyAuthDbPath })
    const legacyAuthDb = new DatabaseSync(legacyAuthDbPath)
    legacyAuthDb.exec(`
      DROP TABLE auth_identities;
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
    `)
    legacyAuthDb.close()
    assert.throws(
      () => createServer({ dbPath: legacyAuthDbPath, frontendDir: FRONTEND_DIR }),
      (err) => err?.code === 'schema_outdated' && /heybox/.test(err.message) && /migrate:all/.test(err.message),
    )
    const migrated = migrateAll({ dbPath: legacyAuthDbPath, backup: false })
    assert.equal(migrated.steps.heybox, true)
    const okServer = createServer({ dbPath: legacyAuthDbPath, frontendDir: FRONTEND_DIR, backupIntervalMs: 0 })
    try {
      await new Promise((resolveListen, rejectListen) => {
        okServer.once('error', rejectListen)
        okServer.listen(0, '127.0.0.1', resolveListen)
      })
    } finally {
      okServer.closeAllConnections?.()
      await new Promise((r) => okServer.close(r))
    }

    // Explicit Baidu link with trailing Chinese text returns ASCII-safe 302 Location, never 500.
    const env = { DB: d1 }
    const shopRow = sqliteDb.prepare("SELECT id FROM shops WHERE name = '测试带地图链接小馆'").get()
    sqliteDb.prepare("UPDATE shops SET address = 'https://j.map.baidu.com/1e/up0M（地铁口）' WHERE id = ?").run(shopRow.id)
    const mapRes = await worker.fetch(new Request(`https://szms.example/go/map/${encodeURIComponent(shopRow.id)}`), env, makeCtx())
    assert.equal(mapRes.status, 302)
    const location = mapRes.headers.get('location')
    assert.ok(/^[\x20-\x7e]+$/.test(location))
    assert.ok(location.startsWith('https://j.map.baidu.com/1e/up0M'))
  } finally {
    sqliteDb.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('Cloudflare Edge Cache serves anonymous public APIs with 0 D1 SQL, isolates cookies as private/no-store, purges on write, and syncs across isolates via catalog_version', async () => {
  const { createCatalogStore } = await import('../src/catalog-cache.mjs')
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const edgeStore = new Map()
  const mockEdgeCache = {
    async match(req) {
      const key = typeof req === 'string' ? req : req.url
      const hit = edgeStore.get(key)
      if (!hit) return undefined
      return new Response(hit.body.slice(0), { status: hit.status, headers: new Headers(hit.headers) })
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url
      const body = new Uint8Array(await res.clone().arrayBuffer())
      edgeStore.set(key, { status: res.status, headers: [...res.headers.entries()], body })
    },
    async delete(req) {
      const key = typeof req === 'string' ? req : req.url
      return edgeStore.delete(key)
    },
  }

  const prevCaches = globalThis.caches
  globalThis.caches = { default: mockEdgeCache }
  try {
    const adapter = createD1Adapter(d1)
    const community = createAsyncCommunityStore(adapter)
    const member = await community.createUserWithCode({ displayName: 'CF缓存测试', role: 'member' })
    const guestSecret = 'cf-edge-cache-test-secret-key'
    const env = { DB: d1, SZMS_GUEST_SECRET: guestSecret }

    // 1) Cold anonymous GET /api/bootstrap populates caches.default with public cache-control + ETag.
    d1.resetQueryCount()
    const ctx1 = makeCtx()
    const boot1 = await worker.fetch(new Request('https://szms.example/api/bootstrap'), env, ctx1)
    await ctx1.flush()
    assert.equal(boot1.status, 200)
    const etag1 = boot1.headers.get('etag')
    assert.ok(etag1)
    assert.equal(boot1.headers.get('cache-control'), 'public, max-age=15, s-maxage=60, stale-while-revalidate=300')
    assert.match(boot1.headers.get('vary') ?? '', /Cookie/i)
    assert.ok(d1.getReadCount() > 0)
    const bootBody1 = await boot1.json()
    assert.ok(bootBody1.meta && bootBody1.stats && bootBody1.tips && bootBody1.warnings)

    // 2) Second anonymous GET /api/bootstrap hits caches.default -> STRICTLY 0 D1 SQL queries!
    d1.resetQueryCount()
    const boot2 = await worker.fetch(new Request('https://szms.example/api/bootstrap'), env, makeCtx())
    assert.equal(boot2.status, 200)
    assert.equal(d1.getQueryCount(), 0, 'Edge Cache HIT must execute 0 D1 queries')
    assert.deepEqual(await boot2.json(), bootBody1)

    // 3) Matching If-None-Match on Edge Cache HIT -> 304 Not Modified with 0 D1 SQL!
    d1.resetQueryCount()
    const boot304 = await worker.fetch(
      new Request('https://szms.example/api/bootstrap', { headers: { 'if-none-match': etag1 } }),
      env,
      makeCtx(),
    )
    assert.equal(boot304.status, 304)
    assert.equal(d1.getQueryCount(), 0)

    // 4) Log in member & warm /api/items/:id in caches.default for anonymous first.
    const loginRes = await worker.fetch(new Request('https://szms.example/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-szms-csrf': '1', origin: 'https://szms.example' },
      body: JSON.stringify({ code: member.inviteCode }),
    }), env, makeCtx())
    const memberCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]

    const firstRec = sqliteDb.prepare("SELECT id, shop_id FROM recommendations WHERE status = 'published' LIMIT 1").get()
    const detailUrl = `https://szms.example/api/items/${encodeURIComponent(firstRec.shop_id)}`
    const ctxWarm = makeCtx()
    const anonWarm = await worker.fetch(new Request(detailUrl), env, ctxWarm)
    await ctxWarm.flush()
    assert.equal(anonWarm.status, 200)
    const detailEtagBefore = anonWarm.headers.get('etag')

    // Simulate Isolate B holding a separate in-memory catalogStore warmed BEFORE the write!
    const isolateBStore = createCatalogStore()
    const isoBPre = await handleCloudflareRequest(new Request(detailUrl), env, makeCtx(), {
      edgeCache: null,
      catalogStore: isolateBStore,
    })
    assert.equal((await isoBPre.json()).recommendations.find((r) => r.id === firstRec.id).siteLikes, 0)

    // 5) Member votes 1 -> atomically bumps catalog_version, purges caches.default, invalidates Isolate A!
    const voteCtx = makeCtx()
    const voteRes = await worker.fetch(new Request(`https://szms.example/api/recommendations/${encodeURIComponent(firstRec.id)}/vote`, {
      method: 'POST',
      headers: {
        cookie: memberCookie,
        'content-type': 'application/json',
        'x-szms-csrf': '1',
        origin: 'https://szms.example',
      },
      body: JSON.stringify({ value: 1 }),
    }), env, voteCtx)
    await voteCtx.flush()
    assert.equal(voteRes.status, 200)
    assert.equal(edgeStore.has('https://szms.example/api/bootstrap'), false, 'Edge Cache must purge /api/bootstrap on vote')
    assert.equal(edgeStore.has(detailUrl), false, 'Edge Cache must purge affected /api/items/:id on vote')

    // 6) Member personalized GET bypasses Edge Cache, returns private/no-store + myVote=1, and NEVER pollutes Edge Cache!
    const memberDetail = await worker.fetch(new Request(detailUrl, { headers: { cookie: memberCookie } }), env, makeCtx())
    assert.equal(memberDetail.status, 200)
    assert.equal(memberDetail.headers.get('cache-control'), 'private, no-store')
    assert.equal(edgeStore.has(detailUrl), false, 'Cookie-bearing response must NEVER be stored in Edge Cache')
    const memberDetailBody = await memberDetail.json()
    assert.equal(memberDetailBody.recommendations.find((r) => r.id === firstRec.id).myVote, 1)
    assert.equal(memberDetailBody.recommendations.find((r) => r.id === firstRec.id).siteLikes, 1)

    // 7) Anonymous GET immediately sees siteLikes=1 with myVote=0 and a new ETag!
    const anonAfter = await worker.fetch(new Request(detailUrl, { headers: { 'if-none-match': detailEtagBefore } }), env, makeCtx())
    assert.equal(anonAfter.status, 200)
    assert.notEqual(anonAfter.headers.get('etag'), detailEtagBefore)
    const anonAfterBody = await anonAfter.json()
    assert.equal(anonAfterBody.recommendations.find((r) => r.id === firstRec.id).myVote, 0)
    assert.equal(anonAfterBody.recommendations.find((r) => r.id === firstRec.id).siteLikes, 1)

    // 8) Multi-isolate consistency: Isolate B (whose local store was NOT invalidated in-process) detects catalog_version bump in D1!
    const isoBPost = await handleCloudflareRequest(new Request(detailUrl), env, makeCtx(), {
      edgeCache: null,
      catalogStore: isolateBStore,
    })
    assert.equal((await isoBPost.json()).recommendations.find((r) => r.id === firstRec.id).siteLikes, 1)

    // 9) External D1 sync (e.g. GitHub Actions / wrangler d1 execute) updating ONLY source_content_hash
    //    must immediately invalidate warm Worker isolate without waiting for any community write!
    sqliteDb.prepare(`
      INSERT INTO tips(id, source_row, method, name, icon, example, description, raw)
      VALUES ('tip-gh-actions-sync', 998, '测试', '外部D1同步立即可见', '', '', 'GH Actions 同步校验', 'null')
    `).run()
    sqliteDb.prepare("INSERT INTO app_meta(key, value) VALUES ('source_content_hash', 'external-gh-actions-hash-v2') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run()

    const isoBExternalTips = await handleCloudflareRequest(new Request('https://szms.example/api/tips'), env, makeCtx(), {
      edgeCache: null,
      catalogStore: isolateBStore,
    })
    const isoBExternalBody = await isoBExternalTips.json()
    assert.ok(
      isoBExternalBody.tips.some((t) => t.id === 'tip-gh-actions-sync'),
      'warm D1 isolate must immediately refresh when external sync updates source_content_hash',
    )
  } finally {
    globalThis.caches = prevCaches
    sqliteDb.close()
  }
})

test('Cloudflare Workers handles Xiaoheihe OAuth, Bearer auth, X-SZMS-Guest, and edge-cache bypass on D1', async () => {
  const { sqliteDb, d1 } = createSeededD1Fixture()
  const edgeStore = new Map()
  const edgeCache = {
    async match(req) {
      const key = typeof req === 'string' ? req : req.url
      const hit = edgeStore.get(key)
      if (!hit) return undefined
      return new Response(hit.body.slice(0), { status: hit.status, headers: new Headers(hit.headers) })
    },
    async put(req, res) {
      const key = typeof req === 'string' ? req : req.url
      const body = new Uint8Array(await res.clone().arrayBuffer())
      edgeStore.set(key, { status: res.status, headers: [...res.headers.entries()], body })
    },
    async delete(req) {
      const key = typeof req === 'string' ? req : req.url
      return edgeStore.delete(key)
    },
  }
  try {
    const shopRow = sqliteDb.prepare("SELECT id FROM shops WHERE name = '测试牛腩饭店'").get()
    const recRow = sqliteDb.prepare('SELECT id FROM recommendations WHERE shop_id = ? LIMIT 1').get(shopRow.id)

    // 1) Disabled when env vars are missing.
    const disabledProviders = await handleCloudflareRequest(
      new Request('https://szms.example/api/auth/providers'),
      { DB: d1 },
      makeCtx(),
      { edgeCache },
    )
    assert.deepEqual((await disabledProviders.json()).heybox, { enabled: false })
    const disabledLogin = await handleCloudflareRequest(
      new Request('https://szms.example/api/auth/heybox/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-szms-csrf': '1' },
        body: JSON.stringify({ code: 'abc' }),
      }),
      { DB: d1 },
      makeCtx(),
      { edgeCache },
    )
    assert.equal(disabledLogin.status, 503)
    assert.equal((await disabledLogin.json()).error.code, 'heybox_not_configured')

    // 2) Enabled via env vars with mock Heybox OpenAPI fetch.
    const env = {
      DB: d1,
      SZMS_GUEST_SECRET: 'cf-heybox-guest-secret-0123456789abcdef',
      SZMS_HEYBOX_MINIPROGRAM_ID: 'cf-hb-id',
      SZMS_HEYBOX_MINIPROGRAM_SECRET: 'cf-hb-secret',
      SZMS_HEYBOX_API_BASE: 'https://hb-cf.example',
    }
    const heyboxFetchImpl = async (url, init = {}) => {
      if (String(url) === 'https://hb-cf.example/user_miniprogram/openapi/v1/oauth/token') {
        assert.equal(init.headers?.Authorization, `Basic ${btoa('cf-hb-id:cf-hb-secret')}`)
        const parsed = JSON.parse(init.body)
        if (parsed.code === 'cf-hb-ok') {
          return new Response(JSON.stringify({ access_token: 'cf-hb-at-1', scope: 'openid profile' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
        }
        return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'do not leak' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      if (String(url) === 'https://hb-cf.example/user_miniprogram/openapi/v1/user') {
        assert.equal(init.headers?.Authorization, 'Bearer cf-hb-at-1')
        return new Response(JSON.stringify({ app_user_id: 'cf-hb-u-1', nickname: '云端盒友', avatar: null }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      throw new Error(`Unexpected url ${url}`)
    }

    const enabledProviders = await handleCloudflareRequest(
      new Request('https://szms.example/api/auth/providers'),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    assert.deepEqual((await enabledProviders.json()).heybox, { enabled: true })

    // Prime anonymous edge cache for /api/items/:id.
    const anonItem = await handleCloudflareRequest(
      new Request(`https://szms.example/api/items/${encodeURIComponent(shopRow.id)}`),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    assert.equal(anonItem.status, 200)
    assert.equal((await anonItem.json()).item.checkedIn, false)

    // Login via Heybox on Workers D1.
    const loginRes = await handleCloudflareRequest(
      new Request('https://szms.example/api/auth/heybox/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-szms-csrf': '1' },
        body: JSON.stringify({ code: 'cf-hb-ok' }),
      }),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    assert.equal(loginRes.status, 200)
    assert.equal(loginRes.headers.get('cache-control'), 'no-store')
    const loginBody = await loginRes.json()
    assert.equal(loginBody.ok, true)
    assert.equal(loginBody.autoCreated, true)
    assert.equal(loginBody.user.displayName, '云端盒友')
    assert.equal(loginBody.user.heyboxBound, true)

    // Bearer auth works for /api/auth/me and checkin, and bypasses edge cache on /api/items/:id.
    const meRes = await handleCloudflareRequest(
      new Request('https://szms.example/api/auth/me', {
        headers: { authorization: `Bearer ${loginBody.token}` },
      }),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    assert.equal((await meRes.json()).user.id, loginBody.user.id)

    const checkinRes = await handleCloudflareRequest(
      new Request(`https://szms.example/api/shops/${encodeURIComponent(shopRow.id)}/checkin`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${loginBody.token}`,
          'x-szms-csrf': '1',
          'x-szms-client': 'heybox-miniapp',
        },
      }),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    const checkinBody = await checkinRes.json()
    assert.equal(checkinBody.checkedIn, true)
    assert.equal('guestToken' in checkinBody, false, 'Logged-in checkin must not return guestToken')

    const bearerItem = await handleCloudflareRequest(
      new Request(`https://szms.example/api/items/${encodeURIComponent(shopRow.id)}`, {
        headers: { authorization: `Bearer ${loginBody.token}` },
      }),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    assert.equal(bearerItem.headers.get('cache-control'), 'private, no-store')
    assert.equal((await bearerItem.json()).item.checkedIn, true)

    // Miniapp guest vote returns guestToken and X-SZMS-Guest bypasses edge cache.
    const guestVoteRes = await handleCloudflareRequest(
      new Request(`https://szms.example/api/recommendations/${encodeURIComponent(recRow.id)}/vote`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-szms-csrf': '1',
          'x-szms-client': 'heybox-miniapp',
          'cf-connecting-ip': '203.0.113.55',
        },
        body: JSON.stringify({ value: 1 }),
      }),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    assert.equal(guestVoteRes.status, 200)
    const guestVoteBody = await guestVoteRes.json()
    assert.ok(guestVoteBody.guestToken?.startsWith('v1.'))

    const guestItem = await handleCloudflareRequest(
      new Request(`https://szms.example/api/items/${encodeURIComponent(shopRow.id)}`, {
        headers: { 'x-szms-guest': guestVoteBody.guestToken },
      }),
      env,
      makeCtx(),
      { edgeCache, heyboxFetchImpl },
    )
    assert.equal(guestItem.headers.get('cache-control'), 'private, no-store')
    assert.equal((await guestItem.json()).recommendations.find((r) => r.id === recRow.id).myVote, 1)
  } finally {
    sqliteDb.close()
  }
})

