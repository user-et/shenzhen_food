/**
 * Unified Web Standard Fetch API application handler for `/api/*` and `/go/map/:id`.
 *
 * Shared by:
 * - Cloudflare Workers (`worker/index.mjs`)
 * - Cloudflare Pages Functions (`functions/api/[[path]].js`, `functions/go/map/[id].js`)
 * - Local Node HTTP server (`backend/src/server.mjs`)
 *
 * Zero node:* imports.
 */
import { buildCenteredMapLink, buildMapLink, hasExplicitMapLink } from '../../frontend/src/lib/map.js'
import { matchesIfNoneMatch } from './catalog-cache.mjs'
import { mintSignedGuestToken, randomBase64Url, verifySignedGuestToken } from './crypto.mjs'
import { createRateLimiter, extractClientIp, verifyTurnstileToken } from './rate-limit.mjs'
import { createR2Backup, getR2Backup, listR2Backups } from './r2-backup.mjs'
import { getSyncStatus, syncSheetToDatabase } from './sheet-sync.mjs'

export const SESSION_COOKIE = 'szms_session'
export const OAUTH_STATE_COOKIE = 'szms_oauth_state'
export const GUEST_COOKIE = 'szms_guest'
export const OAUTH_STATE_SECONDS = 10 * 60
export const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
export const GUEST_MAX_AGE_SECONDS = 365 * 24 * 60 * 60
export const MAX_JSON_BYTES = 64 * 1024
export const MAX_ADMIN_SYNC_JSON_BYTES = 4 * 1024 * 1024
export const DEFAULT_NODE_PUBLIC_CACHE_CONTROL = 'public, max-age=0, must-revalidate'
export const DEFAULT_CF_PUBLIC_CACHE_CONTROL = 'public, max-age=15, s-maxage=60, stale-while-revalidate=300'

export const DEFAULT_GUEST_MINT_LIMIT = 3
export const DEFAULT_GUEST_MINT_WINDOW_MS = 10 * 60 * 1000
export const DEFAULT_GUEST_WRITE_LIMIT = 20
export const DEFAULT_GUEST_WRITE_WINDOW_MS = 60 * 1000

export const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
})

export const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'self'",
  "img-src 'self' data:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "font-src 'self'",
].join('; ')

export const BLOCKED_STATIC_PATHS = new Set([
  '/_headers',
  '/_redirects',
  '/_routes.json',
  '/.assetsignore',
  '/src/404.html',
  '/assets/404.html',
])

const PRIVATE_NO_STORE_HEADERS = Object.freeze({
  'Cache-Control': 'private, no-store',
  Vary: 'Cookie, Authorization, X-SZMS-Guest',
})
const STATIC_CATALOG_ROUTE_KIND = Object.freeze(Object.assign(Object.create(null), {
  '/api/bootstrap': 'bootstrap',
  '/api/meta': 'meta',
  '/api/stats': 'stats',
  '/api/tips': 'tips',
  '/api/shop-options': 'shopOptions',
}))

export function parseNonNegativeInt(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const parsed = Number.parseInt(String(value), 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

export function decodePath(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return null
  }
}

export function hasViewerCookieHeader(cookieHeader) {
  if (!cookieHeader) return false
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=')
    if (idx < 0) continue
    const key = part.slice(0, idx).trim()
    if ((key === SESSION_COOKIE || key === GUEST_COOKIE) && part.slice(idx + 1).trim()) {
      return true
    }
  }
  return false
}

export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return ''
  const match = authHeader.trim().match(/^Bearer\s+(.+)$/i)
  return match ? match[1].trim() : ''
}

export function hasViewerAuthHeaders(headers) {
  if (!headers) return false
  const get = typeof headers.get === 'function'
    ? (name) => headers.get(name)
    : (name) => headers[name] ?? headers[name.toLowerCase()]
  if (hasViewerCookieHeader(get('cookie'))) return true
  if (extractBearerToken(get('authorization'))) return true
  if (String(get('x-szms-guest') ?? '').trim()) return true
  return false
}

export function isBlockedStaticPath(pathname) {
  return BLOCKED_STATIC_PATHS.has(String(pathname ?? '').replace(/\/+/g, '/'))
}

export function hasFileExtension(pathname) {
  const segment = String(pathname ?? '').split('/').pop() ?? ''
  const dot = segment.lastIndexOf('.')
  return dot > 0 && dot < segment.length - 1
}

/**
 * Single source of truth for public cacheable catalog API routes shared across
 * `app.mjs`, `cloudflare.mjs` (Edge Cache fast-path), and `server.mjs` (Node pre-compressed fast-path).
 */
export function matchPublicCatalogRoute(url) {
  const pathname = url.pathname
  const staticKind = STATIC_CATALOG_ROUTE_KIND[pathname]
  if (staticKind) return { kind: staticKind, param: null }
  if (pathname === '/api/warnings') return { kind: 'warnings', param: url.searchParams.get('q') ?? '' }
  if (pathname === '/api/suggest') {
    return { kind: 'suggest', param: { q: url.searchParams.get('q') ?? '', limit: url.searchParams.get('limit') ?? 6 } }
  }
  if (pathname === '/api/items') return { kind: 'items', param: Object.fromEntries(url.searchParams) }
  if (pathname.startsWith('/api/items/')) {
    const segment = pathname.slice('/api/items/'.length)
    if (!segment || segment.includes('/')) return null
    const decoded = decodePath(segment)
    return decoded === null ? null : { kind: 'item', param: decoded }
  }
  return null
}

/**
 * Shared Cloudflare Cache API lookup supporting `If-None-Match` (304) and `HEAD`
 * while safely cancelling unread response bodies.
 */
export async function matchEdgeCacheResponse(edgeCache, urlHref, ifNoneMatch, headOnly) {
  if (!edgeCache || typeof edgeCache.match !== 'function') return null
  try {
    const cached = await edgeCache.match(new Request(urlHref, { method: 'GET' }))
    if (!cached) return null
    const cachedEtag = cached.headers.get('etag')
    if (matchesIfNoneMatch(ifNoneMatch, cachedEtag)) {
      if (cached.body) { try { await cached.body.cancel() } catch { /* ignore */ } }
      return new Response(null, { status: 304, headers: new Headers(cached.headers) })
    }
    if (headOnly) {
      if (cached.body) { try { await cached.body.cancel() } catch { /* ignore */ } }
      return new Response(null, { status: cached.status, headers: new Headers(cached.headers) })
    }
    return cached
  } catch {
    return null
  }
}

function apiError(status, code, message, extra = null) {
  const error = new Error(message)
  error.status = status
  error.code = code
  error.expose = true
  if (extra?.details) error.details = extra.details
  if (extra?.headers) error.headers = extra.headers
  return error
}

function requireDecodedParam(match, invalidMessage) {
  const value = decodePath(match[1])
  if (value === null) throw apiError(400, 'bad_request', invalidMessage)
  return value
}

function parseCookies(request) {
  const header = request.headers.get('cookie') ?? ''
  const cookies = Object.create(null)
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (key) cookies[key] = part.slice(index + 1).trim()
  }
  return cookies
}

function requestIsSecure(request, url) {
  const forwarded = String(request.headers.get('x-forwarded-proto') ?? '').split(',')[0].trim().toLowerCase()
  return forwarded === 'https' || url.protocol === 'https:'
}

function buildCookieHeader(name, value, maxAgeSeconds, secure, path = '/') {
  const parts = [`${name}=${value}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSeconds}`]
  if (maxAgeSeconds === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function normalizeHost(hostHeader, protocol) {
  const raw = String(hostHeader ?? '').split(',')[0].trim().toLowerCase()
  if (!raw) return ''
  try {
    return new URL(`${protocol === 'https:' ? 'https' : 'http'}://${raw}`).host.toLowerCase()
  } catch {
    return ''
  }
}

function requireCsrf(request, url) {
  if (request.headers.get('x-szms-csrf') !== '1') {
    throw apiError(403, 'csrf_failed', '请求缺少同源校验标记')
  }
  const origin = request.headers.get('origin')
  if (!origin) return
  let parsedOrigin = null
  try { parsedOrigin = new URL(origin) } catch { parsedOrigin = null }
  if (!parsedOrigin || (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:')) {
    throw apiError(403, 'origin_mismatch', '请求来源不匹配')
  }
  const requestProto = requestIsSecure(request, url) ? 'https:' : 'http:'
  const expectedHost = normalizeHost(request.headers.get('x-forwarded-host') || request.headers.get('host') || url.host, requestProto)
  if (!expectedHost || parsedOrigin.host.toLowerCase() !== expectedHost) {
    throw apiError(403, 'origin_mismatch', '请求来源不匹配')
  }
}

async function readJsonBody(request, { maxBytes = MAX_JSON_BYTES, optional = false } = {}) {
  const mediaType = String(request.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
  if (!mediaType) {
    if (optional) return {}
    throw apiError(415, 'unsupported_media_type', '请求体必须是 JSON')
  }
  if (mediaType !== 'application/json') {
    throw apiError(415, 'unsupported_media_type', '请求体必须是 JSON')
  }

  const contentLength = Number.parseInt(request.headers.get('content-length') ?? '', 10)
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw apiError(413, 'payload_too_large', '请求体过大')
  }

  let bytes
  if (request.body && typeof request.body.getReader === 'function') {
    const reader = request.body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        total += value.byteLength
        if (total > maxBytes) {
          try { await reader.cancel() } catch { /* ignore */ }
          throw apiError(413, 'payload_too_large', '请求体过大')
        }
        chunks.push(value)
      }
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
  } else {
    bytes = new Uint8Array(await request.arrayBuffer())
    if (bytes.byteLength > maxBytes) throw apiError(413, 'payload_too_large', '请求体过大')
  }

  if (bytes.byteLength === 0) return {}

  let parsed
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: false }).decode(bytes))
  } catch {
    throw apiError(400, 'invalid_json', '请求体不是有效的 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw apiError(400, 'invalid_json', '请求体必须是 JSON 对象')
  }
  return parsed
}

function applyHeaders(headers, extraHeaders) {
  if (!extraHeaders) return headers
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item)
    } else if (value !== undefined && value !== null) {
      headers.set(key, value)
    }
  }
  return headers
}

function jsonResponse(status, body, { headOnly = false, headers: extraHeaders = null } = {}) {
  const headers = applyHeaders(new Headers({
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  }), extraHeaders)
  return new Response(headOnly ? null : JSON.stringify(body), { status, headers })
}

function textResponse(status, text, { headOnly = false, headers: extraHeaders = null } = {}) {
  const headers = applyHeaders(new Headers({
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
  }), extraHeaders)
  return new Response(headOnly ? null : text, { status, headers })
}

function redirectResponse(location, extraHeaders = null) {
  const headers = applyHeaders(new Headers({
    ...SECURITY_HEADERS,
    Location: location,
    'Cache-Control': 'no-store',
  }), extraHeaders)
  return new Response(null, { status: 302, headers })
}

function sanitizeRedirectUrl(candidate, fallbackItem) {
  try {
    const parsed = new URL(String(candidate ?? ''))
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return parsed.href
  } catch {
    // Fall through to city-center fallback.
  }
  try {
    return new URL(buildMapLink({ ...fallbackItem, address: '' })).href
  } catch {
    return 'https://map.baidu.com/'
  }
}

/**
 * Create the Web Standard Fetch handler for `/api/*` and `/go/map/:id`.
 */
export function createFetchHandler({
  repository,
  community,
  mapResolver,
  wechatClient = null,
  heyboxClient = null,
  publicOrigin: configuredPublicOrigin = '',
  r2 = null,
  backupAdapter = null,
  backupKeepDays = 30,
  syncAdapter = null,
  syncConfig = null,
  guestSecret = '',
  rateLimiter = createRateLimiter(),
  guestRateLimits = null,
  trustCfHeaders = false,
  trustForwardedFor = false,
  resolveClientIp = null,
  turnstileSecretKey = '',
  turnstileFetchImpl = globalThis.fetch,
  edgeCache = null,
  edgeCacheKeys = null,
  publicCacheControl = DEFAULT_NODE_PUBLIC_CACHE_CONTROL,
  onCatalogMutated = null,
}) {
  const configuredGuestSecret = typeof guestSecret === 'string' ? guestSecret.trim() : ''
  let ephemeralGuestSecret = null
  let warnedMissingGuestSecret = false
  const trackedEdgeKeys = edgeCacheKeys ?? new Set()
  const MAX_TRACKED_EDGE_KEYS = 512
  const CANONICAL_PURGE_PATHS = [
    '/api/bootstrap', '/api/meta', '/api/stats', '/api/tips',
    '/api/warnings', '/api/items', '/api/shop-options',
  ]

  function trackEdgeKey(urlString) {
    if (!urlString || trackedEdgeKeys.has(urlString)) return
    if (trackedEdgeKeys.size >= MAX_TRACKED_EDGE_KEYS) {
      trackedEdgeKeys.delete(trackedEdgeKeys.values().next().value)
    }
    trackedEdgeKeys.add(urlString)
  }

  function runBackground(ctx, promise) {
    if (typeof ctx?.waitUntil === 'function') {
      ctx.waitUntil(promise)
      return true
    }
    return false
  }

  async function notifyCatalogMutated(origin, ctx, extraPaths = []) {
    repository.invalidate?.()
    try { onCatalogMutated?.({ origin, extraPaths }) } catch { /* ignore observer errors */ }
    if (!edgeCache || typeof edgeCache.delete !== 'function') return
    const urls = new Set(trackedEdgeKeys)
    trackedEdgeKeys.clear()
    if (origin) {
      for (const path of CANONICAL_PURGE_PATHS) urls.add(`${origin}${path}`)
      for (const path of extraPaths) {
        if (path) urls.add(`${origin}${path}`)
      }
    }
    const deletes = []
    for (const targetUrl of urls) {
      try {
        deletes.push(Promise.resolve(edgeCache.delete(new Request(targetUrl, { method: 'GET' }))).catch(() => false))
      } catch { /* ignore */ }
    }
    if (deletes.length === 0) return
    const all = Promise.allSettled(deletes)
    if (!runBackground(ctx, all)) await all
  }

  async function servePublicCatalog(request, url, ctx, headOnly, kind, param = null) {
    const hasViewerAuth = hasViewerAuthHeaders(request.headers)
    const ifNoneMatch = request.headers.get('if-none-match')

    if (!hasViewerAuth) {
      const edgeHit = await matchEdgeCacheResponse(edgeCache, url.href, ifNoneMatch, headOnly)
      if (edgeHit) return edgeHit
    }

    const encoded = typeof repository.getEncodedPublic === 'function'
      ? await repository.getEncodedPublic(kind, param)
      : null
    if (!encoded) {
      return jsonResponse(404, { error: { code: 'not_found', message: '找不到这条记录' } }, { headOnly })
    }

    const headers = new Headers({
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': hasViewerAuth ? 'private, no-store' : publicCacheControl,
      ETag: encoded.etag,
      Vary: 'Accept-Encoding, Cookie, Authorization, X-SZMS-Guest',
    })

    if (!hasViewerAuth && edgeCache && typeof edgeCache.put === 'function') {
      const cacheReq = new Request(url.href, { method: 'GET' })
      const cacheRes = new Response(encoded.bytes, { status: 200, headers: new Headers(headers) })
      trackEdgeKey(url.href)
      const putPromise = Promise.resolve(edgeCache.put(cacheReq, cacheRes)).catch(() => {})
      if (!runBackground(ctx, putPromise)) await putPromise
    }

    if (matchesIfNoneMatch(ifNoneMatch, encoded.etag)) {
      return new Response(null, { status: 304, headers })
    }
    return new Response(headOnly ? null : encoded.bytes, { status: 200, headers })
  }

  function resolveGuestSecret() {
    if (configuredGuestSecret) return configuredGuestSecret
    if (!ephemeralGuestSecret) {
      ephemeralGuestSecret = randomBase64Url(32)
      if (!warnedMissingGuestSecret) {
        warnedMissingGuestSecret = true
        console.warn('[szms] WARNING: SZMS_GUEST_SECRET is not set; using an ephemeral per-process random secret. Set SZMS_GUEST_SECRET in production.')
      }
    }
    return ephemeralGuestSecret
  }

  function getClientIp(request) {
    const resolved = typeof resolveClientIp === 'function' ? resolveClientIp(request) : ''
    return resolved || extractClientIp(request, { trustCfHeaders, trustForwardedFor })
  }

  const mintLimit = guestRateLimits?.mintLimit ?? DEFAULT_GUEST_MINT_LIMIT
  const mintWindowMs = guestRateLimits?.mintWindowMs ?? DEFAULT_GUEST_MINT_WINDOW_MS
  const writeLimit = guestRateLimits?.writeLimit ?? DEFAULT_GUEST_WRITE_LIMIT
  const writeWindowMs = guestRateLimits?.writeWindowMs ?? DEFAULT_GUEST_WRITE_WINDOW_MS
  const wechat = wechatClient ?? {
    channels: () => ({ service_account: false, website_app: false }),
    authorizationUrl: () => { throw new Error('微信登录通道尚未配置') },
    exchangeCode: async () => { throw new Error('微信登录通道尚未配置') },
  }
  const heybox = heyboxClient ?? {
    isEnabled: () => false,
    appId: () => '',
    exchangeCode: async () => { throw apiError(503, 'heybox_not_configured', '小黑盒登录尚未配置') },
  }

  const isHeyboxMiniappClient = (request) => String(request.headers.get('x-szms-client') ?? '').trim().toLowerCase() === 'heybox-miniapp'

  function extractSessionToken(request) {
    const bearer = extractBearerToken(request.headers.get('authorization'))
    if (bearer) return bearer
    return parseCookies(request)[SESSION_COOKIE] || ''
  }

  function resolvePublicOrigin(request, url) {
    if (configuredPublicOrigin) return String(configuredPublicOrigin).replace(/\/+$/, '')
    const proto = requestIsSecure(request, url) ? 'https' : 'http'
    const host = normalizeHost(request.headers.get('x-forwarded-host') || request.headers.get('host') || url.host, `${proto}:`) || url.host
    return `${proto}://${host}`
  }

  async function resolveRequestViewer(request) {
    const cookies = parseCookies(request)
    const bearerToken = extractBearerToken(request.headers.get('authorization'))
    const sessionToken = bearerToken || cookies[SESSION_COOKIE] || ''
    const user = sessionToken ? await community.getSessionUser(sessionToken) : null
    if (user) return { user, sessionToken, guestCookieValue: null, viewer: { userId: user.id, guestHash: null } }

    const headerGuest = String(request.headers.get('x-szms-guest') ?? '').trim()
    const rawGuest = headerGuest || cookies[GUEST_COOKIE] || ''
    if (rawGuest) {
      const verified = await verifySignedGuestToken(rawGuest, resolveGuestSecret())
      if (verified.valid) {
        return { user: null, sessionToken, guestCookieValue: rawGuest, viewer: { userId: null, guestHash: verified.guestHash } }
      }
    }
    return { user: null, sessionToken, guestCookieValue: null, viewer: { userId: null, guestHash: null } }
  }

  async function requireUser(request, roles = []) {
    const { user } = await resolveRequestViewer(request)
    if (!user) throw apiError(401, 'unauthenticated', '请先登录')
    if (roles.length > 0 && !roles.includes(user.role)) throw apiError(403, 'forbidden', '没有权限执行这个操作')
    return user
  }

  async function resolveFeedbackActor(request, body = null) {
    const context = await resolveRequestViewer(request)
    if (context.user) return { userId: context.user.id, guestHash: null, issuedGuestCookie: null, activeGuestToken: null }

    const clientIp = getClientIp(request)
    const writeCheck = rateLimiter.consume(`guest_write:${clientIp}`, { limit: writeLimit, windowMs: writeWindowMs })
    if (!writeCheck.allowed) {
      throw apiError(429, 'rate_limited', '操作太频繁，请稍后再试', {
        headers: { 'Retry-After': String(writeCheck.retryAfterSeconds) },
      })
    }

    if (context.guestCookieValue && context.viewer.guestHash) {
      return {
        userId: null,
        guestHash: context.viewer.guestHash,
        issuedGuestCookie: null,
        activeGuestToken: context.guestCookieValue,
      }
    }

    if (turnstileSecretKey) {
      const token = (typeof body?.turnstileToken === 'string' && body.turnstileToken)
        || request.headers.get('x-turnstile-token') || ''
      const check = await verifyTurnstileToken({ secretKey: turnstileSecretKey, token, remoteIp: clientIp, fetchImpl: turnstileFetchImpl })
      if (!check.ok) throw apiError(403, check.code || 'turnstile_failed', check.message || '人机验证未通过')
    }

    const mintCheck = rateLimiter.consume(`guest_mint:${clientIp}`, { limit: mintLimit, windowMs: mintWindowMs })
    if (!mintCheck.allowed) {
      throw apiError(429, 'rate_limited', '操作太频繁，请稍后再试', {
        headers: { 'Retry-After': String(mintCheck.retryAfterSeconds) },
      })
    }

    const minted = await mintSignedGuestToken(resolveGuestSecret())
    return {
      userId: null,
      guestHash: minted.guestHash,
      issuedGuestCookie: minted.cookieValue,
      activeGuestToken: minted.cookieValue,
    }
  }

  const guestCookieHeaders = (actor, secure) => (actor.issuedGuestCookie
    ? { 'Set-Cookie': buildCookieHeader(GUEST_COOKIE, actor.issuedGuestCookie, GUEST_MAX_AGE_SECONDS, secure) }
    : null)

  async function handleWechatCallback(request, url) {
    const secure = requestIsSecure(request, url)
    const clearState = buildCookieHeader(OAUTH_STATE_COOKIE, '', 0, secure, '/api/auth/wechat')
    const redirectError = (code) => redirectResponse(
      `/workspace?wechat_error=${encodeURIComponent(code || 'wechat_failed')}`,
      { 'Set-Cookie': clearState },
    )

    try {
      const state = url.searchParams.get('state') || ''
      const stateCookie = parseCookies(request)[OAUTH_STATE_COOKIE] || ''
      if (!state || !stateCookie || state !== stateCookie) return redirectError('state_invalid')
      const oauth = await community.consumeOAuthState(state)
      if (!oauth) return redirectError('state_invalid')
      if (!wechat.channels()[oauth.channel]) return redirectError('wechat_not_configured')
      if (oauth.mode === 'bind') {
        const { user: viewer } = await resolveRequestViewer(request)
        if (!viewer || viewer.id !== oauth.userId) return redirectError('bind_session_mismatch')
      }
      const code = url.searchParams.get('code') || ''
      if (!code) return redirectError('access_denied')
      const identity = await wechat.exchangeCode({ channel: oauth.channel, code })
      const identityPayload = {
        channel: oauth.channel,
        appId: identity.appId,
        openid: identity.openid,
        unionid: identity.unionid,
        nickname: identity.nickname,
        avatarUrl: identity.avatarUrl,
      }
      if (oauth.mode === 'bind') {
        const { user: viewer } = await resolveRequestViewer(request)
        if (!viewer || viewer.id !== oauth.userId) return redirectError('bind_session_mismatch')
        await community.bindWechatIdentity({ userId: viewer.id, ...identityPayload })
        return redirectResponse('/workspace', { 'Set-Cookie': clearState })
      }
      const session = await community.loginWithWechat({ ...identityPayload, inviteId: oauth.inviteId })
      const sessionCookie = buildCookieHeader(SESSION_COOKIE, session.token, SESSION_MAX_AGE_SECONDS, secure)
      return redirectResponse('/workspace', { 'Set-Cookie': [clearState, sessionCookie] })
    } catch (error) {
      return redirectError(error?.code || 'wechat_failed')
    }
  }

  async function handleApiGetOrHead(request, url, pathname, headOnly, ctx) {
    const query = Object.fromEntries(url.searchParams)

    if (pathname === '/api/health') {
      const ok = await repository.ping()
      return ok
        ? jsonResponse(200, { ok: true, service: 'szms', time: new Date().toISOString() }, { headOnly })
        : jsonResponse(503, { ok: false, service: 'szms', error: { code: 'db_unavailable', message: '数据库不可用' } }, { headOnly })
    }

    if (pathname === '/api/auth/providers') {
      return jsonResponse(200, {
        wechat: wechat.channels(),
        heybox: { enabled: heybox.isEnabled() },
        turnstileEnabled: Boolean(turnstileSecretKey),
      }, { headOnly })
    }

    if (pathname === '/api/auth/wechat/callback') {
      if (headOnly) {
        return jsonResponse(405, { error: { code: 'method_not_allowed', message: '微信回调只支持 GET' } }, { headOnly: true, headers: { Allow: 'GET' } })
      }
      return handleWechatCallback(request, url)
    }

    if (pathname === '/api/auth/me') {
      const { user } = await resolveRequestViewer(request)
      return jsonResponse(200, { user }, { headOnly, headers: PRIVATE_NO_STORE_HEADERS })
    }

    if (pathname === '/api/admin/users') {
      await requireUser(request, ['admin'])
      return jsonResponse(200, { users: await community.listUsers() }, { headOnly })
    }

    if (pathname === '/api/admin/reviews') {
      await requireUser(request, ['admin'])
      return jsonResponse(200, { reviews: await community.listAdminReviews() }, { headOnly })
    }

    if (pathname === '/api/admin/sync') {
      await requireUser(request, ['admin'])
      const targetAdapter = syncAdapter ?? backupAdapter
      if (!targetAdapter) throw apiError(503, 'sync_not_configured', '当前环境未配置自动同步适配器')
      return jsonResponse(200, await getSyncStatus(targetAdapter, {
        r2,
        docId: syncConfig?.docId,
        autoSyncEnabled: Boolean(syncConfig?.autoSyncEnabled),
        intervalHours: syncConfig?.intervalHours ?? null,
        cookieConfigured: Boolean(syncConfig?.cookie),
        lockKey: syncConfig?.lockKey ?? 'default',
      }), { headOnly })
    }

    if (pathname === '/api/admin/backups') {
      await requireUser(request, ['admin'])
      return r2
        ? jsonResponse(200, { configured: true, backups: await listR2Backups(r2, { limit: query.limit }) }, { headOnly })
        : jsonResponse(200, { configured: false, backups: [] }, { headOnly })
    }

    const backupMatch = pathname.match(/^\/api\/admin\/backups\/([^/]+)$/)
    if (backupMatch) {
      await requireUser(request, ['admin'])
      const name = requireDecodedParam(backupMatch, '无效的备份文件名')
      if (!r2) return jsonResponse(503, { error: { code: 'r2_not_configured', message: '当前环境未配置 R2 备份存储' } }, { headOnly })
      const { invalid, backup } = await getR2Backup(r2, name)
      if (invalid) return jsonResponse(400, { error: { code: 'bad_request', message: '无效的备份文件名' } }, { headOnly })
      if (!backup) return jsonResponse(404, { error: { code: 'not_found', message: '找不到这个备份文件' } }, { headOnly })
      return new Response(headOnly ? null : backup.body, {
        status: 200,
        headers: new Headers({
          ...SECURITY_HEADERS,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="${backup.name}"`,
          'Cache-Control': 'no-store',
        }),
      })
    }

    if (pathname === '/api/submissions') {
      const user = await requireUser(request)
      const submissions = await community.listSubmissions({ viewerId: user.id, status: query.status ?? '' })
      return jsonResponse(200, { submissions, total: submissions.length }, { headOnly })
    }

    if (pathname === '/api/random') {
      return jsonResponse(200, await repository.randomItem({
        category: query.category ?? '',
        district: query.district ?? '',
        exclude: query.exclude ?? '',
      }), { headOnly })
    }

    const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/)
    if (itemMatch) {
      const id = requireDecodedParam(itemMatch, '无效的记录编号')
      if (!hasViewerAuthHeaders(request.headers)) {
        return servePublicCatalog(request, url, ctx, headOnly, 'item', id)
      }
      const { viewer } = await resolveRequestViewer(request)
      const found = await repository.getItem(id, viewer)
      if (!found) return jsonResponse(404, { error: { code: 'not_found', message: '找不到这条记录' } }, { headOnly })
      return jsonResponse(200, found, { headOnly, headers: PRIVATE_NO_STORE_HEADERS })
    }

    if (pathname === '/api/items' && hasViewerAuthHeaders(request.headers)) {
      const { viewer } = await resolveRequestViewer(request)
      return jsonResponse(200, await repository.listItems(query, viewer), { headOnly, headers: PRIVATE_NO_STORE_HEADERS })
    }

    const publicCatalog = matchPublicCatalogRoute(url)
    if (publicCatalog) {
      return servePublicCatalog(request, url, ctx, headOnly, publicCatalog.kind, publicCatalog.param)
    }

    return jsonResponse(404, { error: { code: 'not_found', message: '接口不存在' } }, { headOnly })
  }

  async function handleApiPost(request, url, pathname, ctx) {
    requireCsrf(request, url)
    const secure = requestIsSecure(request, url)

    if (pathname === '/api/auth/logout') {
      const token = extractSessionToken(request)
      if (token) await community.revokeSession(token)
      return jsonResponse(200, { ok: true }, { headers: { 'Set-Cookie': buildCookieHeader(SESSION_COOKIE, '', 0, secure) } })
    }

    const checkinMatch = pathname.match(/^\/api\/shops\/([^/]+)\/checkin$/)
    if (checkinMatch) {
      const id = requireDecodedParam(checkinMatch, '无效的店铺编号')
      const body = await readJsonBody(request, { optional: true })
      const actor = await resolveFeedbackActor(request, body)
      const result = await community.toggleShopCheckin({ userId: actor.userId, guestHash: actor.guestHash, shopId: id })
      await notifyCatalogMutated(url.origin, ctx, [`/api/items/${encodeURIComponent(result.shopId || id)}`])
      const payload = !actor.userId && actor.activeGuestToken && isHeyboxMiniappClient(request)
        ? { ...result, guestToken: actor.activeGuestToken }
        : result
      return jsonResponse(200, payload, { headers: guestCookieHeaders(actor, secure) })
    }

    const recVoteMatch = pathname.match(/^\/api\/recommendations\/([^/]+)\/vote$/)
    if (recVoteMatch) {
      const id = requireDecodedParam(recVoteMatch, '无效的推荐编号')
      const body = await readJsonBody(request)
      const actor = await resolveFeedbackActor(request, body)
      const result = await community.toggleRecommendationVote({
        userId: actor.userId, guestHash: actor.guestHash, recommendationId: id, value: body.value,
      })
      await notifyCatalogMutated(url.origin, ctx, [
        result.shopId ? `/api/items/${encodeURIComponent(result.shopId)}` : null,
        `/api/items/${encodeURIComponent(id)}`,
      ])
      const payload = !actor.userId && actor.activeGuestToken && isHeyboxMiniappClient(request)
        ? { ...result, guestToken: actor.activeGuestToken }
        : result
      return jsonResponse(200, payload, { headers: guestCookieHeaders(actor, secure) })
    }

    const reviewWithdrawMatch = pathname.match(/^\/api\/shops\/([^/]+)\/review\/withdraw$/)
    if (reviewWithdrawMatch) {
      const user = await requireUser(request)
      const id = requireDecodedParam(reviewWithdrawMatch, '无效的店铺编号')
      const result = await community.withdrawShopReview({ userId: user.id, shopId: id })
      await notifyCatalogMutated(url.origin, ctx, [`/api/items/${encodeURIComponent(id)}`])
      return jsonResponse(200, result)
    }

    const shopReviewMatch = pathname.match(/^\/api\/shops\/([^/]+)\/review$/)
    if (shopReviewMatch) {
      const user = await requireUser(request)
      const id = requireDecodedParam(shopReviewMatch, '无效的店铺编号')
      const body = await readJsonBody(request)
      const review = await community.saveShopReview({ userId: user.id, shopId: id, content: body.content })
      await notifyCatalogMutated(url.origin, ctx, [`/api/items/${encodeURIComponent(id)}`])
      return jsonResponse(200, { review })
    }

    const reviewVisibilityMatch = pathname.match(/^\/api\/admin\/reviews\/([^/]+)\/visibility$/)
    if (reviewVisibilityMatch) {
      const admin = await requireUser(request, ['admin'])
      const id = requireDecodedParam(reviewVisibilityMatch, '无效的评价编号')
      const body = await readJsonBody(request)
      const review = await community.setReviewVisibility({ actorUserId: admin.id, reviewId: id, hidden: body.hidden })
      await notifyCatalogMutated(url.origin, ctx, [review?.shopId ? `/api/items/${encodeURIComponent(review.shopId)}` : null])
      return jsonResponse(200, { review })
    }

    if (pathname === '/api/auth/wechat/start') {
      const body = await readJsonBody(request)
      const channel = String(body.channel ?? '')
      const mode = body.mode === 'bind' ? 'bind' : 'login'
      if (body.mode !== undefined && mode !== body.mode) throw apiError(400, 'invalid_mode', '不支持的登录模式')
      if (!wechat.channels()[channel]) throw apiError(503, 'wechat_not_configured', '这个微信登录通道尚未配置')
      let viewer = null
      let invite = null
      if (mode === 'bind') {
        viewer = await requireUser(request)
        if (body.inviteCode) throw apiError(400, 'invalid_payload', '绑定微信时不要填写邀请码')
      } else if (body.inviteCode) {
        invite = await community.resolveInviteCode(body.inviteCode)
        if (!invite) throw apiError(400, 'invalid_invite', '邀请码无效或已失效')
      }
      const state = await community.createOAuthState({
        channel, mode, userId: viewer?.id ?? null, inviteId: invite?.inviteId ?? null, ttlSeconds: OAUTH_STATE_SECONDS,
      })
      const redirectUri = `${resolvePublicOrigin(request, url)}/api/auth/wechat/callback`
      const authUrl = wechat.authorizationUrl({ channel, state: state.state, redirectUri })
      return jsonResponse(200, { url: authUrl }, {
        headers: { 'Set-Cookie': buildCookieHeader(OAUTH_STATE_COOKIE, state.state, OAUTH_STATE_SECONDS, secure, '/api/auth/wechat') },
      })
    }

    if (pathname === '/api/auth/login-code') {
      const user = await requireUser(request)
      return jsonResponse(200, await community.rotateLoginCodeForUser({
        userId: user.id, generatedByUserId: user.id, label: '备用登录码',
      }))
    }

    const adminLoginCodeMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/login-code$/)
    if (adminLoginCodeMatch) {
      const admin = await requireUser(request, ['admin'])
      const id = requireDecodedParam(adminLoginCodeMatch, '无效的用户编号')
      return jsonResponse(200, await community.rotateLoginCodeForUser({
        userId: id, generatedByUserId: admin.id, label: '管理员重置登录码',
      }))
    }

    const userRoleMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)\/role$/)
    if (userRoleMatch) {
      const admin = await requireUser(request, ['admin'])
      const id = requireDecodedParam(userRoleMatch, '无效的用户编号')
      const body = await readJsonBody(request)
      return jsonResponse(200, { user: await community.updateUserRole({ actorUserId: admin.id, userId: id, role: body.role }) })
    }

    if (pathname === '/api/admin/backups') {
      await requireUser(request, ['admin'])
      if (!r2 || !backupAdapter) throw apiError(503, 'r2_not_configured', '当前环境未配置 R2 备份存储')
      return jsonResponse(201, { backup: await createR2Backup(backupAdapter, r2, { keepDays: backupKeepDays }) })
    }

    if (pathname === '/api/admin/sync') {
      await requireUser(request, ['admin'])
      if (!syncAdapter) throw apiError(503, 'sync_not_configured', '当前环境未配置可写同步数据库')
      const body = await readJsonBody(request, { maxBytes: MAX_ADMIN_SYNC_JSON_BYTES, optional: true })
      const snapshot = body.snapshot && typeof body.snapshot === 'object' && !Array.isArray(body.snapshot) ? body.snapshot : null
      if (body.snapshot !== undefined && body.snapshot !== null && !snapshot) {
        throw apiError(400, 'invalid_payload', 'snapshot 必须是 JSON 对象')
      }
      const result = await syncSheetToDatabase(syncAdapter, {
        docId: typeof body.docId === 'string' && body.docId.trim() ? body.docId.trim() : syncConfig?.docId,
        cookie: syncConfig?.cookie ?? '',
        snapshot,
        force: Boolean(body.force),
        fetchImpl: syncConfig?.fetchImpl ?? globalThis.fetch,
        r2,
        lockKey: syncConfig?.lockKey ?? 'default',
        ...(syncConfig?.maxStatements !== undefined ? { maxStatements: syncConfig.maxStatements } : {}),
        beforeWrite: syncConfig?.beforeWrite ?? null,
      })
      if (result?.changed) await notifyCatalogMutated(url.origin, ctx)
      return jsonResponse(200, result)
    }

    if (pathname === '/api/auth/heybox/login') {
      if (!heybox.isEnabled()) throw apiError(503, 'heybox_not_configured', '小黑盒登录尚未配置')
      const body = await readJsonBody(request)
      const code = typeof body.code === 'string' ? body.code.trim() : ''
      if (!code || code.length > 512) throw apiError(400, 'invalid_code', '缺少有效的小黑盒授权码')
      let inviteCode = null
      if (body.inviteCode !== undefined && body.inviteCode !== null && body.inviteCode !== '') {
        if (typeof body.inviteCode !== 'string' || !body.inviteCode.trim()) {
          throw apiError(400, 'invalid_invite', '邀请码格式无效')
        }
        inviteCode = body.inviteCode.trim()
      }
      const identity = await heybox.exchangeCode(code)
      const session = await community.loginWithHeybox({
        appId: heybox.appId(),
        appUserId: identity.appUserId,
        nickname: identity.nickname,
        avatarUrl: identity.avatar,
        inviteCode,
      })
      return jsonResponse(200, {
        ok: true,
        token: session.token,
        user: session.user,
        boundAccount: session.boundAccount,
        autoCreated: session.autoCreated,
      })
    }

    if (pathname === '/api/auth/heybox/bind') {
      const user = await requireUser(request)
      if (!heybox.isEnabled()) throw apiError(503, 'heybox_not_configured', '小黑盒登录尚未配置')
      const body = await readJsonBody(request)
      const code = typeof body.code === 'string' ? body.code.trim() : ''
      if (!code || code.length > 512) throw apiError(400, 'invalid_code', '缺少有效的小黑盒授权码')
      const identity = await heybox.exchangeCode(code)
      const updatedUser = await community.bindHeyboxIdentity({
        userId: user.id,
        appId: heybox.appId(),
        appUserId: identity.appUserId,
        nickname: identity.nickname,
        avatarUrl: identity.avatar,
      })
      return jsonResponse(200, { ok: true, user: updatedUser })
    }

    if (pathname === '/api/auth/login') {
      const body = await readJsonBody(request)
      const session = await community.loginWithCode(body.code)
      if (!session) throw apiError(401, 'invalid_invite', '邀请码无效或已失效')
      const payload = isHeyboxMiniappClient(request)
        ? { ok: true, user: session.user, token: session.token }
        : { user: session.user }
      return jsonResponse(200, payload, {
        headers: { 'Set-Cookie': buildCookieHeader(SESSION_COOKIE, session.token, SESSION_MAX_AGE_SECONDS, secure) },
      })
    }

    if (pathname === '/api/admin/users') {
      const admin = await requireUser(request, ['admin'])
      const body = await readJsonBody(request)
      return jsonResponse(201, await community.createUserWithCode({
        displayName: body.displayName,
        role: body.role || 'member',
        label: body.label ?? '',
        expiresAt: body.expiresAt || null,
        createdByUserId: admin.id,
      }))
    }

    if (pathname === '/api/submissions') {
      const user = await requireUser(request)
      const body = await readJsonBody(request)
      return jsonResponse(201, {
        submission: await community.createSubmission({ submitterUserId: user.id, kind: body.kind, payload: body.payload }),
      })
    }

    const reviewMatch = pathname.match(/^\/api\/submissions\/([^/]+)\/review$/)
    if (reviewMatch) {
      const reviewer = await requireUser(request, ['reviewer', 'admin'])
      const id = requireDecodedParam(reviewMatch, '无效的投稿编号')
      const body = await readJsonBody(request)
      const result = await community.reviewSubmission({
        submissionId: id, reviewerUserId: reviewer.id, decision: body.decision, note: body.note ?? '',
      })
      if (body.decision === 'approve') {
        const extra = []
        if (result?.result?.shopId) extra.push(`/api/items/${encodeURIComponent(result.result.shopId)}`)
        if (result?.submission?.targetShopId) extra.push(`/api/items/${encodeURIComponent(result.submission.targetShopId)}`)
        await notifyCatalogMutated(url.origin, ctx, extra)
      }
      return jsonResponse(200, result)
    }

    throw apiError(404, 'not_found', '接口不存在')
  }

  async function handleMapRedirect(url, pathname, headOnly, ctx) {
    const mapMatch = pathname.match(/^\/go\/map\/([^/]+)$/)
    if (!mapMatch) return null
    const id = decodePath(mapMatch[1])
    if (id === null) return textResponse(400, 'Bad request', { headOnly })

    const found = await repository.getItem(id)
    if (!found) return textResponse(404, 'Not found', { headOnly })

    let target = buildMapLink(found.item)
    if (!hasExplicitMapLink(found.item) && !headOnly) {
      try {
        const waitUntil = typeof ctx?.waitUntil === 'function' ? ctx.waitUntil.bind(ctx) : undefined
        const place = await mapResolver(found.item, { waitUntil })
        if (place) target = buildCenteredMapLink(found.item, place)
      } catch (error) {
        console.error('[szms] map resolve failed:', error?.message ?? error)
      }
    }
    return redirectResponse(sanitizeRedirectUrl(target, found.item))
  }

  async function handleRequest(request, ctx = null) {
    let url
    try {
      url = new URL(request.url)
    } catch {
      return textResponse(400, 'Bad request', { headOnly: request.method === 'HEAD' })
    }

    const pathname = url.pathname
    const isApi = pathname === '/api' || pathname.startsWith('/api/')
    const isMap = /^\/go\/map\/[^/]+$/.test(pathname)
    const method = (request.method ?? 'GET').toUpperCase()
    const headOnly = method === 'HEAD'

    if (!isApi && !isMap) {
      if (method !== 'GET' && method !== 'HEAD') {
        return jsonResponse(405, { error: { code: 'method_not_allowed', message: '只支持 GET / HEAD' } }, { headers: { Allow: 'GET, HEAD' } })
      }
      return null
    }

    if (!(method === 'GET' || method === 'HEAD' || (isApi && method === 'POST'))) {
      const allow = isApi ? 'GET, HEAD, POST' : 'GET, HEAD'
      return jsonResponse(405, {
        error: { code: 'method_not_allowed', message: isApi ? '只支持 GET / HEAD / POST' : '只支持 GET / HEAD' },
      }, { headers: { Allow: allow } })
    }

    try {
      if (isApi) {
        return method === 'POST'
          ? await handleApiPost(request, url, pathname, ctx)
          : await handleApiGetOrHead(request, url, pathname, headOnly, ctx)
      }
      return await handleMapRedirect(url, pathname, headOnly, ctx)
    } catch (error) {
      const known = Number.isInteger(error?.status)
        && ((error.status >= 400 && error.status < 500) || (error.expose === true && error.status >= 500 && error.status < 600))
      if (known) {
        const errorBody = { code: error.code || 'request_error', message: error.message || '请求失败' }
        if (error.details) errorBody.details = error.details
        return jsonResponse(error.status, { error: errorBody }, { headOnly, headers: error.headers ?? null })
      }
      console.error('[szms] request failed:', error)
      return isApi
        ? jsonResponse(500, { error: { code: 'internal_error', message: '服务器内部错误' } }, { headOnly })
        : textResponse(500, 'Internal server error', { headOnly })
    }
  }

  return { fetch: handleRequest }
}
