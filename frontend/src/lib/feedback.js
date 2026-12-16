/**
 * Page-level feedback semantics: 夯 (positive) includes the original sheet's
 * likes/praise and positive site votes; 拉 includes source criticism and
 * negative site votes; 打卡 is the sum of both.
 */
export function feedbackTotals(item = {}) {
  const positive = Number(item.sourceLikes ?? 0) + Number(item.praise ?? 0) + Number(item.siteLikes ?? 0)
  const negative = Number(item.criticism ?? 0) + Number(item.siteDislikes ?? 0)
  return {
    positive,
    negative,
    checkins: positive + negative,
  }
}
