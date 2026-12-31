import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, formatNumber } from '../lib/format.js'
import { feedbackTotals } from '../lib/feedback.js'
import { subpageHead } from '../lib/page.js'
import { countRoll } from '../components/countRoll.js'
import { errorState, skeletonBlock } from '../components/states.js'

const kpiCard = ({ label, value, hint, iconName, tone = '' }) => h('div', { class: `kpi-card${tone ? ` kpi-card--${tone}` : ''}` },
  h('span', { class: 'kpi-icon', 'aria-hidden': 'true' }, icon(iconName, 20)),
  h('span', { class: 'kpi-label' }, label),
  h('span', { class: 'kpi-value' }, countRoll(value)),
  hint ? h('span', { class: 'kpi-hint' }, hint) : null,
)

const dashCard = (title, sub, children, wide = false) => h('section', { class: `dash-card${wide ? ' dash-card--wide' : ''}` },
  h('div', { class: 'dash-head' }, h('h2', {}, title), typeof sub === 'string' ? h('span', { class: 'dash-sub' }, sub) : sub),
  ...children,
)

function barRow({ label, value, max, suffix = '', muted = false }) {
  const width = max > 0 ? Math.max(value > 0 ? 2 : 0, Math.round((value / max) * 100)) : 0
  return h('div', { class: `bar-row${muted ? ' bar-row--muted' : ''}` },
    h('div', { class: 'bar-row-head' },
      h('span', { class: 'bar-label' }, label),
      h('span', { class: 'bar-value' }, `${formatNumber(value)}${suffix}`),
    ),
    h('div', { class: 'bar-track', 'aria-hidden': 'true' }, h('div', { class: 'bar-fill', style: { '--bar': `${width}%` } })),
  )
}

function buildCards(stats) {
  const districts = (stats.districts ?? []).slice().sort((a, b) => b.count - a.count || a.sort_order - b.sort_order)
  const distMax = Math.max(...districts.map((d) => d.count), 1)
  const catTotal = stats.totals.places || 1
  const catMax = Math.max(...stats.categories.map((c) => c.count), 1)
  const contributors = stats.topContributors ?? []
  const contribMax = Math.max(...contributors.map((c) => c.count), 1)
  const topLiked = stats.topLiked ?? []
  const actions = stats.recentActions ?? []
  const q = stats.quality ?? {}

  return [
    dashCard('区域收录分布', `${districts.filter((d) => d.count > 0).length} 个区域有收录`, [
      h('div', { class: 'bar-columns' }, ...districts.map((d) => barRow({ label: d.name, value: d.count, max: distMax, muted: d.count === 0 }))),
    ], true),
    dashCard('内容构成', '按类别', [
      h('div', { class: 'bar-list' }, ...stats.categories.map((c) => {
        const meta = CATEGORY_META[c.key] ?? CATEGORY_META.food
        return barRow({
          label: h('span', { class: 'bar-label-inner' }, icon(meta.icon, 15), meta.label),
          value: c.count,
          max: catMax,
          suffix: ` · ${Math.round((c.count / catTotal) * 100)}%`,
        })
      })),
    ]),
    dashCard('主要贡献人', `共 ${formatNumber(stats.totals.contributors)} 位`, [
      contributors.length
        ? h('div', { class: 'bar-list' }, ...contributors.map((item, i) => h('div', { class: 'rank-row' },
          h('span', { class: 'rank-number' }, String(i + 1).padStart(2, '0')),
          barRow({ label: item.name, value: item.count, max: contribMax, suffix: ' 条' }),
        )))
        : h('p', { class: 'dash-empty' }, '还没有贡献人记录。'),
    ]),
    dashCard('群友人气榜', '按夯 / 拉 / 反馈', [
      topLiked.length
        ? h('div', { class: 'ranked-list' }, ...topLiked.map((item, i) => {
          const fb = feedbackTotals(item)
          return h('a', { class: 'ranked-item', href: `/place/${encodeURIComponent(item.id)}` },
            h('span', { class: 'rank-number' }, String(i + 1).padStart(2, '0')),
            h('span', { class: 'ranked-main' },
              h('strong', {}, item.name),
              h('small', {}, [item.district, item.category === 'drink' || item.category === 'snack' ? item.item : item.dishes].filter(Boolean).join(' · ')),
            ),
            h('span', { class: 'ranked-stats' },
              fb.positive > 0 ? h('span', {}, `夯 ${formatNumber(fb.positive)}`) : null,
              fb.negative > 0 ? h('span', {}, `拉 ${formatNumber(fb.negative)}`) : null,
            ),
          )
        }))
        : h('p', { class: 'dash-empty' }, '还没有人气排行记录。'),
    ]),
    dashCard('最近的群友互动', '来自原表互动登记', [
      actions.length
        ? h('div', { class: 'action-list' }, ...actions.map((a) => h('div', { class: 'action-row' },
          h('span', { class: 'action-pill' }, a.action),
          a.matchedPlaceId ? h('a', { href: `/place/${encodeURIComponent(a.matchedPlaceId)}` }, a.store) : h('span', {}, a.store),
          a.district ? h('small', {}, a.district) : null,
        )))
        : h('p', { class: 'dash-empty' }, '还没有互动记录。'),
    ]),
    dashCard('数据质量', h('a', { class: 'text-link', href: '/about' }, '详细说明', icon('arrowRight', 13)), [
      h('div', { class: 'quality-grid' },
        ...[
          [q.missingAddress, '条缺地址'],
          [q.missingDishOrItem, '条缺推荐菜/品名'],
          [q.missingRecommender, '条缺推荐人'],
          [q.unnamedPlaces, '条未填店名'],
          [q.duplicateWarningReports, '条避雷重复'],
        ].map(([val, label]) => h('div', { class: 'quality-item' }, h('strong', {}, formatNumber(val)), h('span', {}, label))),
      ),
      h('p', { class: 'quality-note' }, '页面按原始记录重新汇总；这些质量项来自入库时的快照统计。'),
    ]),
  ]
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--dashboard' })
  const content = h('div', { class: 'dashboard-content' }, skeletonBlock({ lines: 5 }))
  container.append(pageRoot)
  pageRoot.append(
    subpageHead('数据看板', '这张表长什么样', '把各个子表里的记录放在一起数一遍：谁在推荐、哪里店最多、大家都在踩什么坑。'),
    content,
  )

  async function load() {
    setChildren(content, skeletonBlock({ lines: 5 }))
    try {
      const stats = await api.stats({ signal: ctx.signal })
      if (ctx.signal.aborted) return
      const totals = stats.totals ?? {}
      const totalFeedback = feedbackTotals(totals)
      const sourcePositive = Number(totals.praise ?? 0) + Number(totals.sourceLikes ?? 0)
      const sitePositive = Number(totals.siteLikes ?? 0)
      const siteCheckins = Number(totals.siteCheckins ?? 0)
      const praiseHint = siteCheckins > 0
        ? `原表 ${formatNumber(sourcePositive)} + 网站 ${formatNumber(sitePositive)} · 打卡 ${formatNumber(siteCheckins)}`
        : `原表 ${formatNumber(sourcePositive)} + 网站 ${formatNumber(sitePositive)}`
      setChildren(content,
        h('div', { class: 'kpi-grid' },
          kpiCard({ label: '收录店铺', value: totals.places, hint: `${formatNumber(totals.recommendations)} 条推荐归并`, iconName: 'store', tone: 'brand' }),
          kpiCard({ label: '群友贡献人', value: totals.contributors, hint: '按推荐人去重', iconName: 'users' }),
          kpiCard({ label: '群友夯', value: totalFeedback.positive, hint: praiseHint, iconName: 'thumbsUp', tone: 'good' }),
          kpiCard({ label: '避雷记录', value: totals.warnings, hint: `${formatNumber(totals.warningGroups)} 组`, iconName: 'alert', tone: 'danger' }),
        ),
        h('div', { class: 'dashboard-grid' }, ...buildCards(stats)),
        stats.about?.summaryNote ? h('p', { class: 'dashboard-note' }, stats.about.summaryNote) : null,
      )
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(content, errorState({ title: '数据看板加载失败', description: error?.message || '请稍后再试。', onRetry: () => { load() } }))
      ctx.markReady?.()
    }
  }

  load()
}
