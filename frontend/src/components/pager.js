import { h } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { pageWindow } from '../lib/pagination.js'

/**
 * Render the pager for the current page window.
 * @param {{page:number,totalPages:number,onChange:(page:number)=>void}} options
 * @returns {HTMLElement|null}
 */
export function createPager({ page, totalPages, onChange }) {
  if (!Number.isFinite(totalPages) || totalPages < 2) return null

  const nav = h('nav', { class: 'pager', 'aria-label': '分页' })

  const button = (label, targetPage, { className = '', disabled = false, current = false, ariaLabel } = {}) => {
    const btn = h('button', {
      class: `pg ${className}`.trim(),
      type: 'button',
      disabled,
      'aria-label': ariaLabel ?? undefined,
      'aria-current': current ? 'page' : undefined,
      onclick: () => {
        if (disabled || current) return
        onChange(targetPage)
      },
    }, label)
    if (current) btn.classList.add('is-current')
    return btn
  }

  nav.append(button(icon('chevronLeft', 15), page - 1, {
    className: 'pg-nav',
    disabled: page <= 1,
    ariaLabel: '上一页',
  }))

  for (const item of pageWindow(page, totalPages)) {
    if (item === 'gap') {
      nav.append(h('span', { class: 'pg-gap', 'aria-hidden': 'true' }, '…'))
    } else {
      nav.append(button(String(item), item, {
        current: item === page,
        ariaLabel: `第 ${item} 页`,
      }))
    }
  }

  nav.append(button(icon('chevronRight', 15), page + 1, {
    className: 'pg-nav',
    disabled: page >= totalPages,
    ariaLabel: '下一页',
  }))

  return nav
}
