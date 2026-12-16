export class ApiError extends Error {
  constructor(message, status = 0, payload = null) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.payload = payload
  }
}

function toQuery(params = {}) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

async function request(path, { signal, params, method = 'GET', body } = {}) {
  const headers = { Accept: 'application/json' }
  let payload
  if (method !== 'GET') {
    headers['X-SZMS-CSRF'] = '1'
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json'
      payload = JSON.stringify(body)
    }
  }
  let response
  try {
    response = await fetch(`${path}${toQuery(params)}`, {
      signal,
      method,
      headers,
      body: payload,
      cache: 'no-store',
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new ApiError('网络连接失败，请稍后再试。')
  }

  let responseBody = null
  try { responseBody = await response.json() } catch (error) {
    if (error?.name === 'AbortError') throw error
  }
  if (!response.ok) {
    const message = responseBody?.error?.message || `请求失败（${response.status}）`
    throw new ApiError(message, response.status, responseBody)
  }
  if (responseBody === null) throw new ApiError('服务返回了无法解析的内容。', response.status)
  return responseBody
}

export const api = {
  meta: (options) => request('/api/meta', options),
  stats: (options) => request('/api/stats', options),
  items: (params, options) => request('/api/items', { ...options, params }),
  item: (id, options) => request(`/api/items/${encodeURIComponent(id)}`, options),
  suggest: (q, limit = 6, options) => request('/api/suggest', { ...options, params: { q, limit } }),
  warnings: (q = '', options) => request('/api/warnings', { ...options, params: { q } }),
  tips: (options) => request('/api/tips', options),
  me: (options) => request('/api/auth/me', options),
  login: (code, options) => request('/api/auth/login', { ...options, method: 'POST', body: { code } }),
  logout: (options) => request('/api/auth/logout', { ...options, method: 'POST' }),
  shopOptions: (options) => request('/api/shop-options', options),
  submissions: (params, options) => request('/api/submissions', { ...options, params }),
  voteShop: (id, value, options) => request(`/api/shops/${encodeURIComponent(id)}/vote`, { ...options, method: 'POST', body: { value } }),
  createSubmission: (kind, payload, options) => request('/api/submissions', { ...options, method: 'POST', body: { kind, payload } }),
  reviewSubmission: (id, decision, note = '', options) => request(`/api/submissions/${encodeURIComponent(id)}/review`, { ...options, method: 'POST', body: { decision, note } }),
  adminUsers: (options) => request('/api/admin/users', options),
  adminCreateUser: (payload, options) => request('/api/admin/users', { ...options, method: 'POST', body: payload }),
}
