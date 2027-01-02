/**
 * Xiaoheihe (@heybox/hb-sdk) miniapp server-side OAuth client.
 *
 * Pure Web Standard ESM (zero node:* imports) for both Node.js and Cloudflare Workers.
 * Exchanges a miniapp authorization code for an access token via Basic Auth, then
 * fetches the user's `app_user_id` (and optional `nickname`/`avatar` when `profile`
 * scope is granted). Upstream error details (`error_description`) are never leaked.
 */
export const DEFAULT_HEYBOX_API_BASE = 'https://api.xiaoheihe.cn'
const DEFAULT_TIMEOUT_MS = 10000

function heyboxError(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  error.expose = true
  return error
}

function encodeBase64Utf8(text) {
  const bytes = new TextEncoder().encode(String(text))
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary)
}

function parseScopes(rawScope, rawScopes) {
  if (Array.isArray(rawScopes)) {
    return rawScopes.map((item) => String(item ?? '').trim()).filter(Boolean)
  }
  if (Array.isArray(rawScope)) {
    return rawScope.map((item) => String(item ?? '').trim()).filter(Boolean)
  }
  if (typeof rawScope === 'string' && rawScope.trim()) {
    return rawScope.trim().split(/[\s,]+/).filter(Boolean)
  }
  return []
}

function mapHeyboxOpenApiError(responseStatus, payload) {
  const rawError = typeof payload?.error === 'string' ? payload.error.trim().toLowerCase() : ''
  if (rawError === 'invalid_client') {
    return heyboxError(503, 'heybox_config_error', '小黑盒登录配置异常，请联系管理员')
  }
  if (rawError === 'invalid_grant' || rawError === 'invalid_token') {
    return heyboxError(401, 'heybox_login_required', '小黑盒登录授权已失效，请重新登录')
  }
  if (rawError === 'rate_limited' || responseStatus === 429) {
    return heyboxError(429, 'rate_limited', '小黑盒登录请求过于频繁，请稍后再试')
  }
  return heyboxError(502, 'heybox_upstream_error', '小黑盒登录服务暂时不可用，请稍后再试')
}

/**
 * Exchange a Xiaoheihe miniapp authorization code for a verified user identity.
 *
 * @param {{
 *   miniProgramId?: string,
 *   miniProgramSecret?: string,
 *   apiBase?: string,
 *   fetchImpl?: typeof fetch,
 *   timeoutMs?: number,
 * }} config
 * @param {string} code
 */
export async function exchangeHeyboxCode(config = {}, code) {
  const miniProgramId = String(config?.miniProgramId ?? '').trim()
  const miniProgramSecret = String(config?.miniProgramSecret ?? '').trim()
  if (!miniProgramId || !miniProgramSecret) {
    throw heyboxError(503, 'heybox_not_configured', '小黑盒登录尚未配置')
  }

  const cleanCode = typeof code === 'string' ? code.trim() : ''
  if (!cleanCode) {
    throw heyboxError(400, 'invalid_code', '缺少有效的小黑盒授权码')
  }

  const apiBase = String(config?.apiBase || DEFAULT_HEYBOX_API_BASE).trim().replace(/\/+$/, '') || DEFAULT_HEYBOX_API_BASE
  const fetchImpl = config?.fetchImpl ?? globalThis.fetch
  const timeoutMs = Number.isFinite(config?.timeoutMs) && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS

  // Step 1: Exchange authorization_code for access_token using HTTP Basic auth.
  let tokenResponse
  try {
    tokenResponse = await fetchImpl(`${apiBase}/user_miniprogram/openapi/v1/oauth/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${encodeBase64Utf8(`${miniProgramId}:${miniProgramSecret}`)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ grant_type: 'authorization_code', code: cleanCode }),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw heyboxError(502, 'heybox_upstream_error', '小黑盒登录服务暂时不可用，请稍后再试')
  }

  const tokenPayload = await tokenResponse.json().catch(() => null)
  if (!tokenResponse.ok || tokenPayload?.error || typeof tokenPayload?.access_token !== 'string' || !tokenPayload.access_token.trim()) {
    throw mapHeyboxOpenApiError(tokenResponse.status, tokenPayload)
  }

  const accessToken = tokenPayload.access_token.trim()
  const scopes = parseScopes(tokenPayload.scope, tokenPayload.scopes)

  // Step 2: Fetch user profile using Bearer access_token.
  let userResponse
  try {
    userResponse = await fetchImpl(`${apiBase}/user_miniprogram/openapi/v1/user`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw heyboxError(502, 'heybox_upstream_error', '小黑盒登录服务暂时不可用，请稍后再试')
  }

  const userPayload = await userResponse.json().catch(() => null)
  const rawAppUserId = userPayload?.app_user_id
  const appUserId = typeof rawAppUserId === 'string' || typeof rawAppUserId === 'number'
    ? String(rawAppUserId).trim()
    : ''
  if (!userResponse.ok || userPayload?.error || !appUserId) {
    throw mapHeyboxOpenApiError(userResponse.status, userPayload)
  }

  const hasProfile = scopes.includes('profile')
  const nickname = hasProfile && typeof userPayload.nickname === 'string' && userPayload.nickname.trim()
    ? userPayload.nickname.trim()
    : null
  const avatar = hasProfile && typeof userPayload.avatar === 'string' && userPayload.avatar.trim()
    ? userPayload.avatar.trim()
    : null

  return {
    appUserId,
    nickname,
    avatar,
    scopes,
  }
}

export function createHeyboxClient({
  miniProgramId = '',
  miniProgramSecret = '',
  apiBase = DEFAULT_HEYBOX_API_BASE,
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanId = String(miniProgramId ?? '').trim()
  const cleanSecret = String(miniProgramSecret ?? '').trim()
  const cleanBase = String(apiBase || DEFAULT_HEYBOX_API_BASE).trim().replace(/\/+$/, '') || DEFAULT_HEYBOX_API_BASE

  function isEnabled() {
    return Boolean(cleanId && cleanSecret)
  }

  function appId() {
    return cleanId
  }

  async function exchangeCode(code) {
    return exchangeHeyboxCode({
      miniProgramId: cleanId,
      miniProgramSecret: cleanSecret,
      apiBase: cleanBase,
      fetchImpl,
    }, code)
  }

  return { isEnabled, appId, exchangeCode }
}
