import { h, isAbortError } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { highlightParts } from '../lib/highlight.js'
import { categoryMeta } from '../lib/format.js'
import { api } from '../api.js'

let uid = 0

/**
 * Search autocomplete: at most six suggestions, highlighted query matches,
 * arrow-key selection, Escape to close, free text still allowed.
 * The caller owns the form and its submit action.
 */
export function createAutocomplete({
  input,
  host,
  signal,
  onSelect,
  fetchSuggestions = (q, options) => api.suggest(q, 6, options),
  ariaLabel = '搜索',
}) {
  const panelId = `ac-panel-${++uid}`
  const panel = h('div', {
    class: 'autocomplete-panel',
    id: panelId,
    role: 'listbox',
    'aria-label': '搜索建议',
    'aria-hidden': 'true',
  })
  panel.inert = true
  host.append(panel)

  input.setAttribute('role', 'combobox')
  if (!input.getAttribute('aria-label')) input.setAttribute('aria-label', ariaLabel)
  input.setAttribute('aria-autocomplete', 'list')
  input.setAttribute('aria-expanded', 'false')
  input.setAttribute('aria-controls', panelId)
  input.setAttribute('aria-haspopup', 'listbox')
  input.setAttribute('autocomplete', 'off')

  let items = []
  let activeIndex = -1
  let optionButtons = []
  let isOpen = false
  let loading = false
  let lastQuery = ''
  let loadedQuery = ''
  let composing = false
  let timer
  let controller = null

  function setInputExpanded(open) {
    input.setAttribute('aria-expanded', String(open))
  }

  function openPanel() {
    isOpen = true
    panel.classList.add('is-open')
    panel.inert = false
    panel.removeAttribute('aria-hidden')
    setInputExpanded(true)
  }

  function cancelPending() {
    clearTimeout(timer)
    controller?.abort()
    controller = null
    loading = false
  }

  function closePanel() {
    if (!isOpen) return
    isOpen = false
    panel.classList.remove('is-open')
    panel.inert = true
    panel.setAttribute('aria-hidden', 'true')
    setInputExpanded(false)
    input.removeAttribute('aria-activedescendant')
    activeIndex = -1
    optionButtons = []
  }

  function setActive(index) {
    if (!items.length) {
      activeIndex = -1
      input.removeAttribute('aria-activedescendant')
      return
    }
    activeIndex = Math.min(Math.max(index, 0), items.length - 1)
    optionButtons.forEach((button, candidate) => {
      const active = candidate === activeIndex
      button.classList.toggle('is-selected', active)
      button.setAttribute('aria-selected', String(active))
    })
    const current = optionButtons[activeIndex]
    if (!current) return
    input.setAttribute('aria-activedescendant', current.id)
    const panelTop = panel.scrollTop
    const panelBottom = panelTop + panel.clientHeight
    const itemTop = current.offsetTop
    const itemBottom = itemTop + current.offsetHeight
    if (itemTop < panelTop) panel.scrollTop = itemTop
    else if (itemBottom > panelBottom) panel.scrollTop = itemBottom - panel.clientHeight
  }

  function renderPanel() {
    panel.replaceChildren()
    optionButtons = []

    panel.scrollTop = 0
    if (loading) {
      activeIndex = -1
      input.removeAttribute('aria-activedescendant')
      panel.append(h('div', { class: 'autocomplete-status' }, '正在搜索…'))
      return
    }
    if (items.length === 0) {
      activeIndex = -1
      input.removeAttribute('aria-activedescendant')
      panel.append(h('div', { class: 'autocomplete-status' }, '没有匹配项，按 Enter 直接搜索'))
      return
    }

    const query = input.value.trim()
    items.forEach((suggestion, index) => {
      const label = suggestion.label ?? suggestion.name ?? ''
      const parts = highlightParts(label, query)
      const labelNode = h('span', { class: 'ac-label' })
      for (const part of parts) {
        if (part.match) labelNode.append(h('b', {}, part.text))
        else labelNode.append(document.createTextNode(part.text))
      }
      const meta = categoryMeta(suggestion.category)
      const button = h('button', {
        class: 'ac-item',
        type: 'button',
        role: 'option',
        tabindex: '-1',
        id: `${panelId}-opt-${index}`,
        'aria-selected': 'false',
        dataset: { index: String(index) },
      },
      icon('search', 13, 'ac-item-icon'),
      labelNode,
      h('span', { class: 'ac-meta' }, meta.short),
      )
      button.addEventListener('pointerdown', (event) => event.preventDefault())
      button.addEventListener('click', () => choose(suggestion))
      optionButtons.push(button)
      panel.append(button)
    })
    setActive(0)
  }

  function choose(suggestion) {
    input.value = suggestion.value ?? suggestion.label ?? suggestion.name ?? ''
    const length = input.value.length
    closePanel()
    input.focus({ preventScroll: true })
    try { input.setSelectionRange(length, length) } catch { /* not all input-like controls support selection */ }
    onSelect?.(suggestion)
  }

  async function refresh({ openNow = false } = {}) {
    const query = input.value.trim()
    clearTimeout(timer)
    controller?.abort()
    controller = null
    lastQuery = query
    loadedQuery = ''

    if (!query) {
      loading = false
      items = []
      closePanel()
      return
    }

    if (openNow) {
      loading = true
      renderPanel()
      openPanel()
    }

    const local = new AbortController()
    controller = local
    if (signal) {
      if (signal.aborted) local.abort()
      else signal.addEventListener('abort', () => local.abort(), { once: true })
    }

    try {
      const result = await fetchSuggestions(query, { signal: local.signal })
      if (local.signal.aborted) return
      if (input.value.trim() !== query) return
      items = Array.isArray(result?.suggestions) ? result.suggestions.slice(0, 6) : []
      loadedQuery = query
      loading = false
      renderPanel()
      openPanel()
    } catch (error) {
      if (isAbortError(error) || local.signal.aborted) return
      if (input.value.trim() !== query) return
      items = []
      loading = false
      renderPanel()
      openPanel()
    } finally {
      if (controller === local) controller = null
    }
  }

  function scheduleRefresh(delay = 150) {
    clearTimeout(timer)
    timer = window.setTimeout(() => refresh(), delay)
  }

  input.addEventListener('input', () => {
    if (composing) return
    const query = input.value.trim()
    if (!query) {
      clearTimeout(timer)
      controller?.abort()
      controller = null
      loading = false
      items = []
      loadedQuery = ''
      closePanel()
      return
    }
    scheduleRefresh()
  }, { signal })

  input.addEventListener('compositionstart', () => {
    composing = true
    clearTimeout(timer)
  }, { signal })

  input.addEventListener('compositionend', () => {
    composing = false
    scheduleRefresh(0)
  }, { signal })

  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!isOpen) {
        const query = input.value.trim()
        if (!query) return
        if (loadedQuery === query && items.length > 0 && lastQuery === query) {
          renderPanel()
          openPanel()
          setActive(event.key === 'ArrowDown' ? 0 : items.length - 1)
        } else {
          refresh({ openNow: true })
        }
        return
      }
      if (!items.length) return
      setActive(activeIndex + (event.key === 'ArrowDown' ? 1 : -1))
      return
    }

    if (event.key === 'Enter') {
      if (isOpen && activeIndex >= 0 && items[activeIndex]) {
        event.preventDefault()
        choose(items[activeIndex])
      }
      return
    }

    if (event.key === 'Escape') {
      if (isOpen) {
        event.preventDefault()
        cancelPending()
        closePanel()
      }
      return
    }

    if (event.key === 'Tab') {
      cancelPending()
      closePanel()
    }
  }, { signal })

  document.addEventListener('pointerdown', (event) => {
    if (!host.contains(event.target)) {
      cancelPending()
      closePanel()
    }
  }, { signal })

  host.addEventListener('submit', () => {
    cancelPending()
    closePanel()
  }, { signal })

  if (signal) {
    signal.addEventListener('abort', () => {
      clearTimeout(timer)
      controller?.abort()
    }, { once: true })
  }

  return { panel, close: closePanel, refresh }
}
