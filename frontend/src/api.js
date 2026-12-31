import { isAbortError } from './lib/dom.js'

export class ApiError extends Error {
  constructor(message, status = 0, payload = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.payload = payload
  }
}

const PUBLIC_READ = /^\/api\/(bootstrap|meta|stats|tips|warnings|items|suggest|shop-options)(?:\/|$)/
const FRESH_MS = 15_000
const STALE_MS = 120_000
const readCache = new Map()
const inFlight = new Map()
let epoch = 0

function toQuery(params = {}) {
  const s = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v))
  const q = s.toString()
  return q ? `?${q}` : ''
}

function put(url, data) {
  if (readCache.size >= 80 && !readCache.has(url)) readCache.delete(readCache.keys().next().value)
  readCache.set(url, { data, ts: Date.now() })
}

function seed(url, data) {
  put(url, data)
  if (url === '/api/bootstrap' && data && typeof data === 'object') {
    for (const k of ['meta', 'stats', 'tips', 'warnings']) if (data[k]) put(`/api/${k}`, data[k])
  }
}

function clearCache() {
  epoch += 1
  readCache.clear()
  inFlight.clear()
}

const abortErr = () => new DOMException('Aborted', 'AbortError')

function withSignal(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(abortErr())
  return new Promise((res, rej) => {
    const onAbort = () => rej(abortErr())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); res(v) },
      (e) => { signal.removeEventListener('abort', onAbort); rej(e) },
    )
  })
}

async function fetchJson(url, init) {
  let res
  try { res = await fetch(url, init) } catch (err) {
    if (init.signal?.aborted || isAbortError(err)) throw err
    throw new ApiError('网络连接失败，请稍后再试。')
  }
  let data = null
  try { data = await res.json() } catch (err) {
    if (init.signal?.aborted || isAbortError(err)) throw err
  }
  if (!res.ok) throw new ApiError(data?.error?.message || `请求失败（${res.status}）`, res.status, data)
  if (data === null) throw new ApiError('服务返回了无法解析的内容。', res.status)
  return data
}

async function req(path, { signal, params, method = 'GET', body, fresh = false } = {}) {
  const headers = { Accept: 'application/json' }
  const url = `${path}${toQuery(params)}`
  if (method !== 'GET') {
    headers['X-SZMS-CSRF'] = '1'
    let payload
    if (body !== undefined) { headers['Content-Type'] = 'application/json'; payload = JSON.stringify(body) }
    const out = await fetchJson(url, { signal, method, headers, body: payload, cache: 'no-store' })
    clearCache()
    return out
  }
  if (!PUBLIC_READ.test(path)) return fetchJson(url, { signal, method, headers, cache: 'no-store' })

  const hit = !fresh ? readCache.get(url) : null
  const age = hit ? Date.now() - hit.ts : Infinity
  if (hit && age < FRESH_MS) return hit.data

  const load = () => {
    const cur = !fresh ? inFlight.get(url) : null
    if (cur) return cur
    const start = epoch
    const p = fetchJson(url, { method, headers, cache: fresh || start > 0 ? 'no-cache' : 'default' })
      .then((d) => { if (epoch === start) seed(url, d); return d })
      .finally(() => { if (inFlight.get(url) === p) inFlight.delete(url) })
    inFlight.set(url, p)
    return p
  }
  if (hit && age < STALE_MS) { load().catch(() => {}); return hit.data }
  return withSignal(load(), signal)
}

const enc = encodeURIComponent
const g0 = (p) => (o) => req(`/api${p}`, o)
const g = (p, params, o) => req(`/api${p}`, { ...o, params })
const p = (u, body, o) => req(`/api${u}`, { ...o, method: 'POST', ...(body !== undefined ? { body } : {}) })

export const api = {
  clearCache,
  bootstrap: g0('/bootstrap'),
  meta: g0('/meta'),
  stats: g0('/stats'),
  items: (q, o) => g('/items', q, o),
  randomItem: (q, o) => g('/random', q, o),
  item: (id, o) => req(`/api/items/${enc(id)}`, o),
  suggest: (q, limit = 6, o) => g('/suggest', { q, limit }, o),
  warnings: (q = '', o) => g('/warnings', { q }, o),
  tips: g0('/tips'),
  me: g0('/auth/me'),
  authProviders: g0('/auth/providers'),
  login: (code, o) => p('/auth/login', { code }, o),
  startWechat: (b, o) => p('/auth/wechat/start', b, o),
  generateLoginCode: (o) => p('/auth/login-code', {}, o),
  logout: (o) => p('/auth/logout', undefined, o),
  shopOptions: g0('/shop-options'),
  submissions: (q, o) => g('/submissions', q, o),
  voteRecommendation: (id, value, o) => p(`/recommendations/${enc(id)}/vote`, { value }, o),
  checkinShop: (id, o) => p(`/shops/${enc(id)}/checkin`, undefined, o),
  saveReview: (id, content, o) => p(`/shops/${enc(id)}/review`, { content }, o),
  withdrawReview: (id, o) => p(`/shops/${enc(id)}/review/withdraw`, {}, o),
  adminReviews: g0('/admin/reviews'),
  setReviewVisibility: (id, hidden, o) => p(`/admin/reviews/${enc(id)}/visibility`, { hidden }, o),
  createSubmission: (kind, payload, o) => p('/submissions', { kind, payload }, o),
  reviewSubmission: (id, decision, note = '', o) => p(`/submissions/${enc(id)}/review`, { decision, note }, o),
  adminUsers: g0('/admin/users'),
  adminCreateUser: (b, o) => p('/admin/users', b, o),
  adminResetLoginCode: (id, o) => p(`/admin/users/${enc(id)}/login-code`, {}, o),
  adminUpdateUserRole: (id, role, o) => p(`/admin/users/${enc(id)}/role`, { role }, o),
  adminSyncStatus: g0('/admin/sync'),
  adminTriggerSync: (b, o) => p('/admin/sync', b, o),
}
