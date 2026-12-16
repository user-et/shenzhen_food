import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { formatNumber } from '../lib/format.js'
import { emptyState, errorState, skeletonBlock } from '../components/states.js'

function metaRow(iconName, label, value) {
  return h('div', { class: 'warning-meta-row' },
    h('span', { class: 'warning-meta-label' }, icon(iconName, 14), label),
    h('span', { class: 'warning-meta-value' }, value),
  )
}

function reportQuote(report) {
  return h('blockquote', { class: 'warning-quote' },
    report.feedback ? h('p', {}, report.feedback) : null,
    report.extra ? h('p', {}, report.extra) : null,
    h('footer', { class: 'warning-quote-foot' },
      report.reporter ? `—— ${report.reporter}` : '—— 群友反馈',
      h('span', { class: 'warning-row' }, report.sourceRow ? `第 ${report.sourceRow} 行` : '网站投稿'),
    ),
  )
}

function warningCard(group) {
  const quotes = group.reports.filter((report) => report.feedback || report.extra)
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
    h('div', { class: 'warning-meta' },
      group.addresses.length ? metaRow('mapPin', '位置', group.addresses.join('；')) : null,
      group.avoidDishes.length ? metaRow('tag', '避雷菜', group.avoidDishes.join('；')) : null,
      group.reporters.length ? metaRow('users', '避雷人', group.reporters.join('、')) : null,
    ),
    quotes.length
      ? h('div', { class: 'warning-quotes' }, ...quotes.map(reportQuote))
      : null,
    h('div', { class: 'warning-source' },
      icon('link', 13),
      group.sourceRows.length
        ? (group.reports.some((report) => !report.sourceRow)
          ? `来源：腾讯文档「黑榜避雷！！！」第 ${group.sourceRows.join('、')} 行，以及网站投稿`
          : `来自腾讯文档「黑榜避雷！！！」，第 ${group.sourceRows.join('、')} 行`)
        : '来自网站投稿（审核通过）',
    ),
  )
}

export function render(container, ctx) {
  const url = new URL(ctx.url)
  let query = (url.searchParams.get('q') ?? '').trim()
  const pageRoot = h('div', { class: 'page container page--warnings' })
  container.append(pageRoot)

  const input = h('input', {
    type: 'search',
    name: 'q',
    value: query,
    placeholder: '搜店名、地址或避雷理由',
    'aria-label': '搜索避雷记录',
    enterkeyhint: 'search',
    autocomplete: 'off',
  })

  const searchForm = h('form', { class: 'search-box search-box--toolbar', role: 'search', onsubmit: (event) => {
    event.preventDefault()
    const next = input.value.trim()
    if (next === query) return
    query = next
    updateUrl()
    load()
  } },
  h('div', { class: 'search-field' },
    icon('search', 18, 'search-leading'),
    input,
    h('button', { class: 'search-submit', type: 'submit' }, icon('search', 16), h('span', {}, '搜索')),
  ))

  const resultsRegion = h('div', { class: 'results-region' })

  pageRoot.append(
    h('header', { class: 'subpage-head' },
      h('p', { class: 'eyebrow' }, '黑榜避雷'),
      h('h1', {}, '先避个雷'),
      h('p', { class: 'page-lead' }, '这里只收群友踩过的坑。不是评测机构的结论，是有人替你花过钱、吃过亏。'),
    ),
    h('div', { class: 'notice notice--danger' },
      h('span', { class: 'notice-icon', 'aria-hidden': 'true' }, icon('info', 18)),
      h('p', {}, '避雷内容来自群友个人体验，仅作参考；不同门店、季节和出品可能有差异。'),
    ),
    searchForm,
    resultsRegion,
  )

  let controller = null
  let requestSeq = 0
  let hasRendered = false
  let skeletonTimer

  function updateUrl() {
    const params = new URLSearchParams()
    if (query) params.set('q', query)
    const text = params.toString()
    ctx.syncUrl(text ? `/warnings?${text}` : '/warnings')
  }

  async function load({ initial = false } = {}) {
    controller?.abort()
    controller = new AbortController()
    if (ctx.signal.aborted) controller.abort()
    else ctx.signal.addEventListener('abort', () => controller.abort(), { once: true })
    const seq = ++requestSeq
    if (!initial && hasRendered) {
      resultsRegion.classList.add('is-loading')
      resultsRegion.setAttribute('aria-busy', 'true')
    }
    try {
      const result = await api.warnings(query, { signal: controller.signal })
      if (controller.signal.aborted || seq !== requestSeq) return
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
          onAction: query ? () => {
            query = ''
            input.value = ''
            updateUrl()
            input.focus({ preventScroll: true })
            load()
          } : null,
        }))
        return
      }
      const summary = h('div', { class: 'results-summary', role: 'status', 'aria-live': 'polite' },
        h('span', {}, h('strong', {}, formatNumber(result.totalGroups)), ' 组避雷', h('span', { class: 'summary-muted' }, `，共 ${formatNumber(result.totalReports)} 条记录`)),
      )
      setChildren(resultsRegion,
        summary,
        h('div', { class: 'warning-list' }, ...result.groups.map((group) => warningCard(group))),
      )
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted || seq !== requestSeq) return
      clearTimeout(skeletonTimer)
      resultsRegion.classList.remove('is-loading')
      resultsRegion.removeAttribute('aria-busy')
      setChildren(resultsRegion, errorState({
        title: '避雷记录加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => load({ initial: !hasRendered }),
      }))
    }
  }

  // A short delay avoids flashing a skeleton for a fast local read.
  skeletonTimer = window.setTimeout(() => {
    if (ctx.signal.aborted || hasRendered) return
    setChildren(resultsRegion,
      h('div', { class: 'warning-list' },
        skeletonBlock({ lines: 4 }),
        skeletonBlock({ lines: 4 }),
      ),
    )
  }, 160)

  // Normalize an invalid URL query without adding history.
  const normalized = query ? `/warnings?q=${encodeURIComponent(query)}` : '/warnings'
  if (url.pathname + url.search !== normalized) ctx.syncUrl(normalized, { replace: true })

  load()
}
