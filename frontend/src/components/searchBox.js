import { h } from '../lib/dom.js'
import { icon } from '../lib/icons.js'

/**
 * Shared search bar markup used by home, districts, explore, and warnings.
 * Autocomplete stays opt-in so warnings.js does not pull autocomplete.js into
 * its static module closure.
 */
export function createSearchBox({
  variant = 'toolbar',
  value = '',
  placeholder = '搜店名、菜名、地址，比如「潮汕牛肉」',
  ariaLabel = '搜索深圳美食',
  buttonText = '搜索',
  leadingSize = 18,
  submitSize = 16,
  spellcheck = 'false',
  onSubmit,
  onClear = null,
  signal = null,
} = {}) {
  const input = h('input', {
    type: 'search',
    name: 'q',
    value,
    placeholder,
    'aria-label': ariaLabel,
    enterkeyhint: 'search',
    autocomplete: 'off',
    spellcheck,
  })
  const form = h('form', {
    class: `search-box search-box--${variant}`,
    role: 'search',
    onsubmit: (event) => {
      event.preventDefault()
      onSubmit?.(input.value)
    },
  },
  h('div', { class: 'search-field' },
    icon('search', leadingSize, 'search-leading'),
    input,
    h('button', { class: 'search-submit', type: 'submit' }, icon('search', submitSize), h('span', {}, buttonText)),
  ))
  if (onClear) {
    input.addEventListener('search', () => {
      if (input.value.trim() === '') onClear()
    }, signal ? { signal } : undefined)
  }
  return { form, input }
}
