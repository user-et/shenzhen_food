import { api } from '../api.js'
import { createRequestScope, h, isAbortError } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { categoryMeta } from '../lib/format.js'
import { highlightParts } from '../lib/highlight.js'

let instanceCount = 0

/**
 * Attach debounced, abortable search suggestions to an input element.
 */
export function createAutocomplete({
  input,
  host,
  onSelect,
  fetchSuggestions = (q, options) => api.suggest(q, 6, options),
  signal,
  ariaLabel = '搜索',
}) {
  const panelId = `autocomplete-panel-${++instanceCount}`
  const panel = h('div', { class: 'autocomplete-panel', id: panelId, role: 'listbox', 'aria-label': `${ariaLabel}建议` })
  host.append(panel)

  Object.entries({
    role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': panelId, 'aria-haspopup': 'listbox',
  }).forEach(([k, v]) => input.setAttribute(k, v))

  let items = []
  let optionButtons = []
  let activeIndex = -1
  let isOpen = false
  let loading = false
  let timer
  let lastQuery = ''
  let loadedQuery = ''
  let composing = false

  const requests = createRequestScope(signal, () => { clearTimeout(timer); closePanel() })

  const openPanel = () => {
    if (isOpen) return
    isOpen = true
    panel.classList.add('is-open')
    input.setAttribute('aria-expanded', 'true')
  }

  const closePanel = () => {
    if (!isOpen) return
    isOpen = false
    activeIndex = -1
    panel.classList.remove('is-open')
    input.setAttribute('aria-expanded', 'false')
    input.removeAttribute('aria-activedescendant')
  }

  const cancelPending = () => {
    clearTimeout(timer)
    requests.abort()
    loading = false
  }

  function setActive(index) {
    if (!optionButtons.length) { activeIndex = -1; input.removeAttribute('aria-activedescendant'); return }
    const next = Math.max(0, Math.min(index, optionButtons.length - 1))
    optionButtons.forEach((btn, i) => {
      const selected = i === next
      btn.classList.toggle('is-selected', selected)
      btn.setAttribute('aria-selected', String(selected))
    })
    activeIndex = next
    const active = optionButtons[next]
    input.setAttribute('aria-activedescendant', active.id)
    const top = active.offsetTop
    const bottom = top + active.offsetHeight
    if (top < panel.scrollTop) panel.scrollTop = top
    else if (bottom > panel.scrollTop + panel.clientHeight) panel.scrollTop = bottom - panel.clientHeight
  }

  function renderPanel({ initialIndex = -1 } = {}) {
    panel.replaceChildren()
    optionButtons = []
    activeIndex = -1
    input.removeAttribute('aria-activedescendant')
    panel.scrollTop = 0

    if (loading || !items.length) {
      panel.append(h('div', { class: 'autocomplete-status' }, loading ? '正在搜索…' : '没有匹配项，按 Enter 直接搜索'))
      return
    }
    const query = input.value.trim()
    items.forEach((suggestion, index) => {
      const labelNode = h('span', { class: 'ac-label' })
      for (const part of highlightParts(suggestion.label ?? suggestion.name ?? '', query)) {
        labelNode.append(part.match ? h('b', {}, part.text) : document.createTextNode(part.text))
      }
      const button = h('button', {
        class: 'ac-item', type: 'button', role: 'option', tabindex: '-1',
        id: `${panelId}-opt-${index}`, 'aria-selected': 'false', dataset: { index: String(index) },
      }, icon('search', 13, 'ac-item-icon'), labelNode, h('span', { class: 'ac-meta' }, categoryMeta(suggestion.category).short))
      button.addEventListener('pointerdown', (e) => e.preventDefault())
      button.addEventListener('click', () => choose(suggestion))
      optionButtons.push(button)
      panel.append(button)
    })
    if (initialIndex >= 0) setActive(initialIndex)
  }

  function choose(suggestion) {
    cancelPending()
    input.value = suggestion.value ?? suggestion.label ?? suggestion.name ?? ''
    const len = input.value.length
    closePanel()
    input.focus({ preventScroll: true })
    try { input.setSelectionRange(len, len) } catch { /* unsupported input */ }
    onSelect?.(suggestion)
  }

  async function refresh({ openNow = false, initialIndex = -1 } = {}) {
    const query = input.value.trim()
    clearTimeout(timer)
    lastQuery = query
    loadedQuery = ''
    if (!query) {
      requests.abort()
      loading = false
      items = []
      closePanel()
      return
    }
    if (openNow) { loading = true; renderPanel(); openPanel() }
    const req = requests.next()
    try {
      const result = await fetchSuggestions(query, { signal: req.signal })
      if (!req.isCurrent() || input.value.trim() !== query) return
      items = Array.isArray(result?.suggestions) ? result.suggestions.slice(0, 6) : []
      loadedQuery = query
      loading = false
      renderPanel({ initialIndex })
      openPanel()
    } catch (error) {
      if (isAbortError(error) || !req.isCurrent() || input.value.trim() !== query) return
      items = []
      loading = false
      renderPanel()
      openPanel()
    } finally {
      req.done()
    }
  }

  const scheduleRefresh = (delay = 150) => {
    clearTimeout(timer)
    timer = window.setTimeout(() => refresh(), delay)
  }

  input.addEventListener('input', () => {
    if (composing) return
    if (!input.value.trim()) {
      cancelPending()
      items = []
      loadedQuery = ''
      closePanel()
      return
    }
    scheduleRefresh()
  }, { signal })

  input.addEventListener('compositionstart', () => { composing = true; clearTimeout(timer) }, { signal })
  input.addEventListener('compositionend', () => { composing = false; scheduleRefresh(0) }, { signal })

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      const down = event.key === 'ArrowDown'
      if (!isOpen) {
        const query = input.value.trim()
        if (!query) return
        if (loadedQuery === query && items.length > 0 && lastQuery === query) {
          renderPanel({ initialIndex: down ? 0 : items.length - 1 })
          openPanel()
        } else {
          refresh({ openNow: true, initialIndex: down ? 0 : 999 })
        }
        return
      }
      if (!items.length) return
      setActive(activeIndex < 0 ? (down ? 0 : items.length - 1) : activeIndex + (down ? 1 : -1))
      return
    }
    if (event.key === 'Enter' && isOpen && activeIndex >= 0 && items[activeIndex]) {
      event.preventDefault()
      choose(items[activeIndex])
    } else if (event.key === 'Escape' && isOpen) {
      event.preventDefault()
      cancelPending()
      closePanel()
    } else if (event.key === 'Tab') {
      cancelPending()
      closePanel()
    }
  }, { signal })

  input.addEventListener('focus', () => {
    const query = input.value.trim()
    if (!query) return
    if (loadedQuery === query && items.length > 0) { renderPanel(); openPanel() }
    else scheduleRefresh(60)
  }, { signal })

  input.addEventListener('blur', () => { cancelPending(); closePanel() }, { signal })
  document.addEventListener('pointerdown', (e) => { if (!host.contains(e.target)) { cancelPending(); closePanel() } }, { signal })
  host.addEventListener('submit', () => { cancelPending(); closePanel() }, { signal })

  return { close: closePanel, destroy: () => { cancelPending(); closePanel(); panel.remove() } }
}
