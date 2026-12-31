import { api } from '../api.js'
import { createRequestScope, h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { formatNumber } from '../lib/format.js'
import { subpageHead } from '../lib/page.js'
import { createSearchBox } from '../components/searchBox.js'
import { emptyState, errorState, skeletonBlock } from '../components/states.js'

const metaRow = (iconName, label, value) => (value
  ? h('div', { class: 'warning-meta-row' },
    h('span', { class: 'warning-meta-label' }, icon(iconName, 14), label),
    h('span', { class: 'warning-meta-value' }, value),
  )
  : null)

function reportQuote(report) {
  return h('blockquote', { class: 'warning-quote' },
    report.feedback ? h('p', {}, report.feedback) : null,
    report.extra ? h('p', {}, report.extra) : null,
    h('footer', { class: 'warning-quote-foot' },
      report.reporter ? h('span', {}, `—— ${report.reporter}`) : h('span', {}, '群友反馈'),
      report.sourceRow
        ? h('span', { class: 'warning-row' }, `原表第 ${report.sourceRow} 行`)
        : h('span', { class: 'warning-row' }, '网站投稿'),
    ),
  )
}

function warningCard(group) {
  const quotes = group.reports.filter((r) => r.feedback || r.extra)
  const hasMeta = group.addresses.length || group.avoidDishes.length || group.reporters.length
  const sourceText = group.sourceRows.length
    ? (group.reports.some((r) => !r.sourceRow)
      ? `来源：腾讯文档「黑榜避雷！！！」第 ${group.sourceRows.join('、')} 行，以及网站投稿`
      : `来自腾讯文档「黑榜避雷！！！」，第 ${group.sourceRows.join('、')} 行`)
    : '来自网站投稿（审核通过）'

  return h('article', { class: 'warning-card' },
    h('div', { class: 'warning-head' },
      h('span', { class: 'warning-sign', 'aria-hidden': 'true' }, icon('alert', 21)),
      h('div', { class: 'warning-heading' },
        h('h2', { class: 'warning-name' }, group.name),
        group.reportCount > 1
          ? h('span', { class: 'pill pill--danger' }, `${group.reportCount} 条避雷记录`)
          : h('span', { class: 'pill pill--danger-soft' }, '避雷'),
      ),
    ),
    hasMeta
      ? h('div', { class: 'warning-meta' },
        metaRow('mapPin', '位置', group.addresses.join('；')),
        metaRow('tag', '避雷菜', group.avoidDishes.join('；')),
        metaRow('users', '避雷人', group.reporters.join('、')),
      )
      : null,
    quotes.length ? h('div', { class: 'warning-quotes' }, ...quotes.map(reportQuote)) : null,
    h('div', { class: 'warning-source' }, icon('link', 13), sourceText),
  )
}

const urlForQuery = (value) => {
  const params = new URLSearchParams()
  if (value) params.set('q', value)
  const text = params.toString()
  return text ? `/warnings?${text}` : '/warnings'
}

export function render(container, ctx) {
  const url = new URL(ctx.url)
  let query = (url.searchParams.get('q') ?? '').trim()
  const pageRoot = h('div', { class: 'page container page--warnings' })
  container.append(pageRoot)

  const applyQuery = (raw) => {
    const next = String(raw ?? '').trim()
    if (next === query) return
    query = next
    updateUrl()
    load()
  }

  const { form: searchForm, input } = createSearchBox({
    variant: 'toolbar',
    value: query,
    placeholder: '搜店名、地址或避雷理由',
    ariaLabel: '搜索避雷记录',
    spellcheck: null,
    onSubmit: applyQuery,
    onClear: () => { if (query !== '') applyQuery('') },
    signal: ctx.signal,
  })
  const resultsRegion = h('div', { class: 'results-region' })

  pageRoot.append(
    subpageHead('黑榜避雷', '先避个雷', '这里只收群友踩过的坑。不是评测机构的结论，是有人替你花过钱、吃过亏。'),
    h('div', { class: 'notice notice--danger' },
      h('span', { class: 'notice-icon', 'aria-hidden': 'true' }, icon('info', 18)),
      h('p', {}, '避雷内容来自群友个人体验，仅作参考；不同门店、季节和出品可能有差异。'),
    ),
    searchForm,
    resultsRegion,
  )

  let hasRendered = false
  let skeletonTimer
  const requests = createRequestScope(ctx.signal, () => clearTimeout(skeletonTimer))
  const updateUrl = (options) => ctx.syncUrl(urlForQuery(query), options)

  async function load({ initial = false } = {}) {
    const req = requests.next()
    if (!initial && hasRendered) {
      resultsRegion.classList.add('is-loading')
      resultsRegion.setAttribute('aria-busy', 'true')
    }
    try {
      const result = await api.warnings(query, { signal: req.signal })
      if (!req.isCurrent()) return
      clearTimeout(skeletonTimer)
      resultsRegion.classList.remove('is-loading')
      resultsRegion.removeAttribute('aria-busy')
      hasRendered = true
      if (result.totalGroups === 0) {
        setChildren(resultsRegion, emptyState({
          iconName: 'alert',
          title: '没有匹配的避雷记录',
          description: query ? `没有找到与「${query}」相关的避雷记录。换个关键词，或者把搜索框清空。` : '暂时没有避雷记录。',
          actionLabel: query ? '清空搜索' : null,
          onAction: query ? () => { query = ''; input.value = ''; updateUrl(); input.focus({ preventScroll: true }); load() } : null,
        }))
        ctx.markReady?.()
        return
      }
      setChildren(resultsRegion,
        h('div', { class: 'results-summary', role: 'status', 'aria-live': 'polite' },
          h('span', {}, h('strong', {}, formatNumber(result.totalGroups)), ' 组避雷', h('span', { class: 'summary-muted' }, `，共 ${formatNumber(result.totalReports)} 条记录`)),
        ),
        h('div', { class: 'warning-list' }, ...result.groups.map(warningCard)),
      )
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || !req.isCurrent()) return
      clearTimeout(skeletonTimer)
      resultsRegion.classList.remove('is-loading')
      resultsRegion.removeAttribute('aria-busy')
      setChildren(resultsRegion, errorState({
        title: '避雷记录加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => load({ initial: !hasRendered }),
      }))
      ctx.markReady?.()
    } finally {
      req.done()
    }
  }

  skeletonTimer = window.setTimeout(() => {
    if (!ctx.signal.aborted && !hasRendered) {
      setChildren(resultsRegion, h('div', { class: 'warning-list' }, skeletonBlock({ lines: 4 }), skeletonBlock({ lines: 4 })))
    }
  }, 160)

  const normalized = urlForQuery(query)
  if (url.pathname + url.search !== normalized) updateUrl({ replace: true })
  load({ initial: true })
}
