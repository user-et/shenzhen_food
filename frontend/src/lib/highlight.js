/**
 * Split text into matched / unmatched runs (case-insensitive).
 * Kept framework-free so the autocomplete and search highlights share one rule.
 */
export function highlightParts(text, query) {
  const value = String(text ?? '')
  const needle = String(query ?? '')
  if (!value) return []
  if (!needle) return [{ text: value, match: false }]

  const lowerValue = value.toLowerCase()
  const lowerNeedle = needle.toLowerCase()
  const parts = []
  let cursor = 0
  let index = lowerValue.indexOf(lowerNeedle)

  while (index !== -1) {
    if (index > cursor) parts.push({ text: value.slice(cursor, index), match: false })
    parts.push({ text: value.slice(index, index + needle.length), match: true })
    cursor = index + needle.length
    index = lowerValue.indexOf(lowerNeedle, cursor)
  }

  if (parts.length === 0) return [{ text: value, match: false }]
  if (cursor < value.length) parts.push({ text: value.slice(cursor), match: false })
  return parts
}
