/**
 * Node-only HTTP server: JSON API plus the built frontend files.
 * No framework or build step is required.
 */
import { createServer as createHttpServer } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { dirname, extname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createRepository } from './repository.mjs'
import { createCommunityStore } from './community.mjs'
import { createBaiduMapResolver } from './baidu-map.mjs'
import { buildCenteredMapLink, buildMapLink, hasExplicitMapLink } from '../../frontend/src/lib/map.js'
import { backupDatabase } from '../../database/scripts/backup-db.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(HERE, '../..')
const DEFAULT_DB_PATH = resolve(PROJECT_ROOT, 'database/data/szms.sqlite')
const DEFAULT_FRONTEND_DIR = resolve(PROJECT_ROOT, 'frontend')
const SESSION_COOKIE = 'szms_session'
const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60
const MAX_JSON_BYTES = 64 * 1024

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

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}

const CSP = [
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

function isInside(root, target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !rel.startsWith(sep))
}

function decodePath(pathname) {
  try {
    return decodeURIComponent(pathname)
  } catch {
    return null
  }
}

/**
 * @param {{dbPath?: string, frontendDir?: string, backupDir?: string, backupIntervalMs?: number, backupKeepDays?: number}} options
 * @returns {import('node:http').Server}
 */
export function createServer(options = {}) {
  const dbPath = options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB_PATH
  const frontendDir = resolve(options.frontendDir ?? process.env.SZMS_FRONTEND_DIR ?? DEFAULT_FRONTEND_DIR)
  const backupDir = options.backupDir ?? process.env.SZMS_BACKUP_DIR
  const backupKeepDays = options.backupKeepDays ?? (Number.parseInt(process.env.SZMS_BACKUP_KEEP_DAYS ?? '30', 10) || 30)
  const backupIntervalHours = options.backupIntervalMs !== undefined
    ? null
    : Number.parseFloat(process.env.SZMS_BACKUP_INTERVAL_HOURS ?? '24')
  const backupIntervalMs = options.backupIntervalMs !== undefined
    ? options.backupIntervalMs
    : (Number.isFinite(backupIntervalHours) && backupIntervalHours > 0 ? backupIntervalHours * 60 * 60 * 1000 : 0)
  if (!existsSync(dbPath)) {
    throw new Error(`数据库不存在：${dbPath}。请先在项目根目录运行 pnpm build:db。`)
  }
  const community = createCommunityStore(dbPath)
  const repository = createRepository(dbPath)
  const mapResolver = options.mapResolver ?? createBaiduMapResolver()

  async function sendJson(res, status, body, headOnly = false) {
    const payload = Buffer.from(JSON.stringify(body))
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': payload.length,
      'Cache-Control': 'no-store',
    })
    if (headOnly) res.end()
    else res.end(payload)
  }

  function sendText(res, status, text) {
    const payload = Buffer.from(text)
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': payload.length,
    })
    res.end(payload)
  }

  function sendRedirect(res, location) {
    res.writeHead(302, {
      ...SECURITY_HEADERS,
      Location: location,
      'Cache-Control': 'no-store',
    })
    res.end()
  }

  async function sendFile(res, filePath, headOnly = false) {
    const info = await stat(filePath)
    if (!info.isFile()) return false
    const payload = await readFile(filePath)
    const type = MIME_TYPES[extname(filePath).toLowerCase()] ?? 'application/octet-stream'
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': type,
      'Content-Length': payload.length,
      'Cache-Control': 'no-cache',
    }
    if (type.startsWith('text/html')) headers['Content-Security-Policy'] = CSP
    res.writeHead(200, headers)
    if (headOnly) res.end()
    else res.end(payload)
    return true
  }


  function apiError(status, code, message) {
    const error = new Error(message)
    error.status = status
    error.code = code
    return error
  }

  function parseCookies(req) {
    const header = req.headers.cookie ?? ''
    const cookies = {}
    for (const part of header.split(';')) {
      const index = part.indexOf('=')
      if (index < 0) continue
      const key = part.slice(0, index).trim()
      const value = part.slice(index + 1).trim()
      if (key) cookies[key] = value
    }
    return cookies
  }

  function sessionToken(req) {
    return parseCookies(req)[SESSION_COOKIE] || ''
  }

  function requestIsSecure(req) {
    const proto = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
    return proto === 'https' || Boolean(req.socket?.encrypted)
  }

  function sessionCookie(req, value, maxAgeSeconds) {
    const parts = [
      `${SESSION_COOKIE}=${value}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${maxAgeSeconds}`,
    ]
    if (maxAgeSeconds === 0) parts.push('Expires=Thu, 01 Jan 1970 00:00:00 GMT')
    if (requestIsSecure(req)) parts.push('Secure')
    return parts.join('; ')
  }

  function currentUser(req) {
    const token = sessionToken(req)
    return token ? community.getSessionUser(token) : null
  }

  function requireUser(req, roles = []) {
    const user = currentUser(req)
    if (!user) throw apiError(401, 'unauthenticated', '请先登录')
    if (roles.length > 0 && !roles.includes(user.role)) {
      throw apiError(403, 'forbidden', '没有权限执行这个操作')
    }
    return user
  }

  function requireCsrf(req) {
    if (req.headers['x-szms-csrf'] !== '1') {
      throw apiError(403, 'csrf_failed', '请求缺少同源校验标记')
    }
    const origin = req.headers.origin
    if (origin) {
      let originHost = ''
      try { originHost = new URL(origin).host } catch { /* invalid origin */ }
      if (!originHost || originHost !== req.headers.host) {
        throw apiError(403, 'origin_mismatch', '请求来源不匹配')
      }
    }
  }

  async function readJsonBody(req) {
    const type = String(req.headers['content-type'] ?? '').toLowerCase()
    if (!type.startsWith('application/json')) {
      throw apiError(415, 'unsupported_media_type', '请求体必须是 JSON')
    }
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_JSON_BYTES) throw apiError(413, 'payload_too_large', '请求体过大')
      chunks.push(chunk)
    }
    if (chunks.length === 0) return {}
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw apiError(400, 'invalid_json', '请求体不是有效的 JSON')
    }
  }

  async function handleApi(req, res, url, pathname) {
    const headOnly = req.method === 'HEAD'
    const query = Object.fromEntries(url.searchParams)

    if (req.method === 'POST') {
      await handleApiPost(req, res, url, pathname)
      return true
    }

    if (pathname === '/api/auth/me') {
      await sendJson(res, 200, { user: currentUser(req) }, headOnly)
      return true
    }
    if (pathname === '/api/admin/users') {
      requireUser(req, ['admin'])
      await sendJson(res, 200, { users: community.listUsers() }, headOnly)
      return true
    }
    if (pathname === '/api/shop-options') {
      await sendJson(res, 200, { shops: repository.listShopOptions() }, headOnly)
      return true
    }
    if (pathname === '/api/submissions') {
      const user = requireUser(req)
      const submissions = community.listSubmissions({
        viewerId: user.id,
        status: query.status ?? '',
      })
      await sendJson(res, 200, { submissions, total: submissions.length }, headOnly)
      return true
    }
    if (pathname === '/api/health') {
      await sendJson(res, 200, { ok: true, service: 'szms', time: new Date().toISOString() }, headOnly)
      return true
    }
    if (pathname === '/api/meta') {
      await sendJson(res, 200, repository.getMeta(), headOnly)
      return true
    }
    if (pathname === '/api/items') {
      await sendJson(res, 200, repository.listItems(query, currentUser(req)?.id ?? null), headOnly)
      return true
    }
    const itemMatch = pathname.match(/^\/api\/items\/([^/]+)$/)
    if (itemMatch) {
      const id = decodePath(itemMatch[1])
      if (id === null) {
        await sendJson(res, 400, { error: { code: 'bad_request', message: '无效的记录编号' } }, headOnly)
        return true
      }
      const found = repository.getItem(id, currentUser(req)?.id ?? null)
      if (!found) {
        await sendJson(res, 404, { error: { code: 'not_found', message: '找不到这条记录' } }, headOnly)
        return true
      }
      await sendJson(res, 200, found, headOnly)
      return true
    }
    if (pathname === '/api/suggest') {
      await sendJson(res, 200, repository.suggest(query.q ?? '', query.limit ?? 6), headOnly)
      return true
    }
    if (pathname === '/api/warnings') {
      await sendJson(res, 200, repository.listWarnings(query.q ?? ''), headOnly)
      return true
    }
    if (pathname === '/api/tips') {
      await sendJson(res, 200, repository.listTips(), headOnly)
      return true
    }
    if (pathname === '/api/stats') {
      await sendJson(res, 200, repository.getStats(), headOnly)
      return true
    }

    await sendJson(res, 404, { error: { code: 'not_found', message: '接口不存在' } }, headOnly)
    return true
  }

  async function handleApiPost(req, res, url, pathname) {
    requireCsrf(req)

    if (pathname === '/api/auth/logout') {
      const token = sessionToken(req)
      if (token) community.revokeSession(token)
      res.setHeader('Set-Cookie', sessionCookie(req, '', 0))
      await sendJson(res, 200, { ok: true })
      return
    }

    const body = await readJsonBody(req)

    const voteMatch = pathname.match(/^\/api\/shops\/([^/]+)\/vote$/)
    if (voteMatch) {
      const user = requireUser(req)
      const id = decodePath(voteMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的店铺编号')
      const result = community.toggleShopVote({ userId: user.id, shopId: id, value: body.value })
      await sendJson(res, 200, result)
      return
    }

    if (pathname === '/api/auth/login') {
      const session = community.loginWithCode(body.code)
      if (!session) throw apiError(401, 'invalid_invite', '邀请码无效或已失效')
      res.setHeader('Set-Cookie', sessionCookie(req, session.token, SESSION_MAX_AGE_SECONDS))
      await sendJson(res, 200, { user: session.user })
      return
    }

    if (pathname === '/api/admin/users') {
      const admin = requireUser(req, ['admin'])
      const created = community.createUserWithCode({
        displayName: body.displayName,
        role: body.role || 'member',
        label: body.label ?? '',
        expiresAt: body.expiresAt || null,
        createdByUserId: admin.id,
      })
      await sendJson(res, 201, created)
      return
    }

    if (pathname === '/api/submissions') {
      const user = requireUser(req)
      const submission = community.createSubmission({
        submitterUserId: user.id,
        kind: body.kind,
        payload: body.payload,
      })
      await sendJson(res, 201, { submission })
      return
    }

    const reviewMatch = pathname.match(/^\/api\/submissions\/([^/]+)\/review$/)
    if (reviewMatch) {
      const reviewer = requireUser(req, ['reviewer', 'admin'])
      const id = decodePath(reviewMatch[1])
      if (id === null) throw apiError(400, 'bad_request', '无效的投稿编号')
      const result = community.reviewSubmission({
        submissionId: id,
        reviewerUserId: reviewer.id,
        decision: body.decision,
        note: body.note ?? '',
      })
      await sendJson(res, 200, result)
      return
    }

    throw apiError(404, 'not_found', '接口不存在')
  }

  async function handleStatic(req, res, pathname, headOnly) {
    const decoded = decodePath(pathname)
    if (decoded === null || decoded.includes('\0')) {
      sendText(res, 400, 'Bad request')
      return
    }
    const relativePath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
    const candidate = resolve(frontendDir, relativePath)
    if (!isInside(frontendDir, candidate)) {
      sendText(res, 403, 'Forbidden')
      return
    }

    try {
      const served = await sendFile(res, candidate, headOnly)
      if (served) return
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    }

    // SPA routes (for example /explore or /place/<id>) fall back to the shell.
    // A missing file with an extension is an asset error, not a route.
    if (extname(decoded)) {
      sendText(res, 404, 'Not found')
      return
    }
    try {
      const served = await sendFile(res, resolve(frontendDir, 'index.html'), headOnly)
      if (!served) sendText(res, 404, 'Not found')
    } catch (error) {
      if (error?.code === 'ENOENT') {
        sendText(res, 404, 'Not found')
        return
      }
      throw error
    }
  }

  const server = createHttpServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const isApi = url.pathname === '/api' || url.pathname.startsWith('/api/')
      const method = req.method ?? 'GET'
      const allowed = method === 'GET' || method === 'HEAD' || (isApi && method === 'POST')
      if (!allowed) {
        res.writeHead(405, {
          ...SECURITY_HEADERS,
          Allow: 'GET, HEAD, POST',
          'Content-Type': 'application/json; charset=utf-8',
        })
        res.end(JSON.stringify({ error: { code: 'method_not_allowed', message: '只支持 GET / HEAD / POST' } }))
        return
      }
      if (isApi) {
        await handleApi(req, res, url, url.pathname)
        return
      }
      const mapMatch = url.pathname.match(/^\/go\/map\/([^/]+)$/)
      if (mapMatch) {
        const id = decodePath(mapMatch[1])
        if (id === null) {
          sendText(res, 400, 'Bad request')
          return
        }
        const found = repository.getItem(id)
        if (!found) {
          sendText(res, 404, 'Not found')
          return
        }
        let target = buildMapLink(found.item)
        if (!hasExplicitMapLink(found.item)) {
          try {
            const place = await mapResolver(found.item)
            if (place) target = buildCenteredMapLink(found.item, place)
          } catch (error) {
            console.error('[szms] map resolve failed:', error?.message ?? error)
          }
        }
        sendRedirect(res, target)
        return
      }
      await handleStatic(req, res, url.pathname, method === 'HEAD')
    } catch (error) {
      const known = Number.isInteger(error?.status) && error.status >= 400 && error.status < 500
      if (!res.headersSent) {
        if (known) {
          await sendJson(res, error.status, {
            error: { code: error.code || 'request_error', message: error.message || '请求失败' },
          }, req.method === 'HEAD')
        } else {
          console.error('[szms] request failed:', error)
          if (req.url?.startsWith('/api')) {
            await sendJson(res, 500, { error: { code: 'internal_error', message: '服务器内部错误' } }, false)
          } else {
            sendText(res, 500, 'Internal server error')
          }
        }
      } else {
        res.destroy()
      }
    }
  })

  let backupTimer = null
  if (Number.isFinite(backupIntervalMs) && backupIntervalMs > 0) {
    backupTimer = setInterval(() => {
      try {
        const result = backupDatabase({ dbPath, backupDir, keepDays: backupKeepDays })
        console.log(`[szms] backup: ${result.path}`)
      } catch (error) {
        console.error('[szms] automatic backup failed:', error?.message ?? error)
      }
    }, backupIntervalMs)
    backupTimer.unref?.()
  }

  server.on('close', () => {
    if (backupTimer) clearInterval(backupTimer)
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
    process.on(signal, () => server.close(() => process.exit(0)))
  }
}
