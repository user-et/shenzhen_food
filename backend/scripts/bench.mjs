#!/usr/bin/env node
/**
 * Reproducible zero-dependency performance benchmark for Node (HTTP + SQLite)
 * and Cloudflare Workers (Mock D1 + optional Mock Edge Cache).
 *
 * Usage:
 *   node backend/scripts/bench.mjs [--db path/to/szms.sqlite] [--json out.json] [--label before]
 */
import http from 'node:http'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

import { TABLE_COLUMNS, TABLE_INSERT_ORDER } from '../../database/lib/backup-format.mjs'
import { createNodeSqliteAdapter } from '../src/node-sqlite-adapter.mjs'
import { createAsyncRepository } from '../src/repository-core.mjs'
import { createServer } from '../src/server.mjs'
import { handleCloudflareRequest } from '../src/cloudflare.mjs'
import { mintSignedGuestToken } from '../src/crypto.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(HERE, '../..')
const DEFAULT_DB = resolve(ROOT, 'database/data/szms.sqlite')
const FRONTEND_DIR = resolve(ROOT, 'frontend')
const D1_INIT_SQL = readFileSync(resolve(ROOT, 'database/d1/0001_init.sql'), 'utf8')

function parseArgs(argv) {
  const args = { db: DEFAULT_DB, json: null, label: 'run', concurrency: 16, iters: 120 }
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]
    if (token === '--db' && argv[i + 1]) args.db = resolve(argv[++i])
    else if (token === '--json' && argv[i + 1]) args.json = resolve(argv[++i])
    else if (token === '--label' && argv[i + 1]) args.label = argv[++i]
    else if (token === '--concurrency' && argv[i + 1]) args.concurrency = Math.max(1, Number.parseInt(argv[++i], 10) || 16)
    else if (token === '--iters' && argv[i + 1]) args.iters = Math.max(10, Number.parseInt(argv[++i], 10) || 120)
  }
  return args
}

function summarize(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b)
  const n = sorted.length
  const pct = (p) => sorted[Math.min(n - 1, Math.max(0, Math.ceil((p / 100) * n) - 1))] ?? 0
  const mean = sorted.reduce((a, b) => a + b, 0) / Math.max(1, n)
  return {
    n,
    minMs: Number(sorted[0]?.toFixed(4) ?? 0),
    meanMs: Number(mean.toFixed(4)),
    p50Ms: Number(pct(50).toFixed(4)),
    p95Ms: Number(pct(95).toFixed(4)),
    p99Ms: Number(pct(99).toFixed(4)),
    maxMs: Number(sorted[n - 1]?.toFixed(4) ?? 0),
  }
}

function httpRequest(agent, port, path, headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const started = performance.now()
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method: 'GET', agent, headers },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const durationMs = performance.now() - started
          const body = Buffer.concat(chunks)
          resolveReq({
            status: res.statusCode ?? 0,
            headers: res.headers,
            bytes: body.byteLength,
            body,
            durationMs,
          })
        })
      },
    )
    req.on('error', rejectReq)
    req.end()
  })
}

async function benchHttpEndpoint(agent, port, path, { headers = {}, seqIters = 100, concurrency = 16, concTotal = 320 } = {}) {
  // Warmup
  const probe = await httpRequest(agent, port, path, headers)
  for (let i = 0; i < 5; i += 1) await httpRequest(agent, port, path, headers)

  // Sequential latency
  const samples = []
  for (let i = 0; i < seqIters; i += 1) {
    const res = await httpRequest(agent, port, path, headers)
    samples.push(res.durationMs)
  }

  // Concurrent throughput
  let issued = 0
  const concStart = performance.now()
  const workers = Array.from({ length: concurrency }, async () => {
    while (issued < concTotal) {
      issued += 1
      await httpRequest(agent, port, path, headers)
    }
  })
  await Promise.all(workers)
  const concElapsedSec = (performance.now() - concStart) / 1000
  const rps = Math.round(concTotal / Math.max(0.0001, concElapsedSec))

  return {
    status: probe.status,
    bytes: probe.bytes,
    encoding: probe.headers['content-encoding'] ?? 'identity',
    etag: probe.headers.etag ?? null,
    cacheControl: probe.headers['cache-control'] ?? null,
    ...summarize(samples),
    rps,
  }
}

function createInstrumentedMockD1(dbPath) {
  const seed = new DatabaseSync(dbPath, { readOnly: true })
  const mem = new DatabaseSync(':memory:')
  mem.exec('PRAGMA foreign_keys = ON')
  mem.exec(D1_INIT_SQL)
  for (const table of TABLE_INSERT_ORDER) {
    const cols = TABLE_COLUMNS[table]
    const rows = seed.prepare(`SELECT ${cols.map((c) => `"${c}"`).join(', ')} FROM "${table}"`).all()
    if (rows.length === 0) continue
    const ordered = table === 'shops'
      ? [...rows.filter((r) => r.status !== 'merged'), ...rows.filter((r) => r.status === 'merged')]
      : rows
    const stmt = mem.prepare(
      `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    )
    for (const row of ordered) stmt.run(...cols.map((c) => row[c] ?? null))
  }
  seed.close()

  let sqlCount = 0
  let rpcCount = 0
  const READ_SQL = /^\s*(SELECT|WITH|EXPLAIN)\b/i
  const RETURNING_SQL = /\bRETURNING\b/i

  function execOne(sql, params) {
    sqlCount += 1
    const stmt = mem.prepare(sql)
    if (READ_SQL.test(sql) || RETURNING_SQL.test(sql)) {
      const results = stmt.all(...params).map((row) => ({ ...row }))
      return { results, success: true, meta: { changes: 0, last_row_id: null } }
    }
    const info = stmt.run(...params)
    return { results: [], success: true, meta: { changes: Number(info?.changes ?? 0), last_row_id: info?.lastInsertRowid ?? null } }
  }

  function makePrepared(sql, boundParams = []) {
    return {
      _sql: sql,
      _params: boundParams,
      bind(...params) {
        return makePrepared(sql, params)
      },
      async all() {
        rpcCount += 1
        return execOne(sql, boundParams)
      },
      async first(colName) {
        rpcCount += 1
        const res = execOne(sql, boundParams)
        const row = res.results[0] ?? null
        if (!row) return null
        return colName ? row[colName] : row
      },
      async run() {
        rpcCount += 1
        return execOne(sql, boundParams)
      },
    }
  }

  const d1 = {
    prepare: (sql) => makePrepared(sql),
    async batch(stmts) {
      rpcCount += 1
      const out = []
      for (const stmt of stmts) out.push(execOne(stmt._sql, stmt._params))
      return out
    },
    metrics: () => ({ sqlCount, rpcCount }),
    reset: () => { sqlCount = 0; rpcCount = 0 },
    close: () => mem.close(),
  }
  return d1
}

function createMockEdgeCache() {
  const store = new Map()
  return {
    async match(req) {
      const url = typeof req === 'string' ? req : req.url
      const hit = store.get(url)
      if (!hit) return undefined
      return new Response(hit.body.slice(0), { status: hit.status, headers: new Headers(hit.headers) })
    },
    async put(req, res) {
      const url = typeof req === 'string' ? req : req.url
      const body = new Uint8Array(await res.clone().arrayBuffer())
      store.set(url, { status: res.status, headers: [...res.headers.entries()], body })
    },
    async delete(req) {
      const url = typeof req === 'string' ? req : req.url
      return store.delete(url)
    },
    clear: () => store.clear(),
    size: () => store.size,
  }
}

function makeCtx() {
  const tasks = []
  return {
    waitUntil(p) { tasks.push(Promise.resolve(p)) },
    async flush() { while (tasks.length) { const batch = tasks.splice(0); await Promise.allSettled(batch) } },
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!existsSync(args.db)) {
    throw new Error(`Database not found at ${args.db}. Run pnpm build:db first.`)
  }

  const guestSecret = 'bench-deterministic-guest-secret-key-2026'
  const guestMinted = await mintSignedGuestToken(guestSecret)
  const guestCookieHeader = `szms_guest=${guestMinted.cookieValue}`

  // Discover sample shop id from DB.
  const inspectDb = new DatabaseSync(args.db, { readOnly: true })
  const sampleShop = inspectDb.prepare(`
    SELECT s.id, s.name FROM shops s
    WHERE s.status = 'active'
      AND EXISTS (SELECT 1 FROM recommendations r WHERE r.shop_id = s.id AND r.status = 'published')
    ORDER BY s.sort_order ASC LIMIT 1
  `).get()
  const counts = {
    shops: inspectDb.prepare("SELECT COUNT(*) AS n FROM shops WHERE status = 'active'").get().n,
    recommendations: inspectDb.prepare("SELECT COUNT(*) AS n FROM recommendations WHERE status = 'published'").get().n,
    reports: inspectDb.prepare("SELECT COUNT(*) AS n FROM reports WHERE status = 'published'").get().n,
    tips: inspectDb.prepare('SELECT COUNT(*) AS n FROM tips').get().n,
  }
  inspectDb.close()
  const sampleId = sampleShop.id

  const results = {
    label: args.label,
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    dataset: { dbPath: args.db, ...counts, sampleId, sampleName: sampleShop.name },
    nodeRepoCold: {},
    nodeRepoWarm: {},
    nodeHttp: {},
    cloudflareMockD1: {},
  }

  // -------------------------------------------------------------------------
  // 1. Node Repository Direct: Cold (uncached/rebuilt) vs Warm
  // -------------------------------------------------------------------------
  const repoOps = [
    ['getMeta', (r) => r.getMeta()],
    ['getStats', (r) => r.getStats()],
    ['listItems(default)', (r) => r.listItems({})],
    ['listItems(q=潮汕)', (r) => r.listItems({ q: '潮汕' })],
    ['listItems(praise+福田)', (r) => r.listItems({ sort: 'praise', district: '福田区' })],
    ['getItem(sample)', (r) => r.getItem(sampleId)],
    ['getItem(guest)', (r) => r.getItem(sampleId, { guestHash: guestMinted.guestHash })],
    ['suggest(潮汕)', (r) => r.suggest('潮汕', 6)],
    ['listWarnings', (r) => r.listWarnings('')],
    ['listTips', (r) => r.listTips()],
    ['randomItem', (r) => r.randomItem({})],
  ]

  // Cold: fresh repository per iteration (15 iters each)
  for (const [name, fn] of repoOps) {
    const samples = []
    for (let i = 0; i < 15; i += 1) {
      const adapter = createNodeSqliteAdapter(args.db, { readOnly: true })
      const repo = createAsyncRepository(adapter)
      const t0 = performance.now()
      await fn(repo)
      samples.push(performance.now() - t0)
      repo.close()
    }
    results.nodeRepoCold[name] = summarize(samples)
  }

  // Warm: single warm repository (300 iters each)
  {
    const adapter = createNodeSqliteAdapter(args.db, { readOnly: true })
    const repo = createAsyncRepository(adapter)
    if (typeof repo.getBootstrap === 'function') {
      repoOps.push(['getBootstrap', (r) => r.getBootstrap()])
    }
    for (const [name, fn] of repoOps) {
      await fn(repo) // warm
      const samples = []
      for (let i = 0; i < 300; i += 1) {
        const t0 = performance.now()
        await fn(repo)
        samples.push(performance.now() - t0)
      }
      results.nodeRepoWarm[name] = summarize(samples)
    }
    repo.close()
  }

  // -------------------------------------------------------------------------
  // 2. Node HTTP Server End-to-End (Loopback + Keep-Alive)
  // -------------------------------------------------------------------------
  const server = createServer({
    dbPath: args.db,
    frontendDir: FRONTEND_DIR,
    backupIntervalMs: 0,
    syncIntervalMs: 0,
    guestSecret,
  })
  await new Promise((res, rej) => {
    server.once('error', rej)
    server.listen(0, '127.0.0.1', res)
  })
  const port = server.address().port
  const agent = new http.Agent({ keepAlive: true, maxSockets: Math.max(32, args.concurrency * 2) })

  try {
    const httpEndpoints = [
      ['GET /api/meta', '/api/meta', {}],
      ['GET /api/meta (br)', '/api/meta', { 'Accept-Encoding': 'br, gzip' }],
      ['GET /api/stats', '/api/stats', {}],
      ['GET /api/items', '/api/items', {}],
      ['GET /api/items (br)', '/api/items', { 'Accept-Encoding': 'br, gzip' }],
      ['GET /api/items?q=潮汕', `/api/items?q=${encodeURIComponent('潮汕')}`, {}],
      ['GET /api/items/:id', `/api/items/${encodeURIComponent(sampleId)}`, {}],
      ['GET /api/items/:id (guest)', `/api/items/${encodeURIComponent(sampleId)}`, { Cookie: guestCookieHeader }],
      ['GET /api/suggest?q=潮汕', `/api/suggest?q=${encodeURIComponent('潮汕')}`, {}],
      ['GET /api/warnings', '/api/warnings', {}],
      ['GET /api/tips', '/api/tips', {}],
      ['GET /api/random', '/api/random', {}],
      ['GET /api/bootstrap', '/api/bootstrap', {}],
      ['GET /api/bootstrap (br)', '/api/bootstrap', { 'Accept-Encoding': 'br, gzip' }],
      ['GET / (static plain)', '/', {}],
      ['GET / (static br)', '/', { 'Accept-Encoding': 'br, gzip' }],
      ['GET /src/main.js (br)', '/src/main.js', { 'Accept-Encoding': 'br, gzip' }],
    ]

    for (const [label, path, headers] of httpEndpoints) {
      results.nodeHttp[label] = await benchHttpEndpoint(agent, port, path, {
        headers,
        seqIters: args.iters,
        concurrency: args.concurrency,
        concTotal: args.concurrency * 20,
      })
    }

    // Also test 304 Not Modified on /api/meta (if ETag present) and /src/main.js
    const mainJsProbe = await httpRequest(agent, port, '/src/main.js')
    if (mainJsProbe.headers.etag) {
      results.nodeHttp['GET /src/main.js (304)'] = await benchHttpEndpoint(agent, port, '/src/main.js', {
        headers: { 'If-None-Match': mainJsProbe.headers.etag },
        seqIters: args.iters,
        concurrency: args.concurrency,
        concTotal: args.concurrency * 20,
      })
    }
    const metaProbe = await httpRequest(agent, port, '/api/meta')
    if (metaProbe.headers.etag) {
      results.nodeHttp['GET /api/meta (304)'] = await benchHttpEndpoint(agent, port, '/api/meta', {
        headers: { 'If-None-Match': metaProbe.headers.etag },
        seqIters: args.iters,
        concurrency: args.concurrency,
        concTotal: args.concurrency * 20,
      })
    }

    // Home initial load: 4 parallel calls vs 1 /api/bootstrap call
    const home4Samples = []
    for (let i = 0; i < 60; i += 1) {
      const t0 = performance.now()
      await Promise.all([
        httpRequest(agent, port, '/api/meta', { 'Accept-Encoding': 'br, gzip' }),
        httpRequest(agent, port, '/api/stats', { 'Accept-Encoding': 'br, gzip' }),
        httpRequest(agent, port, '/api/tips', { 'Accept-Encoding': 'br, gzip' }),
        httpRequest(agent, port, '/api/warnings', { 'Accept-Encoding': 'br, gzip' }),
      ])
      home4Samples.push(performance.now() - t0)
    }
    results.nodeHttp['HOME 4-parallel (meta+stats+tips+warnings)'] = summarize(home4Samples)
  } finally {
    agent.destroy()
    server.closeAllConnections?.()
    await new Promise((res) => server.close(res))
  }

  // -------------------------------------------------------------------------
  // 3. Cloudflare Workers + Mock D1 (Cold / Warm Isolate / Edge Cache Hit)
  // -------------------------------------------------------------------------
  const d1 = createInstrumentedMockD1(args.db)
  const edgeCache = createMockEdgeCache()
  const prevCaches = globalThis.caches
  globalThis.caches = { default: edgeCache }

  try {
    const cfEndpoints = [
      ['GET /api/meta', 'https://szms.example/api/meta', {}],
      ['GET /api/stats', 'https://szms.example/api/stats', {}],
      ['GET /api/items', 'https://szms.example/api/items', {}],
      ['GET /api/items?q=潮汕', `https://szms.example/api/items?q=${encodeURIComponent('潮汕')}`, {}],
      ['GET /api/items/:id', `https://szms.example/api/items/${encodeURIComponent(sampleId)}`, {}],
      ['GET /api/items/:id (guest)', `https://szms.example/api/items/${encodeURIComponent(sampleId)}`, { Cookie: guestCookieHeader }],
      ['GET /api/suggest?q=潮汕', `https://szms.example/api/suggest?q=${encodeURIComponent('潮汕')}`, {}],
      ['GET /api/warnings', 'https://szms.example/api/warnings', {}],
      ['GET /api/tips', 'https://szms.example/api/tips', {}],
      ['GET /api/random', 'https://szms.example/api/random', {}],
      ['GET /api/bootstrap', 'https://szms.example/api/bootstrap', {}],
    ]

    const env = { DB: d1, SZMS_GUEST_SECRET: guestSecret }
    const SIMULATED_D1_RPC_MS = 15 // realistic D1 remote RPC RTT for modeling

    for (const [label, url, headers] of cfEndpoints) {
      // Cold: empty edge cache
      edgeCache.clear()
      d1.reset()
      const ctx1 = makeCtx()
      const tCold = performance.now()
      const res1 = await handleCloudflareRequest(new Request(url, { headers }), env, ctx1)
      await res1.arrayBuffer()
      await ctx1.flush()
      const coldLocalMs = performance.now() - tCold
      const coldMetrics = d1.metrics()

      // Warm (same isolate, edge cache may hit for public GETs)
      d1.reset()
      const warmSamples = []
      let warmStatus = res1.status
      let warmCacheHeader = res1.headers.get('cache-control')
      let warmEtag = res1.headers.get('etag')
      const warmRuns = 50
      for (let i = 0; i < warmRuns; i += 1) {
        const ctxW = makeCtx()
        const tW = performance.now()
        const resW = await handleCloudflareRequest(new Request(url, { headers }), env, ctxW)
        warmStatus = resW.status
        warmCacheHeader = resW.headers.get('cache-control')
        warmEtag = resW.headers.get('etag')
        await resW.arrayBuffer()
        await ctxW.flush()
        warmSamples.push(performance.now() - tW)
      }
      const warmTotalMetrics = d1.metrics()
      const warmSqlPerReq = Number((warmTotalMetrics.sqlCount / warmRuns).toFixed(2))
      const warmRpcPerReq = Number((warmTotalMetrics.rpcCount / warmRuns).toFixed(2))

      // Warm isolate WITHOUT edge cache hit (e.g., cache miss at PoP, warm V8 isolate)
      d1.reset()
      const noEdgeSamples = []
      const noEdgeRuns = 25
      for (let i = 0; i < noEdgeRuns; i += 1) {
        edgeCache.clear()
        const ctxN = makeCtx()
        const tN = performance.now()
        const resN = await handleCloudflareRequest(new Request(url, { headers }), env, ctxN)
        await resN.arrayBuffer()
        await ctxN.flush()
        noEdgeSamples.push(performance.now() - tN)
      }
      const noEdgeMetrics = d1.metrics()
      const noEdgeSqlPerReq = Number((noEdgeMetrics.sqlCount / noEdgeRuns).toFixed(2))
      const noEdgeRpcPerReq = Number((noEdgeMetrics.rpcCount / noEdgeRuns).toFixed(2))

      results.cloudflareMockD1[label] = {
        status: warmStatus,
        cacheControl: warmCacheHeader,
        etag: warmEtag,
        cold: {
          sqlCount: coldMetrics.sqlCount,
          rpcCount: coldMetrics.rpcCount,
          localMs: Number(coldLocalMs.toFixed(4)),
          modeled15msRpcMs: Number((coldLocalMs + coldMetrics.rpcCount * SIMULATED_D1_RPC_MS).toFixed(2)),
        },
        warmIsolateNoEdge: {
          sqlPerReq: noEdgeSqlPerReq,
          rpcPerReq: noEdgeRpcPerReq,
          ...summarize(noEdgeSamples),
          modeled15msRpcP50Ms: Number((summarize(noEdgeSamples).p50Ms + noEdgeRpcPerReq * SIMULATED_D1_RPC_MS).toFixed(2)),
        },
        warmWithEdgeCache: {
          sqlPerReq: warmSqlPerReq,
          rpcPerReq: warmRpcPerReq,
          ...summarize(warmSamples),
          modeled15msRpcP50Ms: Number((summarize(warmSamples).p50Ms + warmRpcPerReq * SIMULATED_D1_RPC_MS).toFixed(2)),
        },
      }
    }
  } finally {
    globalThis.caches = prevCaches
    d1.close()
  }

  // Pretty-print concise summary table
  console.log(`\n=== SZMS Benchmark [${args.label}] (${counts.shops} shops, ${counts.recommendations} recs, ${counts.reports} reports) ===`)
  console.log('\n[1] Node Repository Direct (Cold SQLite vs Warm):')
  for (const [k, v] of Object.entries(results.nodeRepoCold)) {
    const w = results.nodeRepoWarm[k]
    console.log(`  ${k.padEnd(24)} cold p50=${v.p50Ms.toFixed(3)}ms  |  warm p50=${w.p50Ms.toFixed(4)}ms  p99=${w.p99Ms.toFixed(4)}ms`)
  }
  if (results.nodeRepoWarm.getBootstrap) {
    const w = results.nodeRepoWarm.getBootstrap
    console.log(`  ${'getBootstrap'.padEnd(24)} warm p50=${w.p50Ms.toFixed(4)}ms  p99=${w.p99Ms.toFixed(4)}ms`)
  }

  console.log('\n[2] Node HTTP Server (127.0.0.1 loopback, concurrency=' + args.concurrency + '):')
  for (const [k, v] of Object.entries(results.nodeHttp)) {
    if (v.rps !== undefined) {
      console.log(`  ${k.padEnd(44)} ${v.status} ${String(v.bytes).padStart(6)}B (${v.encoding.padEnd(8)}) p50=${v.p50Ms.toFixed(3)}ms p95=${v.p95Ms.toFixed(3)}ms p99=${v.p99Ms.toFixed(3)}ms | ${String(v.rps).padStart(6)} req/s`)
    } else {
      console.log(`  ${k.padEnd(44)} p50=${v.p50Ms.toFixed(3)}ms p95=${v.p95Ms.toFixed(3)}ms p99=${v.p99Ms.toFixed(3)}ms`)
    }
  }

  console.log('\n[3] Cloudflare Workers + Mock D1:')
  for (const [k, v] of Object.entries(results.cloudflareMockD1)) {
    console.log(
      `  ${k.padEnd(28)} ${v.status} | cold: ${String(v.cold.sqlCount).padStart(2)} SQL / ${v.cold.rpcCount} RPC (${v.cold.localMs.toFixed(2)}ms local)`
      + ` | warmIsolate: ${String(v.warmIsolateNoEdge.sqlPerReq).padStart(4)} SQL / ${v.warmIsolateNoEdge.rpcPerReq} RPC (p50=${v.warmIsolateNoEdge.p50Ms.toFixed(3)}ms)`
      + ` | edgeCache: ${String(v.warmWithEdgeCache.sqlPerReq).padStart(4)} SQL / ${v.warmWithEdgeCache.rpcPerReq} RPC (p50=${v.warmWithEdgeCache.p50Ms.toFixed(3)}ms)`,
    )
  }

  if (args.json) {
    mkdirSync(dirname(args.json), { recursive: true })
    writeFileSync(args.json, `${JSON.stringify(results, null, 2)}\n`)
    console.log(`\nSaved JSON report to ${args.json}`)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
