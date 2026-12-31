import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, formatNumber } from '../lib/format.js'
import { summarizeDistrictBoard } from '../lib/districtBoard.js'
import { createPickerLauncher, sectionHead } from '../lib/page.js'
import { countRoll } from '../components/countRoll.js'
import { createAutocomplete } from '../components/autocomplete.js'
import { createSearchBox } from '../components/searchBox.js'
import { errorState } from '../components/states.js'

const STAT_LABELS = ['收录店铺', '覆盖区域', '群友贡献人', '避雷提醒']
const QUICK_TERMS = ['潮汕', '自助', '烧烤', '麻辣烫', '火锅']

function mastheadSection(ctx, { onPick } = {}) {
  const stats = h('div', { class: 'home-stats', 'aria-label': '站点实时概览' },
    ...STAT_LABELS.map((label) => h('div', { class: 'home-stat' },
      h('span', { class: 'home-stat-label' }, label),
      h('span', { class: 'home-stat-value' }, '—'),
    )),
  )

  const submitSearch = (raw) => {
    const q = String(raw ?? '').trim()
    ctx.navigate(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore')
  }
  const { form, input } = createSearchBox({
    variant: 'masthead',
    buttonText: '搜一下',
    leadingSize: 19,
    submitSize: 16,
    onSubmit: submitSearch,
  })
  createAutocomplete({
    input,
    host: form,
    signal: ctx.signal,
    ariaLabel: '搜索深圳美食',
    onSelect: (s) => submitSearch(s.value ?? s.label ?? s.name ?? input.value),
  })

  const quickRow = h('div', { class: 'home-quick-row' },
    h('span', { class: 'home-quick-label' }, '热搜'),
    ...QUICK_TERMS.map((term) => h('button', {
      class: 'chip chip--quick',
      type: 'button',
      onclick: () => ctx.navigate(`/explore?q=${encodeURIComponent(term)}`),
    }, term)),
    h('button', {
      class: 'chip chip--quick chip--quick-picker',
      type: 'button',
      'aria-label': '今天吃什么，帮我抽一家',
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      onclick: (event) => onPick?.(event.currentTarget),
    }, icon('sparkle', 13), '今天吃什么'),
    h('a', { class: 'home-warn-link', href: '/warnings' }, icon('alert', 14), h('span', {}, '先避个雷'), icon('arrowRight', 13)),
  )

  const masthead = h('section', { class: 'home-masthead', 'aria-labelledby': 'districts-page-title' },
    h('div', { class: 'home-masthead-top' },
      h('div', { class: 'home-masthead-copy' },
        h('p', { class: 'eyebrow' }, h('span', { class: 'eyebrow-dot' }), '区域分布 · 深圳本地美食库'),
        h('h1', { id: 'districts-page-title', class: 'home-masthead-title' }, '深圳各区美食分布'),
        h('p', { class: 'home-masthead-lead' }, '一眼看清深圳各行政区收录热度与占比；点击任意区域直达检索页，无需登录即可打卡评价。'),
      ),
      stats,
    ),
    h('div', { class: 'home-search-bar' }, form, quickRow),
  )
  return { masthead, stats }
}

function districtBoardSkeleton() {
  return h('div', { class: 'home-loading-board', role: 'status', 'aria-live': 'polite' },
    h('span', { class: 'sr-only' }, '正在加载区域分布…'),
    h('div', { class: 'district-board-grid', 'aria-hidden': 'true' },
      ...Array.from({ length: 10 }, () => h('div', { class: 'district-tile district-tile--skeleton' },
        h('div', { class: 'skeleton-line skeleton-line--short' }),
        h('div', { class: 'skeleton-line skeleton-line--title' }),
        h('div', { class: 'skeleton-line skeleton-line--tiny' }),
      )),
    ),
  )
}

function districtTile(d) {
  const empty = d.count === 0
  return h('a', {
    class: 'district-tile',
    href: `/explore?district=${encodeURIComponent(d.name)}`,
    dataset: { density: d.density, empty: String(empty) },
  },
  h('div', { class: 'district-tile-top' },
    h('span', { class: 'district-tile-name' }, d.name),
    d.isTop
      ? h('span', { class: 'district-tile-badge' }, '最热')
      : h('span', { class: 'district-tile-share' }, empty ? '待补充' : `占 ${d.share}%`),
  ),
  h('div', { class: 'district-tile-metric' },
    empty
      ? h('span', { class: 'district-tile-empty' }, '暂无收录')
      : h('span', { class: 'district-tile-count' }, h('strong', {}, formatNumber(d.count)), h('small', {}, '家')),
    d.isTop ? h('span', { class: 'district-tile-sub' }, `占 ${d.share}%`) : null,
  ),
  h('div', { class: 'district-tile-bar', 'aria-hidden': 'true' },
    h('span', { class: 'district-tile-fill', style: { '--bar': `${d.ratio}%` } }),
  ))
}

function districtBoardSection(meta) {
  const board = summarizeDistrictBoard(meta.districts)
  const actions = h('div', { class: 'district-board-actions' },
    h('a', { class: 'text-link', href: '/explore?category=food' }, '全部美食', icon('arrowRight', 14)),
    h('a', { class: 'text-link text-link--muted', href: '/explore' }, '全部检索', icon('arrowRight', 14)),
  )
  return h('section', { class: 'home-section district-board', 'aria-labelledby': 'districts-board-title' },
    sectionHead({
      id: 'districts-board-title',
      title: '按区域逛',
      description: board.totalUrbanPlaces > 0
        ? `深圳 ${formatNumber(board.coveredUrbanCount)} 个行政区共收录 ${formatNumber(board.totalUrbanPlaces)} 家美食店；点击任意区域直接筛选。`
        : '点击任意区域查看收录记录。',
      action: actions,
    }),
    h('div', { class: 'district-board-grid' }, ...board.urban.map(districtTile)),
    board.extended.length
      ? h('div', { class: 'district-extended' },
        h('span', { class: 'district-extended-label' }, '周边与合作区'),
        h('div', { class: 'district-extra-grid' },
          ...board.extended.map((d) => h('a', {
            class: 'district-extra-card',
            href: `/explore?district=${encodeURIComponent(d.name)}`,
            dataset: { empty: String(d.count === 0) },
          },
          h('span', { class: 'district-extra-main' },
            h('strong', { class: 'district-extra-name' }, d.name),
            h('span', { class: 'district-extra-note' }, d.note),
          ),
          h('span', { class: 'district-extra-right' },
            h('span', { class: 'district-extra-count' }, d.count === 0 ? '暂无收录' : `${formatNumber(d.count)} 家`),
            icon('arrowRight', 14, 'district-extra-arrow'),
          ))),
        ),
      )
      : null,
  )
}

function nonDistrictCategorySection(meta) {
  const categories = (meta.categories ?? []).filter((c) => c.key !== 'food')
  if (!categories.length) return null
  return h('section', { class: 'home-section home-section--compact', 'aria-labelledby': 'non-district-categories-title' },
    sectionHead({
      id: 'non-district-categories-title',
      title: '不按区分区的板块',
      description: '饮品甜品、零食饮料与休闲娱乐，按品牌或品类直接逛。',
    }),
    h('div', { class: 'category-strip' },
      ...categories.map((category) => {
        const info = CATEGORY_META[category.key] ?? CATEGORY_META.food
        return h('a', {
          class: 'category-strip-card',
          href: `/explore?category=${encodeURIComponent(category.key)}`,
          dataset: { category: category.key },
        },
        h('span', { class: 'category-icon' }, icon(info.icon, 24)),
        h('span', { class: 'category-strip-body' },
          h('span', { class: 'category-strip-head' },
            h('strong', { class: 'category-strip-name' }, info.label),
            h('span', { class: 'category-count' }, `${formatNumber(category.count)} 家`),
          ),
          h('span', { class: 'category-desc' }, category.description || info.description),
        ),
        h('span', { class: 'category-strip-arrow' }, icon('arrowRight', 15)),
        )
      }),
    ),
  )
}

export function render(container, ctx) {
  let loadedMeta = null
  const openPicker = createPickerLauncher(() => loadedMeta, ctx.signal)
  const pageRoot = h('div', { class: 'page container page--districts' })
  const { masthead, stats: mastheadStats } = mastheadSection(ctx, { onPick: openPicker })
  const content = h('div', { class: 'districts-content' }, districtBoardSkeleton())
  pageRoot.append(masthead, content)
  container.append(pageRoot)

  const load = async () => {
    setChildren(content, districtBoardSkeleton())
    try {
      const [meta, stats] = await Promise.all([
        api.meta({ signal: ctx.signal }),
        api.stats({ signal: ctx.signal }),
      ])
      if (ctx.signal.aborted) return
      loadedMeta = meta
      const board = summarizeDistrictBoard(meta.districts)
      const values = [
        [STAT_LABELS[0], stats.totals.places, '家'],
        [STAT_LABELS[1], board.coveredUrbanCount, '区'],
        [STAT_LABELS[2], stats.totals.contributors, '位'],
        [STAT_LABELS[3], stats.totals.warnings, '条'],
      ]
      setChildren(mastheadStats, ...values.map(([label, value, unit]) => h('div', { class: 'home-stat' },
        h('span', { class: 'home-stat-label' }, label),
        h('span', { class: 'home-stat-value' }, countRoll(value), h('small', {}, unit)),
      )))
      setChildren(content, ...[districtBoardSection(meta), nonDistrictCategorySection(meta)].filter(Boolean))
      ctx.setTitle('区域分布 · 深圳焚诀')
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(content, errorState({
        title: '区域分布暂时没能加载出来',
        description: error?.message || '请稍后重试。',
        onRetry: () => { load() },
      }))
      ctx.markReady?.()
    }
  }

  load()
}
