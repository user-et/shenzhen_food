import { api } from '../api.js'
import { h, isAbortError, prefersReducedMotion, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_KEYS, CATEGORY_META, formatNumber } from '../lib/format.js'
import { buildExploreQuery, parseExploreSearch } from '../lib/exploreState.js'
import { placeCard } from '../components/placeCard.js'
import { createPager } from '../components/pager.js'
import { createSegmented } from '../components/segmented.js'
import { createViewToggle } from '../components/viewToggle.js'
import { createAutocomplete } from '../components/autocomplete.js'
import { emptyState, errorState, skeletonCards } from '../components/states.js'

const PAGE_SIZE = 24

export function render(container, ctx) {
  const state = parseExploreSearch(ctx.search)
  const pageRoot = h('div', { class: 'page container page--explore' })
  container.append(pageRoot)

  const media = window.matchMedia('(max-width: 720px)')
  const effectiveView = () => (media.matches ? 'list' : state.view)

  const pageHead = h('header', { class: 'subpage-head' },
    h('p', { class: 'eyebrow' }, '美食检索'),
    h('h1', {}, '找一家今天想吃的'),
    h('p', { class: 'page-lead' }, '搜店名、菜名、地址或推荐人；按区域、板块和互动数据筛选。数据来自群友共创快照。'),
  )

  const input = h('input', {
    type: 'search',
    name: 'q',
    value: state.q,
    placeholder: '搜店名、菜名、地址，比如「潮汕牛肉」',
    'aria-label': '搜索深圳美食',
    enterkeyhint: 'search',
    autocomplete: 'off',
    spellcheck: 'false',
  })
  const searchForm = h('form', { class: 'search-box search-box--toolbar', role: 'search', onsubmit: (event) => {
    event.preventDefault()
    const q = input.value.trim()
    if (q === state.q) return
    state.q = q
    state.page = 1
    updateUrl()
    fetchItems({ scroll: true })
  } },
  h('div', { class: 'search-field' },
    icon('search', 18, 'search-leading'),
    input,
    h('button', { class: 'search-submit', type: 'submit' }, icon('search', 16), h('span', {}, '搜索')),
  ))
  createAutocomplete({
    input,
    host: searchForm,
    signal: ctx.signal,
    ariaLabel: '搜索深圳美食',
  })

  const segmentOptions = [
    { value: 'all', label: '全部' },
    ...CATEGORY_KEYS.map((key) => ({ value: key, label: CATEGORY_META[key].short })),
  ]
  const segmented = createSegmented({
    options: segmentOptions,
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

  const sortSelect = h('select', { class: 'select', 'aria-label': '排序方式' },
    h('option', { value: 'default' }, '默认排序'),
    h('option', { value: 'praise' }, '夯最多'),
    h('option', { value: 'feedback' }, '反馈最多'),
    h('option', { value: 'name' }, '按名称'),
  )
  sortSelect.value = state.sort
  sortSelect.addEventListener('change', () => {
    state.sort = sortSelect.value
    state.page = 1
    updateUrl()
    fetchItems()
  }, { signal: ctx.signal })

  const viewToggle = createViewToggle({
    value: state.view,
    onChange: (value) => {
      state.view = value
      updateUrl()
      applyView()
    },
  })

  const districtChipRow = h('div', { class: 'chip-row', role: 'group', 'aria-label': '区域筛选' })
  const districtFilter = h('div', { class: 'filter-block' },
    h('span', { class: 'filter-label' }, '区域'),
    districtChipRow,
  )

  const resultsRegion = h('div', { class: 'results-region' })

  const controls = h('div', { class: 'explore-controls' },
    h('div', { class: 'explore-control-row' },
      h('div', { class: 'segmented-wrap' }, segmented.element),
      h('div', { class: 'explore-actions' },
        h('label', { class: 'select-field' },
          h('span', { class: 'filter-label' }, '排序'),
          sortSelect,
        ),
        viewToggle.element,
      ),
    ),
    districtFilter,
  )

  pageRoot.append(pageHead, searchForm, controls, resultsRegion)
  updateDistrictVisibility()

  let meta = null
  let lastResult = null
  let hasRendered = false
  let listController = null
  let requestSeq = 0
  let skeletonTimer

  function urlForState() {
    const query = buildExploreQuery(state)
    return query ? `/explore?${query}` : '/explore'
  }

  function updateUrl(options) {
    ctx.syncUrl(urlForState(), options)
  }

  function scheduleSkeleton() {
    if (hasRendered) return
    clearTimeout(skeletonTimer)
    skeletonTimer = window.setTimeout(() => {
      if (ctx.signal.aborted || hasRendered) return
      setChildren(resultsRegion, skeletonCards({ count: 6, list: effectiveView() === 'list' }))
    }, 160)
  }

  function updateDistrictVisibility() {
    districtFilter.hidden = !(state.category === 'all' || state.category === 'food')
  }

  function syncDistrictChips() {
    for (const chip of districtChipRow.querySelectorAll('[data-district]')) {
      const value = chip.dataset.district
      const active = value === state.district
      chip.classList.toggle('is-active', active)
      chip.setAttribute('aria-pressed', String(active))
    }
  }

  function renderDistrictChips() {
    if (!meta) return
    const chips = [
      h('button', {
        class: 'chip chip--filter',
        type: 'button',
        'aria-pressed': String(state.district === ''),
        dataset: { district: '' },
        onclick: () => chooseDistrict(''),
      }, '全部区域'),
      ...(meta.districts ?? []).map((district) => h('button', {
        class: 'chip chip--filter',
        type: 'button',
        'aria-pressed': String(state.district === district.name),
        dataset: { district: district.name },
        onclick: () => chooseDistrict(district.name),
      }, district.name, h('span', { class: 'chip-count' }, formatNumber(district.count)))),
    ]
    setChildren(districtChipRow, ...chips)
    syncDistrictChips()
  }

  function chooseDistrict(name) {
    if (state.district === name) {
      if (name === '') return
      state.district = ''
    } else {
      state.district = name
    }
    state.page = 1
    syncDistrictChips()
    updateUrl()
    fetchItems()
  }

  function buildEmptyDescription() {
    const pieces = []
    if (state.q) pieces.push(`搜索「${state.q}」`)
    if (state.category !== 'all') pieces.push(CATEGORY_META[state.category]?.label ?? state.category)
    if (state.district) pieces.push(state.district)
    return pieces.length
      ? `当前条件：${pieces.join(' · ')}。没有匹配到记录，换个关键词或放宽筛选试试。`
      : '这个条件下暂时没有记录。'
  }

  function resetFilters() {
    state.q = ''
    state.category = 'all'
    state.district = ''
    state.sort = 'default'
    state.page = 1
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
      setChildren(resultsRegion, emptyState({
        iconName: 'search',
        title: '没找到匹配的店',
        description: buildEmptyDescription(),
        actionLabel: '清空条件',
        onAction: resetFilters,
      }))
      return
    }

    const summary = h('div', { class: 'results-summary', role: 'status', 'aria-live': 'polite' },
      h('span', {}, h('strong', {}, formatNumber(result.total)), ' 家店铺'),
      h('span', { class: 'results-page-indicator' }, `第 ${result.page} / ${result.totalPages} 页`),
    )
    const grid = h('div', { class: `place-grid${effectiveView() === 'list' ? ' is-list' : ''}` },
      ...result.items.map((item) => placeCard(item)),
    )
    const pager = createPager({
      page: result.page,
      totalPages: result.totalPages,
      onChange: (nextPage) => {
        state.page = nextPage
        updateUrl()
        fetchItems({ scroll: true })
      },
    })
    setChildren(resultsRegion, summary, grid, pager)
  }

  function applyView() {
    const grid = resultsRegion.querySelector('.place-grid')
    if (!grid) return
    grid.classList.toggle('is-list', effectiveView() === 'list')
    if (!prefersReducedMotion() && typeof grid.animate === 'function') {
      grid.animate([
        { opacity: 0.35, transform: 'scale(.985)' },
        { opacity: 1, transform: 'scale(1)' },
      ], { duration: 200, easing: 'cubic-bezier(.2,.8,.25,1)' })
    }
  }

  function nextListController() {
    listController?.abort()
    const controller = new AbortController()
    listController = controller
    if (ctx.signal.aborted) controller.abort()
    else ctx.signal.addEventListener('abort', () => controller.abort(), { once: true })
    return controller
  }

  async function fetchItems({ initial = false, scroll = false } = {}) {
    const controller = nextListController()
    const seq = ++requestSeq
    if (!initial && hasRendered) {
      resultsRegion.classList.add('is-loading')
      resultsRegion.setAttribute('aria-busy', 'true')
    }
    try {
      const result = await api.items({
        q: state.q,
        category: state.category,
        district: state.district,
        sort: state.sort,
        page: state.page,
        pageSize: PAGE_SIZE,
      }, { signal: controller.signal })
      if (controller.signal.aborted || seq !== requestSeq) return
      clearTimeout(skeletonTimer)
      resultsRegion.classList.remove('is-loading')
      resultsRegion.removeAttribute('aria-busy')
      if (result.page !== state.page) {
        state.page = result.page
        updateUrl({ replace: true })
      }
      lastResult = result
      hasRendered = true
      renderResults(result)
      if (scroll) scrollToResults()
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted || seq !== requestSeq) return
      clearTimeout(skeletonTimer)
      resultsRegion.classList.remove('is-loading')
      resultsRegion.removeAttribute('aria-busy')
      setChildren(resultsRegion, errorState({
        title: '检索结果加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => fetchItems({ initial: !hasRendered }),
      }))
    }
  }

  function scrollToResults() {
    if (prefersReducedMotion()) {
      resultsRegion.scrollIntoView({ block: 'start' })
      return
    }
    resultsRegion.scrollIntoView({ block: 'start', behavior: 'smooth' })
  }

  async function init() {
    try {
      const nextMeta = await api.meta({ signal: ctx.signal })
      if (ctx.signal.aborted) return
      meta = nextMeta
      renderDistrictChips()
      updateDistrictVisibility()
      await fetchItems({ initial: !hasRendered })
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      clearTimeout(skeletonTimer)
      setChildren(resultsRegion, errorState({
        title: '筛选与结果加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => init(),
      }))
    }
  }

  media.addEventListener('change', applyView, { signal: ctx.signal })

  // Normalize unknown/invalid URL values once, without adding a history entry.
  if (urlForState() !== `${ctx.pathname}${ctx.search}`) updateUrl({ replace: true })

  scheduleSkeleton()
  init()
}
