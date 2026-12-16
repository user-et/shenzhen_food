import { h } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { categoryMeta, formatNumber } from '../lib/format.js'
import { feedbackTotals } from '../lib/feedback.js'

function placeCover(item) {
  const meta = categoryMeta(item.category)
  return h('div', { class: 'place-cover', 'aria-hidden': 'true', dataset: { category: item.category } },
    h('span', { class: 'cover-glyph' }, item.name.slice(0, 1)),
    h('span', { class: 'cover-icon' }, icon(meta.icon, 60)),
    h('span', { class: 'cover-badge cover-badge--category' }, meta.short),
    item.district
      ? h('span', { class: 'cover-badge cover-badge--district' }, icon('mapPin', 12), item.district)
      : null,
  )
}

function placeStats(item) {
  const parts = []
  const feedback = feedbackTotals(item)
  if (feedback.positive > 0) {
    parts.push(h('span', { class: 'place-stat place-stat--good', title: '夯（推荐）' }, `夯 ${formatNumber(feedback.positive)}`))
  }
  if (feedback.negative > 0) {
    parts.push(h('span', { class: 'place-stat place-stat--bad', title: '拉（不推荐）' }, `拉 ${formatNumber(feedback.negative)}`))
  }
  if (feedback.checkins > 0) {
    parts.push(h('span', { class: 'place-stat', title: '打卡（夯 + 拉）' }, `打卡 ${formatNumber(feedback.checkins)}`))
  }
  return parts.length ? h('span', { class: 'place-stats' }, ...parts) : null
}

/**
 * One place card. Grid and list views share the same DOM; the container class
 * decides the layout so the view toggle can switch without rebuilding data.
 */
export function placeCard(item) {
  const meta = categoryMeta(item.category)
  const isDrinkOrSnack = item.category === 'drink' || item.category === 'snack'
  const extra = isDrinkOrSnack ? item.item : item.dishes
  const extraLabel = meta.itemLabel

  const body = h('div', { class: 'place-body' },
    h('div', { class: 'place-head' },
      h('span', { class: 'place-name' }, item.name),
      item.warned ? h('span', { class: 'badge badge--danger' }, '避雷') : null,
    ),
    extra ? h('div', { class: 'place-extra' },
      h('span', { class: 'place-extra-label' }, extraLabel),
      h('span', { class: 'place-extra-text' }, extra),
    ) : null,
    isDrinkOrSnack && item.price
      ? h('div', { class: 'place-price' }, h('span', { class: 'place-price-label' }, '原价'), h('strong', {}, item.price))
      : null,
    item.address
      ? h('div', { class: 'place-address' }, icon('mapPin', 14), h('span', { title: item.address }, item.address))
      : null,
    item.snippet ? h('p', { class: 'place-snippet' }, item.snippet) : null,
    h('div', { class: 'place-footer' },
      item.recommender
        ? h('span', { class: 'place-recommender' }, `${item.recommender} 推荐`)
        : h('span', { class: 'place-recommender place-recommender--muted' }, '群友推荐'),
      placeStats(item),
    ),
  )

  return h('a', {
    class: 'place-card',
    href: `/place/${encodeURIComponent(item.id)}`,
    dataset: { category: item.category },
  }, placeCover(item), body)
}
