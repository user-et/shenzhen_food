const SHENZHEN_CENTER = { mc: '12697005.691847,2560328.6694923', cityCode: '340' }
const OUTSIDE_SHENZHEN = new Set(['深圳市外', '深汕合作区'])
const EXPLICIT_BAIDU_LINK = /https?:\/\/(?:j\.)?map\.baidu\.com\/[^\s]+/i

// The map page's map center uses Baidu Mercator (BD09MC) coordinates.
// Passing lng/lat here puts the map near (0,0); the search panel still finds
// shops, but the map itself renders over open water.
const CITY_CENTERS = [
  ['东莞', { mc: '12662930.397483,2617662.3243088', cityCode: null }],
  ['清远', { mc: '12585473.483619,2697389.1607405', cityCode: null }],
  ['佛山', { mc: '12592820.767449,2617758.536359', cityCode: null }],
  ['惠州', { mc: '12736780.615286,2628585.7017497', cityCode: null }],
  ['江门', { mc: '12588356.879248,2564595.4538354', cityCode: null }],
  ['广州', { mc: '12608671.824552,2630702.5411684', cityCode: null }],
  ['香港', { mc: '12709417.951161,2533531.5600414', cityCode: null }],
]
const SHANWEI_CENTER = { mc: '12805966.577137,2592571.768588', cityCode: null }

function centerFor(item) {
  if (item?.district === '深汕合作区') return SHANWEI_CENTER
  if (OUTSIDE_SHENZHEN.has(item?.district)) {
    const address = String(item?.address ?? '')
    const city = CITY_CENTERS.find(([needle]) => address.includes(needle))
    return city ? city[1] : SHENZHEN_CENTER
  }
  return SHENZHEN_CENTER
}

export function hasExplicitMapLink(item) {
  return EXPLICIT_BAIDU_LINK.test(String(item?.address ?? ''))
}

export function getMapQuery(item) {
  const address = String(item?.address ?? '')
  const cleanAddress = address
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return [item?.name, cleanAddress].filter(Boolean).join(' ').trim()
}

export function getMapCityCode(item) {
  return centerFor(item).cityCode
}

/**
 * Page-level map target. Explicit source links remain direct; generated links
 * go through the backend so the first Baidu result's coordinates can be used.
 * The city-center URL stays available as the backend's failure fallback.
 */
export function buildMapHref(item) {
  if (hasExplicitMapLink(item)) return buildMapLink(item)
  if (item?.id) return `/go/map/${encodeURIComponent(item.id)}`
  return buildMapLink(item)
}

/**
 * Build the city-center fallback map link. This is also used when the backend
 * cannot resolve the first search result.
 */
export function buildMapLink(item) {
  const address = String(item?.address ?? '')
  const explicit = address.match(EXPLICIT_BAIDU_LINK)?.[0]
  if (explicit) return explicit

  const query = getMapQuery(item)
  const center = centerFor(item)
  const searchState = encodeURIComponent(`s&wd=${query}${center.cityCode ? `&c=${center.cityCode}` : ''}`)
  return `https://map.baidu.com/?newmap=1&l=15&c=${center.mc}&s=${searchState}`
}

/**
 * Center the map on the resolved first result without adding the location
 * circle that the place-search API's `location` parameter draws.
 */
export function buildCenteredMapLink(item, place) {
  const query = getMapQuery(item)
  const center = centerFor(item)
  const x = Number(place?.x)
  const y = Number(place?.y)
  if (!Number.isFinite(x) || !Number.isFinite(y)) return buildMapLink(item)
  const searchState = encodeURIComponent(`s&wd=${query}${center.cityCode ? `&c=${center.cityCode}` : ''}`)
  return `https://map.baidu.com/?newmap=1&l=17&c=${x},${y}&s=${searchState}`
}
