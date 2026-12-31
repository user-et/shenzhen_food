import { api } from '../api.js'
import { createRequestScope, h, isAbortError, prefersReducedMotion, scrollIntoViewSmooth, setChildren } from '../lib/dom.js'
import { CATEGORY_META, formatNumber } from '../lib/format.js'
import { buildExploreQuery, parseExploreSearch } from '../lib/exploreState.js'
import { subpageHead } from '../lib/page.js'
import { placeCard } from '../components/placeCard.js'
import { createSegmented } from '../components/segmented.js'
import { createViewToggle } from '../components/viewToggle.js'
import { createPager } from '../components/pager.js'
import { createAutocomplete } from '../components/autocomplete.js'
import { createSearchBox } from '../components/searchBox.js'
import { skeletonCards, emptyState, errorState } from '../components/states.js'

const CATEGORY_KEYS = Object.keys(CATEGORY_META)
const PAGE_SIZE = 24
const SORT_OPTIONS = [
  ['default', '默认排序'],
  ['praise', '夯最多'],
  ['likes', '点赞最多'],
  ['feedback', '反馈最多'],
  ['criticism', '拉最多'],
  ['name', '按名称'],
]

export function render(container, ctx) {
  const state = parseExploreSearch(ctx.search)
  const media = window.matchMedia('(max-width: 720px)')
  const effectiveView = () => (media.matches ? 'list' : state.view)

  const pageRoot = h('div', { class: 'page container page--explore' })
  container.append(pageRoot)

  const applySearch = (raw, { scroll = true } = {}) => {
    const q = String(raw ?? '').trim()
    if (q === state.q) return
    state.q = q
    state.page = 1
    updateUrl()
    fetchItems({ scroll })
  }

  const { form: searchForm, input } = createSearchBox({
    variant: 'toolbar',
    value: state.q,
    placeholder: '搜店名、菜名、地址或推荐人',
    onSubmit: (value) => applySearch(value, { scroll: true }),
    onClear: () => { if (state.q !== '') applySearch('', { scroll: false }) },
    signal: ctx.signal,
  })
  createAutocomplete({
    input,
    host: searchForm,
    signal: ctx.signal,
    ariaLabel: '搜索深圳美食',
    onSelect: (s) => applySearch(s.value ?? s.label ?? s.name ?? input.value, { scroll: true }),
  })

  const segmented = createSegmented({
    options: [{ value: 'all', label: '全部' }, ...CATEGORY_KEYS.map((key) => ({ value: key, label: CATEGORY_META[key].short }))],
    value: state.category,
    ariaLabel: '内容分类',
    signal: ctx.signal,
    onChange: (value) => {
      state.category = value
      state.page = 1
      if (value !== 'all' && value !== 'food') state.district = ''
      updateDistrictVisibility()
      syncDistrictChips()
      updateUrl()
      fetchItems()
    },
  })

  const sortSelect = h('select', { class: 'select', 'aria-label': '排序方式', value: state.sort },
    ...SORT_OPTIONS.map(([value, label]) => h('option', { value }, label)),
  )
  sortSelect.addEventListener('change', () => {
    state.sort = sortSelect.value
    state.page = 1
    updateUrl()
    fetchItems()
  }, { signal: ctx.signal })

  const viewToggle = createViewToggle({
    value: state.view,
    onChange: (value) => { state.view = value; updateUrl(); applyView() },
  })

  const districtChipRow = h('div', { class: 'chip-row', role: 'group', 'aria-label': '区域筛选' })
  const districtFilter = h('div', { class: 'filter-block' }, h('span', { class: 'filter-label' }, '区域'), districtChipRow)
  const resultsRegion = h('div', { class: 'results-region' })

  const controls = h('div', { class: 'explore-controls' },
    h('div', { class: 'explore-control-row' },
      h('div', { class: 'segmented-wrap' }, segmented.element),
      h('div', { class: 'explore-actions' },
        h('label', { class: 'select-field' }, h('span', { class: 'filter-label' }, '排序'), sortSelect),
        viewToggle.element,
      ),
    ),
    districtFilter,
  )

  pageRoot.append(subpageHead('美食检索', '找一家靠谱的店'), searchForm, controls, resultsRegion)
  updateDistrictVisibility()

  let meta = null
  let hasRendered = false
  let skeletonTimer
  const requests = createRequestScope(ctx.signal, () => clearTimeout(skeletonTimer))

  const urlForState = () => {
    const query = buildExploreQuery(state)
    return query ? `/explore?${query}` : '/explore'
  }
  const updateUrl = (options) => ctx.syncUrl(urlForState(), options)

  function updateDistrictVisibility() {
    districtFilter.hidden = !(state.category === 'all' || state.category === 'food')
  }

  function syncDistrictChips() {
    for (const chip of districtChipRow.querySelectorAll('[data-district]')) {
      const active = chip.dataset.district === state.district
      chip.classList.toggle('is-active', active)
      chip.setAttribute('aria-pressed', String(active))
    }
  }

  function renderDistrictChips() {
    if (!meta) return
    const makeChip = (value, ...children) => h('button', {
      class: 'chip chip--filter',
      type: 'button',
      'aria-pressed': String(state.district === value),
      dataset: { district: value },
      onclick: () => chooseDistrict(value),
    }, ...children)
    setChildren(districtChipRow,
      makeChip('', '全部区域'),
      ...(meta.districts ?? []).map((d) => makeChip(d.name, d.name, h('span', { class: 'chip-count' }, formatNumber(d.count)))),
    )
    syncDistrictChips()
  }

  function chooseDistrict(name) {
    if (state.district === name) {
      if (!name) return
      state.district = ''
    } else {
      state.district = name
    }
    state.page = 1
    syncDistrictChips()
    updateUrl()
    fetchItems()
  }

  function resetFilters() {
    Object.assign(state, { q: '', category: 'all', district: '', sort: 'default', page: 1 })
    input.value = ''
    sortSelect.value = 'default'
    segmented.setValue('all', { silent: true })
    updateDistrictVisibility()
    syncDistrictChips()
    updateUrl()
    input.focus({ preventScroll: true })
    fetchItems()
  }

  function renderResults(result) {
    if (result.total === 0) {
      const pieces = [
        state.q && `搜索「${state.q}」`,
        state.category !== 'all' && (CATEGORY_META[state.category]?.label ?? state.category),
        state.district,
      ].filter(Boolean)
      setChildren(resultsRegion, emptyState({
        iconName: 'search',
        title: '没找到匹配的店',
        description: pieces.length ? `当前条件：${pieces.join(' · ')}。没有匹配到记录，换个关键词或放宽筛选试试。` : '这个条件下暂时没有记录。',
        actionLabel: '清空条件',
        onAction: resetFilters,
      }))
      return
    }
    setChildren(resultsRegion,
      h('div', { class: 'results-summary', role: 'status', 'aria-live': 'polite' },
        h('span', {}, h('strong', {}, formatNumber(result.total)), ' 家店铺'),
        h('span', { class: 'results-page-indicator' }, `第 ${result.page} / ${result.totalPages} 页`),
      ),
      h('div', { class: `place-grid${effectiveView() === 'list' ? ' is-list' : ''}` },
        ...result.items.map((item) => placeCard(item, { query: state.q })),
      ),
      createPager({
        page: result.page,
        totalPages: result.totalPages,
        onChange: (nextPage) => { state.page = nextPage; updateUrl(); fetchItems({ scroll: true }) },
      }),
    )
  }

  function applyView() {
    const grid = resultsRegion.querySelector('.place-grid')
    if (!grid) return
    grid.classList.toggle('is-list', effectiveView() === 'list')
    if (!prefersReducedMotion() && typeof grid.animate === 'function') {
      grid.animate([{ opacity: 0.35, transform: 'scale(.985)' }, { opacity: 1, transform: 'scale(1)' }], {
        duration: 200,
        easing: 'cubic-bezier(.2,.8,.25,1)',
      })
    }
  }

  async function fetchItems({ initial = false, scroll = false } = {}) {
    const req = requests.next()
    if (!initial && hasRendered) {
      resultsRegion.classList.add('is-loading')
      resultsRegion.setAttribute('aria-busy', 'true')
    }
    try {
      const result = await api.items({
        q: state.q, category: state.category, district: state.district, sort: state.sort, page: state.page, pageSize: PAGE_SIZE,
      }, { signal: req.signal })
      if (!req.isCurrent()) return
      clearTimeout(skeletonTimer)
      resultsRegion.classList.remove('is-loading')
      resultsRegion.removeAttribute('aria-busy')
      if (result.page !== state.page) {
        state.page = result.page
        updateUrl({ replace: true })
      }
      hasRendered = true
      renderResults(result)
      ctx.markReady?.()
      if (scroll) scrollIntoViewSmooth(resultsRegion)
    } catch (error) {
      if (isAbortError(error) || !req.isCurrent()) return
      clearTimeout(skeletonTimer)
      resultsRegion.classList.remove('is-loading')
      resultsRegion.removeAttribute('aria-busy')
      setChildren(resultsRegion, errorState({
        title: '检索结果加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => { if (!meta) loadMeta(); fetchItems({ initial: !hasRendered }) },
      }))
      ctx.markReady?.()
    } finally {
      req.done()
    }
  }

  async function loadMeta() {
    try {
      const nextMeta = await api.meta({ signal: ctx.signal })
      if (ctx.signal.aborted) return
      meta = nextMeta
      const validDistricts = new Set((meta.districts ?? []).map((entry) => entry.name))
      const districtDropped = Boolean(state.district && validDistricts.size > 0 && !validDistricts.has(state.district))
      if (districtDropped) { state.district = ''; state.page = 1 }
      renderDistrictChips()
      updateDistrictVisibility()
      if (districtDropped) {
        updateUrl({ replace: true })
        fetchItems({ initial: !hasRendered })
      }
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
    }
  }

  media.addEventListener('change', applyView, { signal: ctx.signal })
  if (urlForState() !== `${ctx.pathname}${ctx.search}`) updateUrl({ replace: true })
  skeletonTimer = window.setTimeout(() => {
    if (!ctx.signal.aborted && !hasRendered) {
      setChildren(resultsRegion, skeletonCards({ count: 6, list: effectiveView() === 'list' }))
    }
  }, 160)
  loadMeta()
  fetchItems({ initial: true })
}
