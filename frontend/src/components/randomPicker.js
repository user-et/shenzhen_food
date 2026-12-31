import { api } from '../api.js'
import { h, isAbortError, prefersReducedMotion, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { categoryMeta, formatNumber, headlineExtra, truncate } from '../lib/format.js'
import { feedbackTotals } from '../lib/feedback.js'

let activePicker = null
let bodyLockCount = 0
let previousBodyOverflow = ''

const lockBody = () => {
  if (bodyLockCount === 0) previousBodyOverflow = document.body.style.overflow
  bodyLockCount += 1
  document.body.style.overflow = 'hidden'
}
const unlockBody = () => {
  bodyLockCount = Math.max(0, bodyLockCount - 1)
  if (bodyLockCount === 0) document.body.style.overflow = previousBodyOverflow
}
const sleep = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms))
const focusableElements = (root) => [...root.querySelectorAll('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])')]
  .filter((node) => !node.closest('[hidden]') && node.getClientRects().length > 0)
const statusMessage = (iconName, text) => h('p', { class: 'rp-empty' }, icon(iconName, 18), h('span', {}, text))
const loadingRow = (text) => h('p', { class: 'rp-loading' }, h('span', { class: 'rp-spinner', 'aria-hidden': 'true' }), h('span', {}, text))

/**
 * Open the "今天吃什么" picker on demand so modal code stays out of first-screen JS.
 * @param {{trigger?: HTMLElement|null, meta?: object|null, signal?: AbortSignal|null}} options
 */
export function openRandomPicker({ trigger = null, meta = null, signal = null } = {}) {
  if (activePicker) { activePicker.focus(); return }
  if (signal?.aborted) return

  const opener = trigger instanceof HTMLElement ? trigger : (document.activeElement instanceof HTMLElement ? document.activeElement : null)
  lockBody()

  let closed = false
  let filtersReady = false
  let drawing = false
  let metaController = null
  let drawController = null
  let category = 'all'
  let district = ''
  let lastId = ''
  let filterButtons = []
  let districtGroup = null

  const filterRegion = h('div', { class: 'rp-filters' })
  const resultRegion = h('div', { class: 'rp-result', 'aria-live': 'polite' })
  const drawLabel = h('span', {}, '开始抽')
  const drawButton = h('button', { class: 'btn btn-primary rp-draw', type: 'button', disabled: true, onclick: draw }, icon('sparkle', 16), drawLabel)
  const closeButton = h('button', { class: 'icon-button rp-close', type: 'button', 'aria-label': '关闭今天吃什么', onclick: () => close() }, icon('x', 18))

  const dialog = h('section', {
    class: 'random-dialog', role: 'dialog', 'aria-modal': 'true',
    'aria-labelledby': 'random-picker-title', 'aria-describedby': 'random-picker-desc', tabindex: '-1',
  },
    h('button', { class: 'rp-handle', type: 'button', 'aria-label': '收起今天吃什么', onclick: () => close() }, h('span', { class: 'rp-handle-bar' })),
    h('header', { class: 'rp-head' },
      h('div', { class: 'rp-head-copy' },
        h('p', { class: 'rp-eyebrow' }, '选择困难症急救'),
        h('h2', { class: 'rp-title', id: 'random-picker-title' }, '今天吃什么？'),
        h('p', { class: 'rp-lead', id: 'random-picker-desc' }, '可以全选，也可以只挑一个类别和区域，让群友的推荐替你决定。'),
      ),
      closeButton,
    ),
    filterRegion,
    resultRegion,
    h('div', { class: 'rp-actions' }, drawButton, h('span', { class: 'rp-hint' }, '随机从当前范围抽一家，满意就出发。')),
  )
  const overlay = h('div', { class: 'random-picker', onmousedown: (e) => { if (e.target === overlay) close() } }, dialog)

  const setBusy = (busy) => {
    drawing = busy
    for (const button of filterButtons) button.disabled = busy
    drawButton.disabled = busy || !filtersReady
    if (busy) resultRegion.setAttribute('aria-busy', 'true')
    else resultRegion.removeAttribute('aria-busy')
  }

  const syncChips = () => {
    for (const btn of filterButtons) {
      const active = btn.closest('[data-group="category"]') ? btn.dataset.value === category : btn.dataset.value === (district || 'all')
      btn.classList.toggle('is-active', active)
      btn.setAttribute('aria-pressed', String(active))
    }
  }

  const showPlaceholder = () => {
    lastId = ''
    setChildren(resultRegion, statusMessage('sparkle', '点下面的按钮，看看今天该翻谁的牌。'))
    if (!drawing) drawLabel.textContent = '开始抽'
  }

  const updateDistrictVisibility = () => {
    if (!districtGroup) return
    const visible = category === 'all' || category === 'food'
    districtGroup.hidden = !visible
    if (!visible) district = ''
  }

  const selectFilter = (group, value) => {
    if (drawing) return
    if (group === 'category') {
      category = value
      if (value !== 'all' && value !== 'food') district = ''
    } else if (group === 'district') {
      district = value === 'all' ? '' : value
    }
    syncChips()
    updateDistrictVisibility()
    showPlaceholder()
  }

  function buildFilters(source) {
    filterButtons = []
    const makeGroup = (group, label, options) => h('div', { class: 'rp-group', dataset: { group }, role: 'group', 'aria-label': label },
      h('span', { class: 'rp-label' }, label),
      h('div', { class: 'rp-chips' }, ...options.map(([value, text]) => {
        const button = h('button', {
          class: 'chip rp-chip', type: 'button', dataset: { value }, 'aria-pressed': 'false',
          onclick: () => selectFilter(group, value),
        }, text)
        filterButtons.push(button)
        return button
      })),
    )
    const categories = [['all', '全部类别'], ...(source.categories ?? []).map((e) => [e.key, e.label || categoryMeta(e.key).label])]
    const districts = [['all', '全部区域'], ...(source.districts ?? []).filter((e) => Number(e.count) > 0).map((e) => [e.name, e.name])]
    districtGroup = makeGroup('district', '区域', districts)
    setChildren(filterRegion, makeGroup('category', '类别', categories), districtGroup)
    filtersReady = true
    syncChips()
    updateDistrictVisibility()
    drawButton.disabled = drawing
  }

  function renderCard(item) {
    const metaInfo = categoryMeta(item.category)
    const dish = headlineExtra({ category: item.category, item: item.item, dishes: item.dishes })
    const fb = feedbackTotals(item)
    const metaLine = [item.district || (item.scope === 'brand' ? '品牌店' : '门店'), item.address ? truncate(item.address, 44) : ''].filter(Boolean).join(' · ')
    const href = `/place/${encodeURIComponent(item.id)}${item.primaryRecommendationId ? `?rec=${encodeURIComponent(item.primaryRecommendationId)}` : ''}`
    return h('article', { class: 'rp-card', dataset: { shopId: item.id } },
      h('div', { class: 'rp-card-tags' },
        h('span', { class: 'rp-tag' }, metaInfo.label),
        item.warned ? h('span', { class: 'rp-tag rp-tag--warn' }, icon('alert', 12), '有避雷记录') : null,
        h('span', { class: 'rp-tag rp-tag--soft' }, `${formatNumber(item.recommendationCount)} 条推荐`),
      ),
      h('h3', { class: 'rp-card-name' }, item.name),
      dish ? h('p', { class: 'rp-card-dish' }, dish) : null,
      metaLine ? h('p', { class: 'rp-card-meta' }, icon('mapPin', 13), metaLine) : null,
      item.snippet ? h('p', { class: 'rp-card-snippet' }, truncate(item.snippet, 120)) : null,
      h('p', { class: 'rp-card-stats' }, h('span', {}, icon('thumbsUp', 13), `夯 ${formatNumber(fb.positive)}`)),
      h('div', { class: 'rp-card-actions' }, h('a', { class: 'btn btn-primary rp-card-link', href, onclick: () => close() }, '去这家看看', icon('arrowRight', 15))),
    )
  }

  async function draw() {
    if (!filtersReady || drawing || closed) return
    drawController?.abort()
    const controller = new AbortController()
    drawController = controller
    setBusy(true)
    drawLabel.textContent = '抽选中…'
    setChildren(resultRegion, loadingRow('正在翻菜单…'))
    const startedAt = performance.now()
    try {
      const result = await api.randomItem({ category, district, exclude: lastId }, { signal: controller.signal })
      if (closed || controller.signal.aborted) return
      const remaining = Math.max(0, (prefersReducedMotion() ? 0 : 620) - (performance.now() - startedAt))
      if (remaining > 0) await sleep(remaining)
      if (closed || controller.signal.aborted) return
      if (!result.item) {
        lastId = ''
        setChildren(resultRegion, statusMessage('compass', '这个范围没有可抽的店，换个类别或区域试试。'))
        drawLabel.textContent = '再抽一次'
        return
      }
      lastId = result.item.id
      setChildren(resultRegion, renderCard(result.item))
      drawLabel.textContent = '再抽一次'
    } catch (error) {
      if (closed || isAbortError(error) || controller.signal.aborted) return
      setChildren(resultRegion, statusMessage('alert', error?.message || '抽选失败，请再试一次。'))
      drawLabel.textContent = '再试一次'
    } finally {
      if (drawController === controller) drawController = null
      if (!closed) setBusy(false)
    }
  }

  async function loadMeta() {
    showPlaceholder()
    setChildren(filterRegion, loadingRow('正在准备分类…'))
    drawButton.disabled = true
    metaController = new AbortController()
    try {
      const nextMeta = await api.meta({ signal: metaController.signal })
      if (closed || metaController.signal.aborted) return
      buildFilters(nextMeta)
    } catch (error) {
      if (closed || isAbortError(error) || metaController.signal.aborted) return
      filtersReady = false
      setChildren(filterRegion, statusMessage('alert', '分类没准备好，关掉再开一次试试。'))
      drawButton.disabled = true
    }
  }

  const onRouteAbort = () => close({ immediate: true })
  const onPopstate = () => close({ immediate: true })
  const onKeydown = (event) => {
    if (event.key === 'Escape') { event.preventDefault(); close(); return }
    if (event.key !== 'Tab') return
    const items = focusableElements(dialog)
    if (!items.length) { event.preventDefault(); return }
    const [first, last] = [items[0], items[items.length - 1]]
    if (!dialog.contains(document.activeElement) || (!event.shiftKey && document.activeElement === last)) {
      event.preventDefault(); first.focus()
    } else if (event.shiftKey && document.activeElement === first) {
      event.preventDefault(); last.focus()
    }
  }

  function close({ immediate = false } = {}) {
    if (closed) return
    closed = true
    metaController?.abort()
    drawController?.abort()
    signal?.removeEventListener('abort', onRouteAbort)
    document.removeEventListener('keydown', onKeydown)
    window.removeEventListener('popstate', onPopstate)
    overlay.classList.remove('is-open')
    if (opener?.isConnected) opener.setAttribute('aria-expanded', 'false')
    if (activePicker === instance) activePicker = null
    const finish = () => {
      overlay.remove()
      unlockBody()
      if (!activePicker && opener?.isConnected) opener.focus({ preventScroll: true })
    }
    if (immediate || prefersReducedMotion()) finish()
    else window.setTimeout(finish, 240)
  }

  const instance = { focus: () => closeButton.focus({ preventScroll: true }), close }
  activePicker = instance
  if (opener?.isConnected) opener.setAttribute('aria-expanded', 'true')
  document.body.append(overlay)
  signal?.addEventListener('abort', onRouteAbort, { once: true })
  document.addEventListener('keydown', onKeydown)
  window.addEventListener('popstate', onPopstate)
  showPlaceholder()
  requestAnimationFrame(() => overlay.classList.add('is-open'))
  closeButton.focus({ preventScroll: true })
  if (meta) buildFilters(meta)
  else loadMeta()
}
