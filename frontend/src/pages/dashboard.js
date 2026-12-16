import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, formatNumber } from '../lib/format.js'
import { feedbackTotals } from '../lib/feedback.js'
import { countRoll } from '../components/countRoll.js'
import { errorState, skeletonBlock } from '../components/states.js'

function kpiCard({ label, value, hint, iconName, tone = '' }) {
  return h('div', { class: `kpi-card${tone ? ` kpi-card--${tone}` : ''}` },
    h('span', { class: 'kpi-icon', 'aria-hidden': 'true' }, icon(iconName, 20)),
    h('span', { class: 'kpi-label' }, label),
    h('span', { class: 'kpi-value' }, countRoll(value)),
    hint ? h('span', { class: 'kpi-hint' }, hint) : null,
  )
}

function barRow({ label, value, max, suffix = '', muted = false }) {
  const width = max > 0 ? Math.max(value > 0 ? 2 : 0, Math.round((value / max) * 100)) : 0
  return h('div', { class: `bar-row${muted ? ' bar-row--muted' : ''}` },
    h('div', { class: 'bar-row-head' },
      h('span', { class: 'bar-label' }, label),
      h('span', { class: 'bar-value' }, `${formatNumber(value)}${suffix}`),
    ),
    h('div', { class: 'bar-track', 'aria-hidden': 'true' },
      h('div', { class: 'bar-fill', style: { '--bar': `${width}%` } }),
    ),
  )
}

function districtCard(stats) {
  const districts = (stats.districts ?? []).slice().sort((a, b) => b.count - a.count || a.sort_order - b.sort_order)
  const max = Math.max(...districts.map((district) => district.count), 1)
  return h('section', { class: 'dash-card dash-card--wide' },
    h('div', { class: 'dash-head' },
      h('h2', {}, '区域收录分布'),
      h('span', { class: 'dash-sub' }, `${districts.filter((district) => district.count > 0).length} 个区域有收录`),
    ),
    h('div', { class: 'bar-columns' },
      ...districts.map((district) => barRow({
        label: district.name,
        value: district.count,
        max,
        muted: district.count === 0,
      })),
    ),
  )
}

function categoryCard(stats) {
  const total = stats.totals.places || 1
  const max = Math.max(...stats.categories.map((category) => category.count), 1)
  return h('section', { class: 'dash-card' },
    h('div', { class: 'dash-head' }, h('h2', {}, '内容构成'), h('span', { class: 'dash-sub' }, '按类别')),
    h('div', { class: 'bar-list' },
      ...stats.categories.map((category) => {
        const meta = CATEGORY_META[category.key] ?? CATEGORY_META.food
        const share = Math.round((category.count / total) * 100)
        return barRow({
          label: h('span', { class: 'bar-label-inner' }, icon(meta.icon, 15), meta.label),
          value: category.count,
          max,
          suffix: ` · ${share}%`,
        })
      }),
    ),
  )
}

function contributorsCard(stats) {
  const items = stats.topContributors ?? []
  const max = Math.max(...items.map((item) => item.count), 1)
  return h('section', { class: 'dash-card' },
    h('div', { class: 'dash-head' }, h('h2', {}, '主要贡献人'), h('span', { class: 'dash-sub' }, `共 ${formatNumber(stats.totals.contributors)} 位`)),
    h('div', { class: 'bar-list' },
      ...items.map((item, index) => h('div', { class: 'rank-row' },
        h('span', { class: 'rank-number' }, String(index + 1).padStart(2, '0')),
        barRow({ label: item.name, value: item.count, max, suffix: ' 条' }),
      )),
    ),
  )
}

function topLikedCard(stats) {
  const items = stats.topLiked ?? []
  return h('section', { class: 'dash-card' },
    h('div', { class: 'dash-head' }, h('h2', {}, '群友人气榜'), h('span', { class: 'dash-sub' }, '按夯 / 拉 / 反馈')),
    h('div', { class: 'ranked-list' },
      ...items.map((item, index) => {
        const feedback = feedbackTotals(item)
        return h('a', { class: 'ranked-item', href: `/place/${encodeURIComponent(item.id)}` },
          h('span', { class: 'rank-number' }, String(index + 1).padStart(2, '0')),
          h('span', { class: 'ranked-main' },
            h('strong', {}, item.name),
            h('small', {}, [item.district, item.category === 'drink' || item.category === 'snack' ? item.item : item.dishes].filter(Boolean).join(' · ')),
          ),
          h('span', { class: 'ranked-stats' },
            feedback.positive > 0 ? h('span', {}, `夯 ${formatNumber(feedback.positive)}`) : null,
            feedback.negative > 0 ? h('span', {}, `拉 ${formatNumber(feedback.negative)}`) : null,
          ),
        )
      }),
    ),
  )
}

function recentActionsCard(stats) {
  const actions = stats.recentActions ?? []
  return h('section', { class: 'dash-card' },
    h('div', { class: 'dash-head' }, h('h2', {}, '最近的群友互动'), h('span', { class: 'dash-sub' }, '来自原表互动登记')),
    actions.length === 0
      ? h('p', { class: 'dash-empty' }, '还没有互动记录。')
      : h('div', { class: 'action-list' },
        ...actions.map((action) => h('div', { class: 'action-row' },
          h('span', { class: 'action-pill' }, action.action),
          action.matchedPlaceId
            ? h('a', { href: `/place/${encodeURIComponent(action.matchedPlaceId)}` }, action.store)
            : h('span', {}, action.store),
          action.district ? h('small', {}, action.district) : null,
        )),
      ),
  )
}

function qualityCard(stats) {
  const quality = stats.quality ?? {}
  return h('section', { class: 'dash-card' },
    h('div', { class: 'dash-head' },
      h('h2', {}, '数据质量'),
      h('a', { class: 'text-link', href: '/about' }, '详细说明', icon('arrowRight', 13)),
    ),
    h('div', { class: 'quality-grid' },
      h('div', { class: 'quality-item' }, h('strong', {}, formatNumber(quality.missingAddress)), h('span', {}, '条缺地址')),
      h('div', { class: 'quality-item' }, h('strong', {}, formatNumber(quality.missingDishOrItem)), h('span', {}, '条缺推荐菜/品名')),
      h('div', { class: 'quality-item' }, h('strong', {}, formatNumber(quality.missingRecommender)), h('span', {}, '条缺推荐人')),
      h('div', { class: 'quality-item' }, h('strong', {}, formatNumber(quality.unnamedPlaces)), h('span', {}, '条未填店名')),
      h('div', { class: 'quality-item' }, h('strong', {}, formatNumber(quality.duplicateWarningReports)), h('span', {}, '条避雷重复')),
    ),
    h('p', { class: 'quality-note' }, '页面按原始记录重新汇总；这些质量项来自入库时的快照统计。'),
  )
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--dashboard' })
  const content = h('div', { class: 'dashboard-content' }, skeletonBlock({ lines: 5 }))
  container.append(pageRoot)

  pageRoot.append(
    h('header', { class: 'subpage-head' },
      h('p', { class: 'eyebrow' }, '数据看板'),
      h('h1', {}, '这张表长什么样'),
      h('p', { class: 'page-lead' }, '把 20 个子表里的记录放在一起数一遍：谁在推荐、哪里店最多、大家都在踩什么坑。'),
    ),
    content,
  )

  async function load() {
    setChildren(content, skeletonBlock({ lines: 5 }))
    try {
      const stats = await api.stats({ signal: ctx.signal })
      if (ctx.signal.aborted) return
      setChildren(content,
        h('div', { class: 'kpi-grid' },
          kpiCard({ label: '收录店铺', value: stats.totals.places, hint: `${formatNumber(stats.totals.recommendations)} 条推荐归并`, iconName: 'store', tone: 'brand' }),
          kpiCard({ label: '群友贡献人', value: stats.totals.contributors, hint: '按推荐人去重', iconName: 'users' }),
          kpiCard({ label: '群友夯', value: stats.totals.praise + stats.totals.sourceLikes + stats.totals.siteLikes, hint: `原表 ${formatNumber(stats.totals.praise + stats.totals.sourceLikes)} + 网站 ${formatNumber(stats.totals.siteLikes)}`, iconName: 'thumbsUp', tone: 'good' }),
          kpiCard({ label: '避雷记录', value: stats.totals.warnings, hint: `${formatNumber(stats.totals.warningGroups)} 组`, iconName: 'alert', tone: 'danger' }),
        ),
        h('div', { class: 'dashboard-grid' },
          districtCard(stats),
          categoryCard(stats),
          contributorsCard(stats),
          topLikedCard(stats),
          recentActionsCard(stats),
          qualityCard(stats),
        ),
        stats.about?.summaryNote
          ? h('p', { class: 'dashboard-note' }, stats.about.summaryNote)
          : null,
      )
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(content, errorState({
        title: '数据看板加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => { load() },
      }))
    }
  }

  load()
}
