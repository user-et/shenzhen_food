import { h } from '../lib/dom.js'
import { icon } from '../lib/icons.js'

/** Two icon buttons that switch the same result set between grid and list. */
export function createViewToggle({ value = 'grid', onChange }) {
  const buttons = new Map()
  const root = h('div', { class: 'view-toggle', role: 'group', 'aria-label': '视图切换' })

  for (const item of [
    { key: 'grid', label: '网格视图', icon: 'grid' },
    { key: 'list', label: '列表视图', icon: 'list' },
  ]) {
    const button = h('button', {
      class: 'view-toggle-button',
      type: 'button',
      'aria-label': item.label,
      'aria-pressed': String(value === item.key),
      title: item.label,
      dataset: { view: item.key },
    }, icon(item.icon, 16))
    button.addEventListener('click', () => {
      if (value === item.key) return
      setValue(item.key)
      onChange?.(item.key)
    })
    buttons.set(item.key, button)
    root.append(button)
  }

  function setValue(next) {
    value = next
    for (const [key, button] of buttons) {
      const active = key === value
      button.classList.toggle('is-active', active)
      button.setAttribute('aria-pressed', String(active))
    }
  }

  setValue(value)
  return { element: root, setValue, getValue: () => value }
}
