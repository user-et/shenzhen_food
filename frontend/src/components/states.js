import { h } from '../lib/dom.js'
import { icon } from '../lib/icons.js'

function stateBlock({ tone = 'empty', iconName, title, description, actionLabel, onAction }) {
  const action = actionLabel && onAction
    ? h('button', { class: 'btn btn-primary', type: 'button', onclick: onAction }, actionLabel)
    : null
  return h('div', { class: `state-block state-block--${tone}`, role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'state-icon', 'aria-hidden': 'true' }, icon(iconName, 25)),
    h('h3', { class: 'state-title' }, title),
    description ? h('p', { class: 'state-description' }, description) : null,
    action,
  )
}

export function emptyState({ iconName = 'search', title, description, actionLabel, onAction }) {
  return stateBlock({ tone: 'empty', iconName, title, description, actionLabel, onAction })
}

export function errorState({ title = '加载失败', description = '暂时没能拿到数据，请稍后再试。', onRetry }) {
  return stateBlock({
    tone: 'error',
    iconName: 'alert',
    title,
    description,
    actionLabel: '重新加载',
    onAction: onRetry,
  })
}

export function notFoundState({ onAction } = {}) {
  return stateBlock({
    tone: 'empty',
    iconName: 'compass',
    title: '这一页走丢了',
    description: '链接可能已经失效，回到首页重新找找好吃的。',
    actionLabel: '回到首页',
    onAction: onAction ?? (() => { window.location.href = '/' }),
  })
}

function skeletonCard() {
  return h('div', { class: 'place-card place-card--skeleton', 'aria-hidden': 'true' },
    h('div', { class: 'skeleton-cover skel-block' }),
    h('div', { class: 'place-body' },
      h('div', { class: 'skeleton-line skeleton-line--title' }),
      h('div', { class: 'skeleton-line' }),
      h('div', { class: 'skeleton-line skeleton-line--short' }),
      h('div', { class: 'skeleton-line skeleton-line--tiny' }),
    ),
  )
}

/** Skeleton cards keep the same grid/body proportions as real cards. */
export function skeletonCards({ count = 6, list = false } = {}) {
  return h('div', { class: 'skeleton-wrap', role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'sr-only' }, '正在加载…'),
    h('div', { class: `place-grid${list ? ' is-list' : ''}`, 'aria-hidden': 'true' },
      ...Array.from({ length: count }, () => skeletonCard()),
    ),
  )
}

export function skeletonBlock({ lines = 4 } = {}) {
  return h('div', { class: 'panel panel--skeleton', 'aria-hidden': 'true' },
    ...Array.from({ length: lines }, (_, index) => h('div', {
      class: `skeleton-line${index === 0 ? ' skeleton-line--title' : index === lines - 1 ? ' skeleton-line--short' : ''}`,
    })),
  )
}
