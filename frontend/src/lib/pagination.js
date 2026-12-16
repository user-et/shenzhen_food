/**
 * Build the page-number window shown by the pager.
 * `'gap'` is rendered as an ellipsis; the current page always stays visible.
 */
export function pageWindow(current, totalPages) {
  const total = Math.max(0, Math.trunc(Number(totalPages) || 0))
  if (total <= 1) return []
  const cur = Math.min(Math.max(1, Math.trunc(Number(current) || 1)), total)
  if (total <= 7) return Array.from({ length: total }, (_, index) => index + 1)
  if (cur <= 4) return [1, 2, 3, 4, 5, 'gap', total]
  if (cur >= total - 3) return [1, 'gap', total - 4, total - 3, total - 2, total - 1, total]
  return [1, 'gap', cur - 1, cur, cur + 1, 'gap', total]
}
