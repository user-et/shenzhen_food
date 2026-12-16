import { getMapCityCode, getMapQuery, hasExplicitMapLink } from '../../frontend/src/lib/map.js'

const MOBILE_USER_AGENT = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/124 Mobile Safari/537.36'

function decodeHtml(value) {
  return String(value)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
}

/**
 * Extract the first search result from Baidu's mobile search page. The mobile
 * page embeds result cards (`data-uid`/`data-poiname`) and a JSON payload with
 * BD09MC coordinates scaled by 100.
 */
export function parseBaiduMobileSearch(html) {
  const text = String(html ?? '')
  const card = text.match(/<[^>]*data-uid="[^"]+"[^>]*>/)?.[0]
  if (!card) return null

  const uid = card.match(/data-uid="([^"]+)"/)?.[1]
  if (!uid) return null
  const name = decodeHtml(card.match(/data-poiname="([^"]*)"/)?.[1] ?? '')

  const marker = `"uid":"${uid}"`
  const index = text.indexOf(marker)
  if (index < 0) return null
  const coords = text.slice(index, index + 600).match(/"x":(\d+),"y":(\d+)/)
  if (!coords) return null

  let x = Number(coords[1])
  let y = Number(coords[2])
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null
  // The mobile payload stores MC coordinates multiplied by 100.
  if (x > 100000000) x /= 100
  if (y > 100000000) y /= 100
  if (x < 100000 || y < 100000) return null
  return { uid, name, x, y }
}

/**
 * Best-effort resolver for a shop's first Baidu search result. Successes are
 * cached for the lifetime of the server; failures fall back to the city center.
 */
export function createBaiduMapResolver({ fetchImpl = globalThis.fetch, cache = new Map(), timeoutMs = 5000 } = {}) {
  return async function resolve(item) {
    if (!item || hasExplicitMapLink(item)) return null
    const query = getMapQuery(item)
    if (!query) return null
    const cityCode = getMapCityCode(item)
    const key = `${cityCode ?? ''}|${query}`
    if (cache.has(key)) return cache.get(key)

    const pending = (async () => {
      const url = `https://map.baidu.com/mobile/webapp/search/search/qt=s&wd=${encodeURIComponent(query)}${cityCode ? `&c=${cityCode}` : ''}`
      const response = await fetchImpl(url, {
        headers: {
          'user-agent': MOBILE_USER_AGENT,
          'accept-language': 'zh-CN,zh;q=0.9',
          referer: 'https://map.baidu.com/',
        },
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!response.ok) return null
      return parseBaiduMobileSearch(await response.text())
    })().catch(() => null)

    cache.set(key, pending)
    const result = await pending
    if (!result) cache.delete(key)
    return result
  }
}
