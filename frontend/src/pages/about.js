import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { formatDate, formatDateTime, formatNumber } from '../lib/format.js'
import { syncStatusLabel } from '../lib/syncSummary.js'
import { subpageHead } from '../lib/page.js'
import { SOURCE_URL } from '../config.js'
import { errorState, skeletonBlock } from '../components/states.js'

const TAB_KIND_LABELS = {
  overview: '总览', insights: '数据总结', tips: '省钱', interactions: '互动', warnings: '避雷',
  'places-district': '区域', 'places-outside': '市外', 'places-entertainment': '休闲',
  'places-drink': '饮品', 'places-snack': '零食', 'places-empty': '空表',
}

const PIPELINE_STEPS = [
  ['腾讯文档', '群友维护的原始表格'],
  ['内容哈希检测', '定时轮询，无变更零写入'],
  ['增量同步 SQLite / D1', '保留社区、审核与游客打卡'],
  ['API 服务', 'Node HTTP 或 Cloudflare Workers / Pages Functions'],
  ['前端页面', 'frontend/src/* 原生 ES Modules'],
]

function aboutCard({ eyebrow, title, lead = null, extraHead = null, modifier = '' }, ...body) {
  return h('section', { class: `about-card${modifier ? ` about-card--${modifier}` : ''}` },
    h('div', { class: 'about-card-head' },
      h('div', {},
        h('p', { class: 'eyebrow' }, eyebrow),
        h('h2', { class: 'about-card-title' }, title),
        lead ? h('p', { class: 'about-card-text' }, lead) : null,
      ),
      extraHead,
    ),
    ...body,
  )
}

function buildAboutGrid(meta, stats) {
  const summaryNote = meta.summaryNote || stats.about?.summaryNote || ''
  const sourceUrl = meta.source?.url || SOURCE_URL
  const lastSyncedAt = meta.source?.lastSyncedAt || meta.source?.importedAt
  const syncStatusText = meta.source?.lastSyncStatus ? syncStatusLabel(meta.source.lastSyncStatus) : ''
  const quality = stats.quality ?? {}
  const qualityIssues = stats.about?.qualityIssues ?? []
  const tabs = meta.source?.tabs ?? []

  return h('div', { class: 'about-grid' },
    aboutCard({
      eyebrow: '数据来源',
      title: meta.source?.title || meta.site?.title || '深圳焚诀',
      lead: '一张由群友共同维护的深圳本地美食腾讯文档，网页支持定时自动增量同步，将其整理为可检索视图。',
      extraHead: h('span', { class: 'about-seal' }, '群友共创'),
      modifier: 'source',
    },
    h('div', { class: 'about-source-rows' },
      ...[
        ['clock', '快照导出', formatDate(meta.source?.exportedAt)],
        ['sparkle', '最近同步', syncStatusText ? `${formatDateTime(lastSyncedAt)} · ${syncStatusText}` : formatDateTime(lastSyncedAt)],
        ['store', '页面收录', `${formatNumber(meta.totals?.items)} 家店铺`],
        ['alert', '避雷快照', `${formatNumber(meta.totals?.warnings)} 条`],
        ['store', '推荐记录', `${formatNumber(meta.totals?.recommendations)} 条`],
      ].map(([ic, label, val]) => h('div', { class: 'source-row' }, icon(ic, 16), h('span', {}, label), h('strong', {}, val))),
    ),
    summaryNote ? h('p', { class: 'source-quote' }, icon('quote', 16), summaryNote) : null,
    h('div', { class: 'about-card-actions' },
      h('a', { class: 'btn btn-primary', href: sourceUrl, target: '_blank', rel: 'noopener noreferrer' }, '打开腾讯文档原表', icon('external', 15)),
      h('a', { class: 'btn btn-soft', href: '/explore' }, '回到美食检索'),
    )),

    aboutCard({ eyebrow: '怎么来的', title: '一条可复现的自动同步数据链' },
      h('ol', { class: 'pipeline' }, ...PIPELINE_STEPS.map(([label, note], i) => h('li', { class: 'pipeline-step' },
        h('span', { class: 'pipeline-number' }, String(i + 1).padStart(2, '0')),
        h('span', { class: 'pipeline-label' }, label),
        h('span', { class: 'pipeline-note' }, note),
      ))),
      h('p', { class: 'about-card-text' }, '同一家店铺的多条推荐会归并到店铺；每条推荐可单独投夯/拉，整店汇总夯、拉与独立去过打卡，避雷记录按店铺归组。支持 GitHub Actions 定时同步、Cloudflare Workers Cron（付费计划）、本地服务定时轮询以及管理员在工作台手动触发增量同步；原表无变更时不写库，更新时保留全部社区与游客数据。'),
    ),

    aboutCard({ eyebrow: '数据质量', title: '原表里的小毛病，页面先替你收拾' },
      h('div', { class: 'quality-grid quality-grid--about' },
        ...[
          ['缺地址', quality.missingAddress],
          ['缺推荐菜 / 品名', quality.missingDishOrItem],
          ['缺推荐人', quality.missingRecommender],
          ['未填店名', quality.unnamedPlaces],
          ['避雷重复', quality.duplicateWarningReports],
        ].map(([label, value]) => h('div', { class: 'quality-item' }, h('strong', {}, formatNumber(value)), h('span', {}, label))),
      ),
      qualityIssues.length
        ? h('div', { class: 'about-notes' },
          h('h3', {}, '原表维护者记录的问题'),
          h('ul', { class: 'note-list' }, ...qualityIssues.map((issue) => h('li', {},
            h('strong', {}, issue.issue),
            issue.scope ? h('span', {}, issue.scope) : null,
            issue.suggestion ? h('em', {}, `建议：${issue.suggestion}`) : null,
          ))),
        )
        : null,
    ),

    aboutCard({ eyebrow: '内容画像', title: '大家都在推荐什么' },
      h('div', { class: 'profile-list' },
        ...(stats.about?.contentProfile ?? []).map((p) => h('div', { class: 'profile-row' }, h('strong', {}, p.category), h('span', {}, p.examples))),
      ),
    ),

    aboutCard({ eyebrow: '下一步', title: '如果继续维护这张表' },
      h('ol', { class: 'next-step-list' }, ...(stats.about?.nextSteps ?? []).map((step) => h('li', {}, step.text))),
      h('div', { class: 'refresh-box' },
        h('p', {}, '自动同步与手动更新：'),
        h('pre', {}, h('code', {}, 'pnpm fetch:sheet\npnpm sync:db')),
        h('p', { class: 'refresh-note' }, '线上已支持定时自动增量同步（GitHub Actions 定时同步至 D1 / 付费 Workers Cron / Node 环境变量 SZMS_SYNC_INTERVAL_HOURS），管理员也可在「登录 / 工作台」点击立即检查并同步。手动运行 pnpm sync:db 会先自动备份并保留社区、评价与打卡数据；仅全新空库时使用 pnpm build:db。'),
      ),
    ),

    aboutCard({ eyebrow: '子表一览', title: `原始文档的 ${tabs.length} 个子表`, modifier: 'tabs' },
      h('div', { class: 'tab-grid' }, ...tabs.map((tab) => h('div', { class: 'tab-chip' },
        h('span', { class: 'tab-kind' }, TAB_KIND_LABELS[tab.kind] ?? '子表'),
        h('strong', {}, tab.name),
        h('small', {}, `${formatNumber(tab.cells)} 个单元格`),
      ))),
    ),
  )
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--about' })
  const content = h('div', { class: 'about-content' }, skeletonBlock({ lines: 6 }))
  container.append(pageRoot)
  pageRoot.append(
    subpageHead('数据说明', '关于这份数据', '这份网页把腾讯文档「深圳焚诀」整理成可检索的快照：来源、口径、质量和下一步，都摊开给你看。'),
    content,
  )

  async function load() {
    setChildren(content, skeletonBlock({ lines: 6 }))
    try {
      const [meta, stats] = await Promise.all([api.meta({ signal: ctx.signal }), api.stats({ signal: ctx.signal })])
      if (ctx.signal.aborted) return
      setChildren(content, buildAboutGrid(meta, stats))
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(content, errorState({ title: '数据说明加载失败', description: error?.message || '请稍后再试。', onRetry: () => { load() } }))
      ctx.markReady?.()
    }
  }

  load()
}
