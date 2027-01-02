/**
 * Node HTTP server: serves the unified Fetch API app (`/api/*`, `/go/map/:id`)
 * plus static frontend files (with in-memory pre-compressed br/gzip caching and
 * ETag / Last-Modified / 304), anonymous public API fast-path, startup schema
 * validation, scheduled local SQLite backups, and optional periodic sheet auto-sync.
 * No framework or third-party runtime dependency is required.
 */
import { createServer as createHttpServer } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib'

import { DEFAULT_DOC_ID } from '../../database/lib/sheet-fetch-web.mjs'
import { matchesIfNoneMatch } from './catalog-cache.mjs'
import { createNodeSqliteAdapter } from './node-sqlite-adapter.mjs'
import { createAsyncRepository } from './repository-core.mjs'
import { createAsyncCommunityStore } from './community-core.mjs'
import { createBaiduMapResolver } from './baidu-map.mjs'
import { createHeyboxClient } from './heybox.mjs'
import { createWechatClient } from './wechat.mjs'
import { createRateLimiter } from './rate-limit.mjs'
import { syncSheetToDatabase } from './sheet-sync.mjs'
import {
  CSP,
  DEFAULT_GUEST_MINT_LIMIT,
  DEFAULT_GUEST_MINT_WINDOW_MS,
  DEFAULT_GUEST_WRITE_LIMIT,
  DEFAULT_GUEST_WRITE_WINDOW_MS,
  DEFAULT_NODE_PUBLIC_CACHE_CONTROL,
  SECURITY_HEADERS,
  createFetchHandler,
  decodePath,
  hasViewerAuthHeaders,
  isBlockedStaticPath,
  matchPublicCatalogRoute,
  parseNonNegativeInt,
} from './app.mjs'
import { backupDatabase } from '../../database/scripts/backup-db.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '../..')
const DEFAULT_DB_PATH = resolve(PROJECT_ROOT, 'database/data/szms.sqlite')
const DEFAULT_FRONTEND_DIR = resolve(PROJECT_ROOT, 'frontend')

const REQUIRED_TABLES = [
  'app_meta', 'categories', 'districts', 'source_tabs', 'users', 'invite_codes',
  'auth_identities', 'oauth_states', 'sessions', 'submissions', 'shops',
  'recommendations', 'reports', 'recommendation_votes', 'legacy_shop_votes',
  'guest_recommendation_votes', 'shop_checkins', 'shop_reviews',
  'source_commenter_accounts', 'source_reviews', 'moderation_log', 'tips',
  'actions', 'likes_entries', 'about_notes',
]
const REQUIRED_SHOP_STATS_COLUMNS = [
  'site_like_count', 'site_dislike_count', 'site_checkin_count',
  'legacy_like_count', 'legacy_dislike_count',
]

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

const COMPRESSIBLE_CONTENT_TYPE = /^(?:text\/|application\/(?:javascript|json)|image\/svg\+xml)/i
const STATIC_COMPRESS_MIN_BYTES = 512
const MAX_STATIC_CACHE_ENTRIES = 128
const MAX_API_COMPRESSION_CACHE = 128
const DEFAULT_STATIC_REVALIDATE_MS = 1000

const METHOD_NOT_ALLOWED_STATIC_BODY = Buffer.from(
  JSON.stringify({ error: { code: 'method_not_allowed', message: '只支持 GET / HEAD' } }),
)
const ITEM_NOT_FOUND_BODY = Buffer.from(
  JSON.stringify({ error: { code: 'not_found', message: '找不到这条记录' } }),
)
const INTERNAL_ERROR_BODY = Buffer.from(
  JSON.stringify({ error: { code: 'internal_error', message: '服务器内部错误' } }),
)

function putBoundedMap(map, maxSize, key, value) {
  if (map.size >= maxSize && !map.has(key)) {
    map.delete(map.keys().next().value)
  }
  map.set(key, value)
  return value
}

function negotiateEncoding(acceptEncodingHeader) {
  if (!acceptEncodingHeader) return 'identity'
  let brQ = -1
  let gzipQ = -1
  for (const part of String(acceptEncodingHeader).toLowerCase().split(',')) {
    const tokens = part.split(';').map((t) => t.trim()).filter(Boolean)
    if (tokens.length === 0) continue
    const coding = tokens[0]
    if (coding !== 'br' && coding !== 'gzip') continue
    let q = 1
    for (let i = 1; i < tokens.length; i += 1) {
      const eq = tokens[i].indexOf('=')
      if (eq < 0) continue
      if (tokens[i].slice(0, eq).trim() === 'q') {
        const parsed = Number.parseFloat(tokens[i].slice(eq + 1).trim())
        q = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0
      }
    }
    if (coding === 'br' && q > brQ) brQ = q
    else if (coding === 'gzip' && q > gzipQ) gzipQ = q
  }
  if (brQ > 0 && brQ >= gzipQ) return 'br'
  if (gzipQ > 0) return 'gzip'
  return 'identity'
}

function buildCompressedVariants(rawBuffer, { minBytes = STATIC_COMPRESS_MIN_BYTES, brQuality = 5, gzipLevel = 6 } = {}) {
  if (rawBuffer.byteLength < minBytes) return { raw: rawBuffer, br: null, gzip: null }
  let br = null
  let gzip = null
  try {
    const compressed = brotliCompressSync(rawBuffer, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: brQuality } })
    if (compressed.byteLength < rawBuffer.byteLength) br = compressed
  } catch { /* ignore */ }
  try {
    const compressed = gzipSync(rawBuffer, { level: gzipLevel })
    if (compressed.byteLength < rawBuffer.byteLength) gzip = compressed
  } catch { /* ignore */ }
  return { raw: rawBuffer, br, gzip }
}

function writeCompressedPayload(res, baseHeaders, variants, acceptEncoding, headOnly) {
  const enc = negotiateEncoding(acceptEncoding)
  let payload = variants.raw
  const headers = { ...baseHeaders }
  if (enc === 'br' && variants.br) {
    payload = variants.br
    headers['Content-Encoding'] = 'br'
  } else if (enc === 'gzip' && variants.gzip) {
    payload = variants.gzip
    headers['Content-Encoding'] = 'gzip'
  }
  headers['Content-Length'] = payload.byteLength
  res.writeHead(200, headers)
  if (headOnly) res.end()
  else res.end(payload)
}

function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep))
}

function parseNodeRequestUrl(req) {
  const raw = req.url ?? '/'
  if (raw.startsWith('//') || raw.includes('\0')) return null
  const forwardedProto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase()
  const proto = forwardedProto === 'https' || Boolean(req.socket?.encrypted) ? 'https' : 'http'
  const rawHost = String(req.headers.host ?? 'localhost').trim()
  if (!rawHost || /[\s/@\\]/.test(rawHost)) return null
  try {
    return raw.startsWith('/') ? new URL(`${proto}://${rawHost}${raw}`) : new URL(raw)
  } catch {
    return null
  }
}

function normalizeIp(raw) {
  const ip = String(raw ?? '').trim().toLowerCase()
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

function isTrustedProxyIp(ip) {
  if (!ip) return false
  return ip === '::1' || ip === '127.0.0.1' || ip.startsWith('127.')
    || ip.startsWith('10.') || ip.startsWith('192.168.')
    || /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
    || ip.startsWith('fc') || ip.startsWith('fd')
}

function resolveNodeClientIp(req, { trustCfHeaders = false } = {}) {
  const remoteIp = normalizeIp(req.socket?.remoteAddress)
  if (isTrustedProxyIp(remoteIp)) {
    if (trustCfHeaders) {
      const cfIp = String(req.headers['cf-connecting-ip'] ?? '').trim()
      if (cfIp) return cfIp
    }
    const rawXff = req.headers['x-forwarded-for']
    const parts = (Array.isArray(rawXff) ? rawXff.join(',') : String(rawXff ?? ''))
      .split(',').map((part) => part.trim()).filter(Boolean)
    if (parts.length > 0) return parts[parts.length - 1]
  }
  return remoteIp || 'unknown'
}

function toWebRequest(req, url) {
  const method = (req.method ?? 'GET').toUpperCase()
  const headers = new Headers()
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else {
      headers.set(key, value)
    }
  }
  const init = { method, headers }
  if (method !== 'GET' && method !== 'HEAD') {
    init.body = Readable.toWeb(req)
    init.duplex = 'half'
  }
  return new Request(url.href, init)
}

async function writeWebResponse(req, res, response, headOnly = false) {
  const outHeaders = {}
  for (const [key, value] of response.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie') continue
    outHeaders[key] = value
  }
  const setCookies = response.headers.getSetCookie?.() ?? []
  if (setCookies.length === 1) outHeaders['set-cookie'] = setCookies[0]
  else if (setCookies.length > 1) outHeaders['set-cookie'] = setCookies

  if (headOnly || response.status === 204 || response.status === 302 || response.status === 304) {
    if (response.body) { try { await response.body.cancel() } catch { /* ignore */ } }
    res.writeHead(response.status, outHeaders)
    res.end()
    return
  }

  let buffer = Buffer.from(await response.arrayBuffer())
  const contentType = response.headers.get('content-type') ?? ''
  if (
    buffer.byteLength >= STATIC_COMPRESS_MIN_BYTES
    && !response.headers.get('content-encoding')
    && COMPRESSIBLE_CONTENT_TYPE.test(contentType)
  ) {
    const enc = negotiateEncoding(req.headers['accept-encoding'])
    if (enc === 'br') {
      try {
        const compressed = brotliCompressSync(buffer, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
        if (compressed.byteLength < buffer.byteLength) {
          buffer = compressed
          outHeaders['content-encoding'] = 'br'
        }
      } catch { /* ignore */ }
    } else if (enc === 'gzip') {
      try {
        const compressed = gzipSync(buffer, { level: 5 })
        if (compressed.byteLength < buffer.byteLength) {
          buffer = compressed
          outHeaders['content-encoding'] = 'gzip'
        }
      } catch { /* ignore */ }
    }
    if (outHeaders['content-encoding']) {
      const vary = outHeaders.vary || outHeaders.Vary || ''
      if (!/accept-encoding/i.test(vary)) {
        outHeaders.vary = vary ? `${vary}, Accept-Encoding` : 'Accept-Encoding'
      }
    }
  }
  outHeaders['content-length'] = buffer.byteLength
  res.writeHead(response.status, outHeaders)
  res.end(buffer)
}

/**
 * Validate that the SQLite database matches the current v2 schema before serving requests.
 */
export function verifyDatabaseSchema(db, dbPath) {
  const existingObjects = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table', 'view')").all().map((row) => row.name),
  )
  const missingTables = REQUIRED_TABLES.filter((name) => !existingObjects.has(name))
  const missingViews = existingObjects.has('shop_stats') ? [] : ['shop_stats']
  const missingStatsCols = existingObjects.has('shop_stats')
    ? REQUIRED_SHOP_STATS_COLUMNS.filter((col) => !new Set(db.prepare('PRAGMA table_info(shop_stats)').all().map((r) => r.name)).has(col))
    : []
  const authIdentitiesSql = existingObjects.has('auth_identities')
    ? (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'auth_identities'").get()?.sql ?? '')
    : ''
  const missingHeyboxAuth = existingObjects.has('auth_identities')
    && (!/provider\s+IN\s*\([^)]*'heybox'/i.test(authIdentitiesSql)
      || !/channel\s+IN\s*\([^)]*'miniapp'/i.test(authIdentitiesSql))

  if (missingTables.length > 0 || missingViews.length > 0 || missingStatsCols.length > 0 || missingHeyboxAuth) {
    const details = []
    if (missingTables.length > 0) details.push(`缺少表：${missingTables.join(', ')}`)
    if (missingViews.length > 0) details.push(`缺少视图：${missingViews.join(', ')}`)
    if (missingStatsCols.length > 0) details.push(`shop_stats 视图缺少列：${missingStatsCols.join(', ')}`)
    if (missingHeyboxAuth) details.push('auth_identities 缺少 heybox/miniapp 身份约束')
    const error = new Error(
      `运行库 Schema 版本不兼容（${dbPath}）：${details.join('；')}。`
      + '请先运行 `pnpm migrate:all` 升级现有数据库后再启动服务；如果是全新空库请运行 `pnpm build:db`。',
    )
    error.code = 'schema_outdated'
    throw error
  }
}

export function createServer(options = {}) {
  const dbPath = resolve(options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB_PATH)
  const frontendDir = resolve(options.frontendDir ?? process.env.SZMS_FRONTEND_DIR ?? DEFAULT_FRONTEND_DIR)
  const backupDir = options.backupDir ?? process.env.SZMS_BACKUP_DIR
  const backupKeepDays = options.backupKeepDays !== undefined
    ? parseNonNegativeInt(options.backupKeepDays, 30)
    : parseNonNegativeInt(process.env.SZMS_BACKUP_KEEP_DAYS, 30)
  const backupIntervalHours = options.backupIntervalMs !== undefined
    ? null
    : Number.parseFloat(process.env.SZMS_BACKUP_INTERVAL_HOURS ?? '24')
  const backupIntervalMs = options.backupIntervalMs !== undefined
    ? options.backupIntervalMs
    : (Number.isFinite(backupIntervalHours) && backupIntervalHours > 0 ? backupIntervalHours * 60 * 60 * 1000 : 0)

  const syncIntervalHours = options.syncIntervalMs !== undefined
    ? (options.syncIntervalMs > 0 ? options.syncIntervalMs / (60 * 60 * 1000) : null)
    : Number.parseFloat(process.env.SZMS_SYNC_INTERVAL_HOURS ?? '0')
  const syncIntervalMs = options.syncIntervalMs !== undefined
    ? options.syncIntervalMs
    : (Number.isFinite(syncIntervalHours) && syncIntervalHours > 0 ? syncIntervalHours * 60 * 60 * 1000 : 0)
  const syncDocId = options.syncDocId ?? process.env.SZMS_SYNC_DOC_ID ?? DEFAULT_DOC_ID
  const syncCookie = options.syncCookie ?? process.env.TENCENT_DOCS_COOKIE ?? ''
  const syncFetchImpl = options.syncFetchImpl ?? globalThis.fetch
  const syncBackupBeforeWrite = options.syncBackupBeforeWrite ?? true

  if (!existsSync(dbPath)) {
    throw new Error(`数据库不存在：${dbPath}。请先在项目根目录运行 pnpm build:db。`)
  }

  const writeAdapter = createNodeSqliteAdapter(dbPath, { readOnly: false })
  const readAdapter = createNodeSqliteAdapter(dbPath, { readOnly: true })
  try {
    verifyDatabaseSchema(readAdapter.rawDb, dbPath)
  } catch (error) {
    try { readAdapter.close() } catch { /* ignore */ }
    try { writeAdapter.close() } catch { /* ignore */ }
    throw error
  }

  const community = createAsyncCommunityStore(writeAdapter)
  const repository = createAsyncRepository(readAdapter)
  const r2 = options.r2 ?? null
  const mapResolver = options.mapResolver ?? createBaiduMapResolver({ r2 })
  const wechatClient = options.wechatClient ?? createWechatClient({
    serviceAccount: { appId: process.env.SZMS_WECHAT_SERVICE_APP_ID, appSecret: process.env.SZMS_WECHAT_SERVICE_APP_SECRET },
    websiteApp: { appId: process.env.SZMS_WECHAT_WEBSITE_APP_ID, appSecret: process.env.SZMS_WECHAT_WEBSITE_APP_SECRET },
  })
  const heyboxClient = options.heyboxClient ?? createHeyboxClient({
    miniProgramId: process.env.SZMS_HEYBOX_MINIPROGRAM_ID,
    miniProgramSecret: process.env.SZMS_HEYBOX_MINIPROGRAM_SECRET,
    apiBase: process.env.SZMS_HEYBOX_API_BASE,
  })

  Promise.all([repository.getMeta(), repository.getStats()]).catch(() => {})

  const syncLockKey = `node:${dbPath}`
  let closed = false
  const beforeSyncWrite = syncBackupBeforeWrite
    ? () => {
        if (closed) return
        const result = backupDatabase({ dbPath, backupDir, keepDays: backupKeepDays })
        console.log(`[szms] pre-sync backup: ${result.path}`)
      }
    : null

  const syncConfig = {
    docId: syncDocId,
    cookie: syncCookie,
    autoSyncEnabled: Number.isFinite(syncIntervalMs) && syncIntervalMs > 0,
    intervalHours: Number.isFinite(syncIntervalMs) && syncIntervalMs > 0 ? syncIntervalMs / (60 * 60 * 1000) : null,
    fetchImpl: syncFetchImpl,
    lockKey: syncLockKey,
    beforeWrite: beforeSyncWrite,
  }

  const guestRateLimits = options.guestRateLimits ?? {
    mintLimit: parseNonNegativeInt(process.env.SZMS_GUEST_MINT_LIMIT, DEFAULT_GUEST_MINT_LIMIT),
    mintWindowMs: parseNonNegativeInt(process.env.SZMS_GUEST_MINT_WINDOW_MS, DEFAULT_GUEST_MINT_WINDOW_MS),
    writeLimit: parseNonNegativeInt(process.env.SZMS_GUEST_WRITE_LIMIT, DEFAULT_GUEST_WRITE_LIMIT),
    writeWindowMs: parseNonNegativeInt(process.env.SZMS_GUEST_WRITE_WINDOW_MS, DEFAULT_GUEST_WRITE_WINDOW_MS),
  }

  const trustCfHeaders = options.trustCfHeaders ?? String(process.env.SZMS_TRUST_CF_HEADERS ?? '0') === '1'
  const requestClientIps = new WeakMap()
  const staticCache = new Map()
  const apiCompressionCache = new Map()
  const staticCacheCheckMs = options.staticCacheCheckMs ?? DEFAULT_STATIC_REVALIDATE_MS

  const app = createFetchHandler({
    repository,
    community,
    mapResolver,
    wechatClient,
    heyboxClient,
    publicOrigin: options.publicOrigin ?? process.env.SZMS_PUBLIC_ORIGIN ?? '',
    r2,
    backupAdapter: readAdapter,
    backupKeepDays,
    syncAdapter: writeAdapter,
    syncConfig,
    guestSecret: options.guestSecret ?? process.env.SZMS_GUEST_SECRET ?? '',
    rateLimiter: options.rateLimiter ?? createRateLimiter(),
    guestRateLimits,
    trustCfHeaders,
    resolveClientIp: (request) => requestClientIps.get(request) ?? 'unknown',
    turnstileSecretKey: options.turnstileSecretKey ?? process.env.SZMS_TURNSTILE_SECRET_KEY ?? '',
    turnstileFetchImpl: options.turnstileFetchImpl ?? globalThis.fetch,
    publicCacheControl: DEFAULT_NODE_PUBLIC_CACHE_CONTROL,
  })

  function sendText(res, status, text, headOnly = false) {
    const payload = Buffer.from(text)
    res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': payload.length })
    if (headOnly) res.end()
    else res.end(payload)
  }

  function sendStaticJson(res, status, payloadBuf, extraHeaders = null, headOnly = false) {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...(extraHeaders ?? {}),
      'Content-Length': payloadBuf.byteLength,
    })
    if (headOnly) res.end()
    else res.end(payloadBuf)
  }

  function getCompressedApiEntry(encoded) {
    const cached = apiCompressionCache.get(encoded.etag)
    if (cached) return cached
    const raw = Buffer.from(encoded.bytes.buffer, encoded.bytes.byteOffset, encoded.bytes.byteLength)
    return putBoundedMap(apiCompressionCache, MAX_API_COMPRESSION_CACHE, encoded.etag, buildCompressedVariants(raw))
  }

  async function tryServePublicApiFast(req, res, url, headOnly) {
    if (url.pathname === '/api/random') {
      const params = {
        category: url.searchParams.get('category') ?? '',
        district: url.searchParams.get('district') ?? '',
        exclude: url.searchParams.get('exclude') ?? '',
      }
      const syncPick = repository.tryRandomItemSync(params)
      const data = syncPick.hit ? syncPick.value : await repository.randomItem(params)
      sendStaticJson(res, 200, Buffer.from(JSON.stringify(data)), null, headOnly)
      return true
    }

    if (hasViewerAuthHeaders(req.headers)) return false
    const matched = matchPublicCatalogRoute(url)
    if (!matched) return false

    const syncHit = repository.tryGetEncodedPublicSync(matched.kind, matched.param)
    const encoded = syncHit.hit ? syncHit.encoded : await repository.getEncodedPublic(matched.kind, matched.param)
    if (!encoded) {
      sendStaticJson(res, 404, ITEM_NOT_FOUND_BODY, null, headOnly)
      return true
    }

    const baseHeaders = {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': DEFAULT_NODE_PUBLIC_CACHE_CONTROL,
      ETag: encoded.etag,
      Vary: 'Accept-Encoding, Cookie, Authorization, X-SZMS-Guest',
    }
    if (matchesIfNoneMatch(req.headers['if-none-match'], encoded.etag)) {
      res.writeHead(304, baseHeaders)
      res.end()
      return true
    }

    writeCompressedPayload(res, baseHeaders, getCompressedApiEntry(encoded), req.headers['accept-encoding'], headOnly)
    return true
  }

  async function loadCachedStaticFile(filePath) {
    const now = Date.now()
    const cached = staticCache.get(filePath)
    if (cached && staticCacheCheckMs > 0 && now - cached.checkedAt < staticCacheCheckMs) return cached

    let info
    try {
      info = await stat(filePath)
    } catch (error) {
      staticCache.delete(filePath)
      throw error
    }
    if (!info.isFile()) {
      staticCache.delete(filePath)
      return null
    }
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      cached.checkedAt = now
      return cached
    }

    const raw = await readFile(filePath)
    const type = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    const compressible = COMPRESSIBLE_CONTENT_TYPE.test(type)
    const variants = compressible
      ? buildCompressedVariants(raw, { minBytes: STATIC_COMPRESS_MIN_BYTES, brQuality: 6, gzipLevel: 6 })
      : { raw, br: null, gzip: null }
    return putBoundedMap(staticCache, MAX_STATIC_CACHE_ENTRIES, filePath, {
      mtimeMs: info.mtimeMs,
      size: info.size,
      checkedAt: now,
      type,
      compressible,
      etag: `W/"${info.size.toString(16)}-${Math.trunc(info.mtimeMs).toString(16)}"`,
      lastModified: new Date(info.mtimeMs).toUTCString(),
      ...variants,
    })
  }

  async function sendFile(req, res, filePath, headOnly = false) {
    const entry = await loadCachedStaticFile(filePath)
    if (!entry) return false
    const cacheHeaders = {
      ...SECURITY_HEADERS,
      'Cache-Control': 'no-cache',
      ETag: entry.etag,
      'Last-Modified': entry.lastModified,
    }
    if (entry.type.startsWith('text/html')) cacheHeaders['Content-Security-Policy'] = CSP
    if (entry.compressible) cacheHeaders.Vary = 'Accept-Encoding'

    const ifNoneMatch = req.headers['if-none-match']
    let notModified = false
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.trim()) {
      notModified = matchesIfNoneMatch(ifNoneMatch, entry.etag)
    } else {
      const since = typeof req.headers['if-modified-since'] === 'string' ? Date.parse(req.headers['if-modified-since']) : NaN
      notModified = Number.isFinite(since) && Math.trunc(entry.mtimeMs / 1000) * 1000 <= since
    }
    if (notModified) {
      res.writeHead(304, cacheHeaders)
      res.end()
      return true
    }

    const baseHeaders = { ...cacheHeaders, 'Content-Type': entry.type }
    if (!entry.compressible) {
      baseHeaders['Content-Length'] = entry.raw.byteLength
      res.writeHead(200, baseHeaders)
      if (headOnly) res.end()
      else res.end(entry.raw)
      return true
    }
    writeCompressedPayload(res, baseHeaders, entry, req.headers['accept-encoding'], headOnly)
    return true
  }

  async function handleStatic(req, res, pathname, headOnly) {
    const decoded = decodePath(pathname)
    if (decoded === null || decoded.includes('\0')) { sendText(res, 400, 'Bad request', headOnly); return }
    if (isBlockedStaticPath(decoded)) { sendText(res, 404, 'Not found', headOnly); return }

    const candidate = resolve(frontendDir, decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, ''))
    if (!isInside(frontendDir, candidate)) { sendText(res, 403, 'Forbidden', headOnly); return }

    try {
      if (await sendFile(req, res, candidate, headOnly)) return
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    }

    if (extname(decoded)) { sendText(res, 404, 'Not found', headOnly); return }
    try {
      if (!(await sendFile(req, res, resolve(frontendDir, 'index.html'), headOnly))) {
        sendText(res, 404, 'Not found', headOnly)
      }
    } catch (error) {
      if (error?.code === 'ENOENT') { sendText(res, 404, 'Not found', headOnly); return }
      throw error
    }
  }

  const server = createHttpServer(async (req, res) => {
    const method = (req.method ?? 'GET').toUpperCase()
    const headOnly = method === 'HEAD'
    try {
      const url = parseNodeRequestUrl(req)
      if (!url) { sendText(res, 400, 'Bad request', headOnly); return }

      const pathname = url.pathname
      const isApi = pathname === '/api' || pathname.startsWith('/api/')
      const isMap = /^\/go\/map\/[^/]+$/.test(pathname)

      if (!isApi && !isMap) {
        if (method !== 'GET' && !headOnly) {
          sendStaticJson(res, 405, METHOD_NOT_ALLOWED_STATIC_BODY, { Allow: 'GET, HEAD' }, headOnly)
          return
        }
        await handleStatic(req, res, pathname, headOnly)
        return
      }

      if (isApi && (method === 'GET' || headOnly) && await tryServePublicApiFast(req, res, url, headOnly)) {
        return
      }

      const webRequest = toWebRequest(req, url)
      requestClientIps.set(webRequest, resolveNodeClientIp(req, { trustCfHeaders }))
      const response = await app.fetch(webRequest)
      if (response) {
        await writeWebResponse(req, res, response, headOnly)
        return
      }
      await handleStatic(req, res, pathname, headOnly)
    } catch (error) {
      if (!res.headersSent) {
        console.error('[szms] request failed:', error)
        const rawUrl = String(req.url ?? '')
        if (rawUrl === '/api' || rawUrl.startsWith('/api/') || rawUrl.startsWith('/api?')) {
          sendStaticJson(res, 500, INTERNAL_ERROR_BODY, null, headOnly)
        } else {
          sendText(res, 500, 'Internal server error', headOnly)
        }
      } else {
        res.destroy()
      }
    }
  })

  let backupTimer = null
  if (Number.isFinite(backupIntervalMs) && backupIntervalMs > 0) {
    backupTimer = setInterval(() => {
      if (closed) return
      try {
        console.log(`[szms] backup: ${backupDatabase({ dbPath, backupDir, keepDays: backupKeepDays }).path}`)
      } catch (error) {
        console.error('[szms] automatic backup failed:', error?.message ?? error)
      }
    }, backupIntervalMs)
    backupTimer.unref?.()
  }

  let syncTimer = null
  if (Number.isFinite(syncIntervalMs) && syncIntervalMs > 0) {
    syncTimer = setInterval(() => {
      if (closed) return
      syncSheetToDatabase(writeAdapter, {
        docId: syncDocId, cookie: syncCookie, fetchImpl: syncFetchImpl, r2, lockKey: syncLockKey, beforeWrite: beforeSyncWrite,
      })
        .then((result) => {
          if (closed) return
          if (result?.changed) repository.invalidate?.()
          console.log(
            `[szms] automatic sync (${result.docId}): status=${result.status}, `
            + `shops=+${result.summary.shops.inserted}/~${result.summary.shops.updated}/-${result.summary.shops.hidden}`,
          )
        })
        .catch((error) => {
          if (closed || error?.code === 'sync_in_progress') return
          console.error('[szms] automatic sync failed:', error?.message ?? error)
        })
    }, syncIntervalMs)
    syncTimer.unref?.()
  }

  server.on('close', () => {
    closed = true
    if (backupTimer) clearInterval(backupTimer)
    if (syncTimer) clearInterval(syncTimer)
    staticCache.clear()
    apiCompressionCache.clear()
    try { repository.close() } catch { /* already closed */ }
    try { community.close() } catch { /* already closed */ }
  })

  return server
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const port = Number.parseInt(process.env.SZMS_PORT ?? '43118', 10)
  const host = process.env.SZMS_HOST ?? '127.0.0.1'
  const server = createServer()
  server.once('error', (error) => {
    console.error(`[szms] failed to start: ${error.message}`)
    process.exitCode = 1
  })
  server.listen(port, host, () => {
    console.log(`szms listening on http://${host}:${port}`)
  })
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      server.closeIdleConnections?.()
      server.close(() => process.exit(0))
    })
  }
}
