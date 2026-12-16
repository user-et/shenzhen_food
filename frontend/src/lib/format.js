export const CATEGORY_META = {
  food: {
    key: 'food',
    label: '美食',
    short: '美食',
    icon: 'utensils',
    description: '各区小店、自助、烧烤与市外延伸',
    itemLabel: '推荐菜',
  },
  drink: {
    key: 'drink',
    label: '饮品 甜品',
    short: '饮品甜品',
    icon: 'cup',
    description: '按店名 + 品名记录，含价格与点单攻略',
    itemLabel: '品名',
  },
  snack: {
    key: 'snack',
    label: '零食饮料',
    short: '零食饮料',
    icon: 'cookie',
    description: '网购为主，带规格、价格和盒友认证',
    itemLabel: '品名',
  },
  entertainment: {
    key: 'entertainment',
    label: '休闲娱乐',
    short: '休闲娱乐',
    icon: 'compass',
    description: '按摩、足疗等非吃饭去处',
    itemLabel: '主要业务',
  },
}

export const CATEGORY_KEYS = ['food', 'drink', 'snack', 'entertainment']

export function categoryMeta(key) {
  return CATEGORY_META[key] ?? CATEGORY_META.food
}

const numberFormatter = new Intl.NumberFormat('zh-CN')

export function formatNumber(value) {
  const number = Number(value)
  return Number.isFinite(number) ? numberFormatter.format(number) : '0'
}

const dateFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

const dateTimeFormatter = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})

function parseDate(value) {
  if (!value) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

export function formatDate(value) {
  const date = parseDate(value)
  return date ? dateFormatter.format(date) : '—'
}

export function formatDateTime(value) {
  const date = parseDate(value)
  return date ? dateTimeFormatter.format(date) : '—'
}

/** The field that carries the dish, product or service name for a category. */
export function headlineExtra(item) {
  if (!item) return ''
  if (item.category === 'drink' || item.category === 'snack') {
    return item.item || ''
  }
  if (item.category === 'entertainment') {
    return item.dishes || ''
  }
  return item.dishes || ''
}

export function extraLabel(category) {
  return categoryMeta(category).itemLabel
}

export function isDrinkOrSnack(category) {
  return category === 'drink' || category === 'snack'
}

export function joinParts(parts, separator = ' · ') {
  return parts.filter((part) => part !== null && part !== undefined && String(part).trim() !== '').join(separator)
}

export function truncate(text, max = 100) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (value.length <= max) return value
  return `${value.slice(0, max)}…`
}
