import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, formatNumber, truncate } from '../lib/format.js'
import { coveredUrbanDistrictCount, createPickerLauncher, sectionHead } from '../lib/page.js'
import { placeCard } from '../components/placeCard.js'
import { countRoll } from '../components/countRoll.js'
import { createAutocomplete } from '../components/autocomplete.js'
import { createSearchBox } from '../components/searchBox.js'
import { skeletonCards, errorState } from '../components/states.js'

const STAT_LABELS = ['收录店铺', '覆盖区域', '群友贡献人', '避雷提醒']
const QUICK_TERMS = ['潮汕', '自助', '烧烤', '麻辣烫', '火锅']

function heroSection(ctx, { onPick } = {}) {
  const stats = h('div', { class: 'hero-stats' },
    ...STAT_LABELS.map((label) => h('div', { class: 'hero-stat' },
      h('span', { class: 'hero-stat-label' }, label),
      h('span', { class: 'hero-stat-value' }, '—'),
    )),
  )

  const submitSearch = (raw) => {
    const q = String(raw ?? '').trim()
    ctx.navigate(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore')
  }
  const { form, input } = createSearchBox({
    variant: 'hero',
    buttonText: '搜一下',
    leadingSize: 20,
    submitSize: 17,
    onSubmit: submitSearch,
  })
  createAutocomplete({
    input,
    host: form,
    signal: ctx.signal,
    ariaLabel: '搜索深圳美食',
    onSelect: (s) => submitSearch(s.value ?? s.label ?? s.name ?? input.value),
  })

  const quickChips = h('div', { class: 'hero-chips' },
    ...QUICK_TERMS.map((term) => h('button', {
      class: 'chip chip--ghost',
      type: 'button',
      onclick: () => ctx.navigate(`/explore?q=${encodeURIComponent(term)}`),
    }, term)),
    h('button', {
      class: 'chip chip--ghost hero-pick-button',
      type: 'button',
      'aria-label': '今天吃什么，帮我抽一家',
      'aria-haspopup': 'dialog',
      'aria-expanded': 'false',
      onclick: (event) => onPick?.(event.currentTarget),
    }, icon('sparkle', 14), '今天吃什么'),
    h('a', { class: 'hero-more', href: '/warnings' }, h('span', {}, '先避个雷'), icon('arrowRight', 14)),
  )

  const hero = h('section', { class: 'home-hero', 'aria-labelledby': 'home-title' },
    h('div', { class: 'hero-inner container' },
      h('div', { class: 'hero-copy' },
        h('p', { class: 'eyebrow eyebrow--light' }, h('span', { class: 'eyebrow-dot' }), '群友共创 · 深圳本地美食库'),
        h('h1', { id: 'home-title', class: 'hero-title' }, '深圳好吃的，', h('br'), '群友先替你试过了。'),
        h('p', { class: 'hero-lead' }, '从一个不断更新的腾讯文档里，整理出深圳各区的小店、自助、烧烤、饮品和避雷清单。搜店名、菜名、地址，或者按区域慢慢逛。'),
        form,
        quickChips,
        stats,
      ),
      h('div', { class: 'hero-art' },
        h('span', { class: 'hero-orbit hero-orbit--one', 'aria-hidden': 'true' }),
        h('span', { class: 'hero-orbit hero-orbit--two', 'aria-hidden': 'true' }),
        h('button', {
          class: 'hero-disc',
          type: 'button',
          'aria-label': '今天吃什么，按类别和区域帮我抽一家店',
          'aria-haspopup': 'dialog',
          'aria-expanded': 'false',
          onclick: (event) => onPick?.(event.currentTarget),
        },
          icon('bowl', 128),
          h('span', { class: 'hero-disc-kicker' }, '深圳 · 焚诀'),
          h('span', { class: 'hero-disc-label' }, '群友共创'),
          h('span', { class: 'hero-disc-action' }, icon('sparkle', 14), '今天吃什么'),
        ),
        ...[['a', '潮汕牛肉'], ['b', '自助放题'], ['c', '干饭省钱'], ['d', '黑榜避雷']]
          .map(([k, text]) => h('span', { class: `hero-tag hero-tag--${k}`, 'aria-hidden': 'true' }, text)),
      ),
    ),
  )
  return { hero, stats }
}

function districtSection(meta) {
  const actions = h('div', { class: 'district-board-actions' },
    h('a', { class: 'text-link', href: '/districts' }, '进入区域分布', icon('arrowRight', 14)),
    h('a', { class: 'text-link text-link--muted', href: '/explore' }, '浏览全部', icon('arrowRight', 14)),
  )
  return h('section', { class: 'home-section', 'aria-labelledby': 'districts-title' },
    sectionHead({ id: 'districts-title', title: '按区域逛', description: '从福田到深汕，每个区收录了多少家好店，一眼看清。', action: actions }),
    h('div', { class: 'district-grid' },
      ...(meta.districts ?? []).map((d, i) => h('a', {
        class: 'district-card',
        href: `/explore?district=${encodeURIComponent(d.name)}`,
        dataset: { empty: d.count === 0 ? 'true' : 'false' },
      },
      h('span', { class: 'district-index' }, String(i + 1).padStart(2, '0')),
      h('span', { class: 'district-name' }, d.name),
      h('span', { class: 'district-count' }, d.count === 0 ? '暂无收录' : `${formatNumber(d.count)} 家`),
      )),
    ),
  )
}

function categorySection(meta) {
  return h('section', { class: 'home-section', 'aria-labelledby': 'categories-title' },
    sectionHead({ id: 'categories-title', title: '想吃什么', description: '不只有正餐：饮品甜品、零食饮料、休闲娱乐也都在这份快照里。' }),
    h('div', { class: 'category-grid' },
      ...(meta.categories ?? []).map((category) => {
        const info = CATEGORY_META[category.key] ?? CATEGORY_META.food
        return h('a', {
          class: 'category-card',
          href: `/explore?category=${encodeURIComponent(category.key)}`,
          dataset: { category: category.key },
        },
        h('span', { class: 'category-icon' }, icon(info.icon, 30)),
        h('span', { class: 'category-name' }, info.label),
        h('span', { class: 'category-count' }, `${formatNumber(category.count)} 家店`),
        h('span', { class: 'category-desc' }, category.description || info.description),
        h('span', { class: 'category-arrow' }, icon('arrowRight', 16)),
        )
      }),
    ),
  )
}

function popularSection(stats) {
  const items = (stats.topLiked ?? []).slice(0, 6)
  if (!items.length) return null
  return h('section', { class: 'home-section', 'aria-labelledby': 'popular-title' },
    sectionHead({
      id: 'popular-title',
      title: '群友人气',
      description: '夯、拉和反馈最多的店铺。评论和打卡都来自真实群友。',
      action: h('a', { class: 'text-link', href: '/explore?sort=praise' }, '看看榜单', icon('arrowRight', 14)),
    }),
    h('div', { class: 'place-grid' }, ...items.map((item) => placeCard(item))),
  )
}

function splitSection({ tips, warnings }) {
  return h('section', { class: 'home-section split-section' },
    h('div', { class: 'split-column' },
      sectionHead({
        title: '干饭省钱',
        description: '吃饭前先搜一圈，能省一点是一点。',
        action: h('a', { class: 'text-link', href: '/tips' }, '全部攻略', icon('arrowRight', 14)),
      }),
      h('div', { class: 'mini-list' }, ...tips.map((tip) => h('a', { class: 'mini-card mini-tip', href: '/tips' },
        h('span', { class: 'mini-kicker' }, tip.method || '省钱'),
        h('strong', { class: 'mini-title' }, tip.name),
        h('span', { class: 'mini-text' }, truncate(tip.description, 74)),
        h('span', { class: 'mini-icon' }, icon('wallet', 18)),
      ))),
    ),
    h('div', { class: 'split-column split-column--warn' },
      sectionHead({
        title: '先避个雷',
        description: '不吹不黑，这些是群友踩过的坑。',
        action: h('a', { class: 'text-link', href: '/warnings' }, '完整避雷榜', icon('arrowRight', 14)),
      }),
      h('div', { class: 'mini-list' }, ...warnings.map((group) => {
        const reports = group.reports ?? []
        const latest = reports.find((r) => r.feedback) ?? reports[0]
        return h('a', { class: 'mini-card mini-warning', href: '/warnings' },
          h('span', { class: 'mini-kicker' }, `避雷 · ${group.reportCount} 条记录`),
          h('strong', { class: 'mini-title' }, group.name),
          h('span', { class: 'mini-text' }, truncate(latest?.feedback || latest?.extra || latest?.avoidDishes || '群友提醒：这家不建议盲冲', 78)),
          h('span', { class: 'mini-icon' }, icon('alert', 18)),
        )
      })),
    ),
  )
}

function renderHomeContent({ meta, stats, tips, warnings }) {
  const groups = (warnings.groups ?? []).slice().sort((a, b) => b.reportCount - a.reportCount)
  const interesting = groups.filter((g) => (g.reports ?? []).some((r) => r.feedback)).slice(0, 3)
  return [
    districtSection(meta),
    categorySection(meta),
    popularSection(stats),
    splitSection({ tips: (tips.tips ?? []).slice(0, 3), warnings: interesting.length ? interesting : groups.slice(0, 3) }),
  ].filter(Boolean)
}

function fillHeroStats(statsEl, stats, meta) {
  const values = [
    [STAT_LABELS[0], stats.totals.places, '家'],
    [STAT_LABELS[1], coveredUrbanDistrictCount(meta.districts), '区'],
    [STAT_LABELS[2], stats.totals.contributors, '位'],
    [STAT_LABELS[3], stats.totals.warnings, '条'],
  ]
  setChildren(statsEl, ...values.map(([label, value, unit]) => h('div', { class: 'hero-stat' },
    h('span', { class: 'hero-stat-label' }, label),
    h('span', { class: 'hero-stat-value' }, countRoll(value), h('small', {}, unit)),
  )))
}

export function render(container, ctx) {
  let pickerMeta = null
  const openPicker = createPickerLauncher(() => pickerMeta, ctx.signal)
  const { hero, stats: heroStats } = heroSection(ctx, { onPick: openPicker })
  const content = h('div', { class: 'home-content container' },
    h('div', { class: 'home-loading' }, skeletonCards({ count: 6 })),
  )
  container.append(hero, content)

  const load = async () => {
    setChildren(content, h('div', { class: 'home-loading' }, skeletonCards({ count: 6 })))
    try {
      let bundle
      try {
        bundle = await api.bootstrap({ signal: ctx.signal })
      } catch (error) {
        if (isAbortError(error) || ctx.signal.aborted) return
        if (error?.status !== 404) throw error
        const [meta, stats, tips, warnings] = await Promise.all([
          api.meta({ signal: ctx.signal }),
          api.stats({ signal: ctx.signal }),
          api.tips({ signal: ctx.signal }),
          api.warnings('', { signal: ctx.signal }),
        ])
        bundle = { meta, stats, tips, warnings }
      }
      if (ctx.signal.aborted) return
      const { meta, stats, tips, warnings } = bundle
      pickerMeta = meta
      fillHeroStats(heroStats, stats, meta)
      setChildren(content, ...renderHomeContent({ meta, stats, tips, warnings }))
      ctx.setTitle('深圳焚诀 · 深圳本地美食检索')
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(content, errorState({
        title: '内容暂时没能端上来',
        description: error?.message || '请稍后重试。',
        onRetry: () => { load() },
      }))
      ctx.markReady?.()
    }
  }

  load()
}
