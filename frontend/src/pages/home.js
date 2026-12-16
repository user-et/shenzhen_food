import { api } from '../api.js'
import { h, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, formatNumber, truncate } from '../lib/format.js'
import { placeCard } from '../components/placeCard.js'
import { countRoll } from '../components/countRoll.js'
import { createAutocomplete } from '../components/autocomplete.js'
import { skeletonCards, errorState } from '../components/states.js'

function statPlaceholder(label) {
  return h('div', { class: 'hero-stat' },
    h('span', { class: 'hero-stat-label' }, label),
    h('span', { class: 'hero-stat-value' }, '—'),
  )
}

function heroSection(ctx) {
  const stats = h('div', { class: 'hero-stats' },
    statPlaceholder('收录店铺'),
    statPlaceholder('覆盖区域'),
    statPlaceholder('群友贡献人'),
    statPlaceholder('避雷提醒'),
  )

  const input = h('input', {
    type: 'search',
    name: 'q',
    placeholder: '搜店名、菜名、地址，比如「潮汕牛肉」',
    'aria-label': '搜索深圳美食',
    enterkeyhint: 'search',
    autocomplete: 'off',
    spellcheck: 'false',
  })
  const form = h('form', { class: 'search-box search-box--hero', role: 'search', onsubmit: (event) => {
    event.preventDefault()
    const q = input.value.trim()
    ctx.navigate(q ? `/explore?q=${encodeURIComponent(q)}` : '/explore')
  } },
  h('div', { class: 'search-field' },
    icon('search', 20, 'search-leading'),
    input,
    h('button', { class: 'search-submit', type: 'submit' }, icon('search', 17), h('span', {}, '搜一下')),
  ))
  createAutocomplete({
    input,
    host: form,
    signal: ctx.signal,
    ariaLabel: '搜索深圳美食',
  })

  const quickTerms = ['潮汕', '自助', '烧烤', '麻辣烫', '火锅']
  const quickChips = h('div', { class: 'hero-chips' },
    ...quickTerms.map((term) => h('button', {
      class: 'chip chip--ghost',
      type: 'button',
      onclick: () => ctx.navigate(`/explore?q=${encodeURIComponent(term)}`),
    }, term)),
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
      h('div', { class: 'hero-art', 'aria-hidden': 'true' },
        h('span', { class: 'hero-orbit hero-orbit--one' }),
        h('span', { class: 'hero-orbit hero-orbit--two' }),
        h('div', { class: 'hero-disc' },
          icon('bowl', 128),
          h('span', { class: 'hero-disc-kicker' }, '深圳 · 焚诀'),
          h('span', { class: 'hero-disc-label' }, '群友共创'),
        ),
        h('span', { class: 'hero-tag hero-tag--a' }, '潮汕牛肉'),
        h('span', { class: 'hero-tag hero-tag--b' }, '自助放题'),
        h('span', { class: 'hero-tag hero-tag--c' }, '干饭省钱'),
        h('span', { class: 'hero-tag hero-tag--d' }, '黑榜避雷'),
      ),
    ),
  )

  return { hero, stats }
}

function sectionHead({ id, title, description, action }) {
  return h('div', { class: 'section-head' },
    h('div', {},
      h('h2', { class: 'section-title', id }, title),
      description ? h('p', { class: 'section-description' }, description) : null,
    ),
    action ?? null,
  )
}

function districtSection(meta) {
  const districts = meta.districts ?? []
  return h('section', { class: 'home-section', 'aria-labelledby': 'districts-title' },
    sectionHead({
      id: 'districts-title',
      title: '按区域逛',
      description: '从福田到深汕，每个区收录了多少家好店，一眼看清。',
      action: h('a', { class: 'text-link', href: '/explore' }, '浏览全部', icon('arrowRight', 14)),
    }),
    h('div', { class: 'district-grid' },
      ...districts.map((district, index) => h('a', {
        class: 'district-card',
        href: `/explore?district=${encodeURIComponent(district.name)}`,
        dataset: { empty: district.count === 0 ? 'true' : 'false' },
      },
      h('span', { class: 'district-index' }, String(index + 1).padStart(2, '0')),
      h('span', { class: 'district-name' }, district.name),
      h('span', { class: 'district-count' }, district.count === 0 ? '暂无收录' : `${formatNumber(district.count)} 家`),
      )),
    ),
  )
}

function categorySection(meta) {
  return h('section', { class: 'home-section', 'aria-labelledby': 'categories-title' },
    sectionHead({
      id: 'categories-title',
      title: '想吃什么',
      description: '不只有正餐：饮品甜品、零食饮料、休闲娱乐也都在这份快照里。',
    }),
    h('div', { class: 'category-grid' },
      ...(meta.categories ?? []).map((category) => {
        const metaInfo = CATEGORY_META[category.key] ?? CATEGORY_META.food
        return h('a', {
          class: 'category-card',
          href: `/explore?category=${encodeURIComponent(category.key)}`,
          dataset: { category: category.key },
        },
        h('span', { class: 'category-icon' }, icon(metaInfo.icon, 30)),
        h('span', { class: 'category-name' }, metaInfo.label),
        h('span', { class: 'category-count' }, `${formatNumber(category.count)} 家店`),
        h('span', { class: 'category-desc' }, category.description || metaInfo.description),
        h('span', { class: 'category-arrow' }, icon('arrowRight', 16)),
        )
      }),
    ),
  )
}

function popularSection(stats) {
  const items = (stats.topLiked ?? []).slice(0, 6)
  return h('section', { class: 'home-section', 'aria-labelledby': 'popular-title' },
    sectionHead({
      id: 'popular-title',
      title: '群友人气',
      description: '夯、拉和反馈最多的店铺。数据不掺水，评论区都是真实群友。',
      action: h('a', { class: 'text-link', href: '/explore?sort=praise' }, '看看榜单', icon('arrowRight', 14)),
    }),
    h('div', { class: 'place-grid' }, ...items.map((item) => placeCard(item))),
  )
}

function tipMini(tip) {
  return h('a', { class: 'mini-card mini-tip', href: '/tips' },
    h('span', { class: 'mini-kicker' }, tip.method || '省钱'),
    h('strong', { class: 'mini-title' }, tip.name),
    h('span', { class: 'mini-text' }, truncate(tip.description, 74)),
    h('span', { class: 'mini-icon' }, icon('wallet', 18)),
  )
}

function warningMini(group) {
  const latest = group.reports.find((report) => report.feedback) ?? group.reports[0]
  return h('a', { class: 'mini-card mini-warning', href: '/warnings' },
    h('span', { class: 'mini-kicker' }, `避雷 · ${group.reportCount} 条记录`),
    h('strong', { class: 'mini-title' }, group.name),
    h('span', { class: 'mini-text' }, truncate(latest?.feedback || latest?.avoidDishes || '群友提醒：这家不建议盲冲', 78)),
    h('span', { class: 'mini-icon' }, icon('alert', 18)),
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
      h('div', { class: 'mini-list' }, ...tips.map((tip) => tipMini(tip))),
    ),
    h('div', { class: 'split-column split-column--warn' },
      sectionHead({
        title: '先避个雷',
        description: '不吹不黑，这些是群友踩过的坑。',
        action: h('a', { class: 'text-link', href: '/warnings' }, '完整避雷榜', icon('arrowRight', 14)),
      }),
      h('div', { class: 'mini-list' }, ...warnings.map((group) => warningMini(group))),
    ),
  )
}

function renderHomeContent({ meta, stats, tips, warnings }) {
  const warningGroups = (warnings.groups ?? []).slice()
  warningGroups.sort((a, b) => b.reportCount - a.reportCount)
  const interestingWarnings = warningGroups
    .filter((group) => group.reports.some((report) => report.feedback))
    .slice(0, 3)
  const fallbackWarnings = warningGroups.slice(0, 3)
  const tipTeasers = (tips.tips ?? []).slice(0, 3)

  return [
    districtSection(meta),
    categorySection(meta),
    popularSection(stats),
    splitSection({
      tips: tipTeasers,
      warnings: interestingWarnings.length ? interestingWarnings : fallbackWarnings,
    }),
  ]
}

function fillHeroStats(statsEl, stats, meta) {
  const coveredDistricts = (meta.districts ?? []).filter((district) => district.name !== '深圳市外' && district.name !== '深汕合作区' && district.count > 0).length
  const values = [
    { label: '收录店铺', value: stats.totals.places, unit: '家' },
    { label: '覆盖区域', value: coveredDistricts, unit: '区' },
    { label: '群友贡献人', value: stats.totals.contributors, unit: '位' },
    { label: '避雷提醒', value: stats.totals.warnings, unit: '条' },
  ]
  setChildren(statsEl, ...values.map((item) => h('div', { class: 'hero-stat' },
    h('span', { class: 'hero-stat-label' }, item.label),
    h('span', { class: 'hero-stat-value' },
      countRoll(item.value),
      h('small', {}, item.unit),
    ),
  )))
}

export function render(container, ctx) {
  const { hero, stats: heroStats } = heroSection(ctx)
  const content = h('div', { class: 'home-content container' },
    h('div', { class: 'home-loading' }, skeletonCards({ count: 6 })),
  )
  container.append(hero, content)

  const load = async () => {
    setChildren(content, h('div', { class: 'home-loading' }, skeletonCards({ count: 6 })))
    try {
      const [meta, stats, tips, warnings] = await Promise.all([
        api.meta({ signal: ctx.signal }),
        api.stats({ signal: ctx.signal }),
        api.tips({ signal: ctx.signal }),
        api.warnings('', { signal: ctx.signal }),
      ])
      if (ctx.signal.aborted) return
      fillHeroStats(heroStats, stats, meta)
      setChildren(content, ...renderHomeContent({ meta, stats, tips, warnings }))
      ctx.setTitle('深圳焚诀 · 深圳本地美食检索')
    } catch (error) {
      if (ctx.signal.aborted) return
      setChildren(content, errorState({
        title: '内容暂时没能端上来',
        description: error?.message || '请稍后重试。',
        onRetry: () => { load() },
      }))
    }
  }

  load()
}
