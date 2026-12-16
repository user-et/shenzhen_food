import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { errorState, skeletonBlock } from '../components/states.js'

function tipCard(tip) {
  const method = tip.method || '省钱'
  const isApp = method.toLowerCase().includes('app')
  return h('article', { class: 'tip-card' },
    h('div', { class: 'tip-top' },
      h('span', { class: 'tip-method' }, icon(isApp ? 'store' : 'compass', 15), method),
      h('span', { class: 'tip-number' }, tip.sourceRow ? `#${String(tip.sourceRow - 1).padStart(2, '0')}` : ''),
    ),
    h('h2', { class: 'tip-name' }, tip.name),
    tip.example ? h('p', { class: 'tip-example' }, tip.example) : null,
    tip.description ? h('p', { class: 'tip-description' }, tip.description) : null,
    h('div', { class: 'tip-foot' },
      h('span', {}, icon('info', 13), '价格和券随时会变，下单前以实际页面为准'),
    ),
  )
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--tips' })
  const resultsRegion = h('div', { class: 'results-region' }, h('div', { class: 'tips-loading' }, skeletonBlock({ lines: 4 }), skeletonBlock({ lines: 4 })))
  container.append(pageRoot)

  pageRoot.append(
    h('header', { class: 'subpage-head' },
      h('p', { class: 'eyebrow' }, '省钱攻略'),
      h('h1', {}, '干饭省钱焚诀'),
      h('p', { class: 'page-lead' }, '闲鱼、小程序、外卖返现和代金券，群友常用的省钱路径都在这。'),
    ),
    h('div', { class: 'notice notice--warm' },
      h('span', { class: 'notice-icon', 'aria-hidden': 'true' }, icon('wallet', 18)),
      h('p', {}, '省钱之前先确认自己想吃什么；券可以省一点，但别为了用券多点一桌。'),
    ),
    resultsRegion,
  )

  async function load() {
    setChildren(resultsRegion, h('div', { class: 'tips-loading' }, skeletonBlock({ lines: 4 }), skeletonBlock({ lines: 4 })))
    try {
      const result = await api.tips({ signal: ctx.signal })
      if (ctx.signal.aborted) return
      setChildren(resultsRegion,
        h('div', { class: 'results-summary', role: 'status', 'aria-live': 'polite' },
          h('span', {}, h('strong', {}, result.total), ' 个省钱办法'),
        ),
        h('div', { class: 'tip-grid', role: 'list' }, ...result.tips.map((tip) => {
          const card = tipCard(tip)
          card.setAttribute('role', 'listitem')
          return card
        })),
      )
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(resultsRegion, errorState({
        title: '省钱攻略加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => { load() },
      }))
    }
  }

  load()
}
