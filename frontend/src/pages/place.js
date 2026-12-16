import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { categoryMeta, extraLabel, formatNumber, isDrinkOrSnack } from '../lib/format.js'
import { copyText, toast } from '../lib/toast.js'
import { feedbackTotals } from '../lib/feedback.js'
import { buildMapHref } from '../lib/map.js'
import { SOURCE_URL } from '../config.js'
import { placeCard } from '../components/placeCard.js'
import { errorState, emptyState } from '../components/states.js'

function detailSkeleton() {
  return h('div', { class: 'detail-skeleton', 'aria-hidden': 'true' },
    h('div', { class: 'detail-skeleton-cover skel-block' }),
    h('div', { class: 'detail-skeleton-grid' },
      h('div', { class: 'panel panel--skeleton' },
        h('div', { class: 'skeleton-line skeleton-line--title' }),
        h('div', { class: 'skeleton-line' }),
        h('div', { class: 'skeleton-line' }),
        h('div', { class: 'skeleton-line skeleton-line--short' }),
      ),
      h('div', { class: 'panel panel--skeleton' },
        h('div', { class: 'skeleton-line skeleton-line--title' }),
        h('div', { class: 'skeleton-line' }),
        h('div', { class: 'skeleton-line skeleton-line--short' }),
      ),
    ),
  )
}

function metaItem(label, value, iconName) {
  if (!value) return null
  return h('div', { class: 'detail-meta-item' },
    h('span', { class: 'detail-meta-label' }, iconName ? icon(iconName, 15) : null, label),
    h('span', { class: 'detail-meta-value' }, value),
  )
}

function feedbackGroup({ title, iconName, items, tone = 'neutral' }) {
  if (!items?.length) return null
  return h('div', { class: `feedback-group feedback-group--${tone}` },
    h('h3', { class: 'feedback-title' }, icon(iconName, 16), title),
    ...items.map((text) => h('p', { class: 'feedback-text' }, text)),
  )
}

function recommendationRecord(category, recommendation) {
  const extra = isDrinkOrSnack(category) ? recommendation.item : recommendation.dishes
  const extraName = extraLabel(category)
  return h('div', { class: 'feedback-group feedback-group--neutral' },
    h('h3', { class: 'feedback-title' }, recommendation.recommender || '群友推荐'),
    extra ? h('p', { class: 'feedback-text' }, `${extraName}：${extra}`) : null,
    ...recommendation.notes.map((text) => h('p', { class: 'feedback-text' }, text)),
    ...recommendation.goodNotes.map((text) => h('p', { class: 'feedback-text' }, `夯：${text}`)),
    ...recommendation.badNotes.map((text) => h('p', { class: 'feedback-text' }, `拉：${text}`)),
    ...recommendation.extraNotes.map((text) => h('p', { class: 'feedback-text' }, text)),
    recommendation.source
      ? h('p', { class: 'detail-hint' }, `来源：原表第 ${recommendation.source.row} 行`)
      : null,
  )
}

function warningLinked(report) {
  return h('div', { class: 'linked-warning' },
    h('div', { class: 'linked-warning-head' },
      icon('alert', 17),
      h('strong', {}, report.name),
      h('span', { class: 'pill pill--danger-soft' }, '避雷'),
    ),
    report.avoidDishes ? h('p', {}, `避雷菜：${report.avoidDishes}`) : null,
    report.feedback ? h('p', {}, report.feedback) : null,
    report.extra ? h('p', {}, report.extra) : null,
    report.reporter
      ? h('span', { class: 'linked-warning-foot' }, `—— ${report.reporter}${report.sourceRow ? `，第 ${report.sourceRow} 行` : '（网站投稿）'}`)
      : null,
  )
}

function shareButton(label, href) {
  return h('a', { class: 'btn btn-light', href, target: '_blank', rel: 'noopener noreferrer', title: '在百度地图查看' }, icon('mapPin', 15), label)
}

function buildDetail({ item, warnings, related, recommendations = [], onVote = null }) {
  const meta = categoryMeta(item.category)
  const extra = item.category === 'drink' || item.category === 'snack' ? item.item : item.dishes
  const extraName = extraLabel(item.category)
  const mapUrl = buildMapHref(item)
  const notesCount = item.notes.length + item.goodNotes.length + item.badNotes.length + item.extraNotes.length

  const breadcrumb = h('nav', { class: 'breadcrumb', 'aria-label': '面包屑' },
    h('a', { href: '/explore' }, '美食检索'),
    h('span', { class: 'breadcrumb-sep', 'aria-hidden': 'true' }, '/'),
    item.district
      ? h('a', { href: `/explore?district=${encodeURIComponent(item.district)}` }, item.district)
      : h('a', { href: `/explore?category=${encodeURIComponent(item.category)}` }, meta.label),
    h('span', { class: 'breadcrumb-sep', 'aria-hidden': 'true' }, '/'),
    h('span', { class: 'breadcrumb-current' }, item.name),
  )

  const feedback = feedbackTotals(item)
  const hasSource = Boolean(item.source?.tab && item.source?.row)

  const hero = h('header', { class: 'place-hero', dataset: { category: item.category } },
    h('div', { class: 'place-hero-copy' },
      h('p', { class: 'eyebrow eyebrow--light' }, meta.label, item.district ? ` · ${item.district}` : ''),
      h('h1', { class: 'place-title' }, item.name),
      h('div', { class: 'place-hero-tags' },
        item.warned ? h('span', { class: 'pill pill--danger' }, icon('alert', 14), '避雷') : null,
        item.recommendationCount > 1 ? h('span', { class: 'pill pill--glass' }, `${formatNumber(item.recommendationCount)} 条推荐`) : null,
        feedback.positive > 0 ? h('span', { class: 'pill pill--glass' }, icon('thumbsUp', 14), `夯 ${formatNumber(feedback.positive)}`) : null,
        feedback.negative > 0 ? h('span', { class: 'pill pill--glass' }, `拉 ${formatNumber(feedback.negative)}`) : null,
        feedback.checkins > 0 ? h('span', { class: 'pill pill--glass' }, `打卡 ${formatNumber(feedback.checkins)}`) : null,
      ),
      h('p', { class: 'place-hero-lead' }, extra
        ? `${extraName}：${extra}`
        : `${meta.description}。`),
      h('div', { class: 'place-actions' },
        h('button', { class: 'btn btn-light', type: 'button', onclick: () => copyText(item.name, '店名已复制') }, icon('copy', 15), '复制店名'),
        item.address
          ? h('button', { class: 'btn btn-light', type: 'button', onclick: () => copyText(item.address, '地址已复制') }, icon('copy', 15), '复制地址')
          : null,
        shareButton('地图里看看', mapUrl),
        h('button', { class: 'btn btn-light', type: 'button', onclick: () => copyText(location.href, '页面链接已复制') }, icon('share', 15), '分享'),
      ),
    ),
    h('div', { class: 'place-hero-art', 'aria-hidden': 'true' },
      h('span', { class: 'hero-glyph' }, item.name.slice(0, 1)),
      icon(meta.icon, 110),
      h('span', { class: 'place-hero-art-label' }, meta.short),
    ),
  )

  const infoCard = h('section', { class: 'detail-card' },
    h('h2', { class: 'detail-card-title' }, '基本信息'),
    h('div', { class: 'detail-meta' },
      metaItem(extraName, extra, 'utensils'),
      item.category === 'drink' || item.category === 'snack'
        ? metaItem('原价', item.price, 'wallet')
        : null,
      metaItem('位置 / 地址', item.address, 'mapPin'),
      metaItem('推荐人', item.recommender, 'users'),
      metaItem('分区', item.district, 'compass'),
    ),
    h('div', { class: 'detail-source' },
      icon('link', 14),
      h('span', {}, hasSource ? `原始记录：腾讯文档「${item.source.tab}」第 ${item.source.row} 行` : '来源：网站投稿（审核通过）'),
      hasSource ? h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener noreferrer' }, '看原表', icon('external', 13)) : null,
    ),
  )

  const voteButtons = []
  let voteBusy = false

  async function submitVote(value) {
    if (voteBusy) return
    voteBusy = true
    for (const node of voteButtons) node.disabled = true
    try {
      const result = await api.voteShop(item.id, value)
      toast(result.value === 0 ? '已取消你的评价' : `已评价为「${result.value === 1 ? '夯' : '拉'}」`)
      await onVote?.()
    } catch (error) {
      if (error?.status === 401) {
        toast('先登录再评价', { tone: 'info' })
        window.location.assign('/workspace')
        return
      }
      toast(error?.message || '评价失败，请稍后再试', { tone: 'danger' })
    } finally {
      voteBusy = false
      for (const node of voteButtons) {
        if (node.isConnected) node.disabled = false
      }
    }
  }

  function voteButton(value, label, iconName) {
    const selected = value === 1 ? item.liked : item.disliked
    const button = h('button', {
      class: `btn btn-soft vote-button vote-button--${value === 1 ? 'good' : 'bad'}${selected ? ' is-active' : ''}`,
      type: 'button',
      'data-vote': String(value),
      'aria-pressed': selected ? 'true' : 'false',
      title: '登录后评价；一人一店一票，可改选或取消',
      onclick: () => submitVote(value),
    }, icon(iconName, 16), label)
    voteButtons.push(button)
    return button
  }

  function voteRow() {
    return h('div', { class: 'vote-row' },
      h('span', { class: 'vote-label' }, '你的评价'),
      voteButton(1, '夯', 'thumbsUp'),
      voteButton(-1, '拉', 'thumbsDown'),
      h('span', { class: 'vote-note' }, '一人一店一票，可改选或取消'),
    )
  }

  const statCard = h('section', { class: 'detail-card' },
    h('h2', { class: 'detail-card-title' }, '群友互动'),
    h('div', { class: 'detail-stats' },
      h('div', { class: 'detail-stat' }, h('strong', {}, formatNumber(feedback.positive)), h('span', {}, '夯')),
      h('div', { class: 'detail-stat' }, h('strong', {}, formatNumber(feedback.negative)), h('span', {}, '拉')),
      h('div', { class: 'detail-stat' }, h('strong', {}, formatNumber(feedback.checkins)), h('span', {}, '打卡')),
    ),
    h('p', { class: 'detail-hint' }, '夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉；打卡 = 夯 + 拉。'),
    item.recommendationCount > 0 ? voteRow() : null,
  )

  const feedbackCard = h('section', { class: 'detail-card' },
    h('h2', { class: 'detail-card-title' }, item.recommendationCount > 1 ? '主推荐反馈' : '群友怎么说'),
    notesCount === 0
      ? h('p', { class: 'detail-empty-note' }, '这一条暂时没有更多备注，欢迎去原表补充。')
      : h('div', { class: 'feedback-list' },
        feedbackGroup({ title: '备注', iconName: 'quote', items: item.notes, tone: 'neutral' }),
        feedbackGroup({ title: '夯（推荐）', iconName: 'thumbsUp', items: item.goodNotes, tone: 'good' }),
        feedbackGroup({ title: '拉（不推荐）', iconName: 'alert', items: item.badNotes, tone: 'bad' }),
        feedbackGroup({ title: '补充反馈', iconName: 'info', items: item.extraNotes, tone: 'extra' }),
      ),
  )

  const recommendationCard = recommendations.length > 1
    ? h('section', { class: 'detail-card' },
      h('h2', { class: 'detail-card-title' }, `全部推荐记录（${recommendations.length}）`),
      h('div', { class: 'feedback-list' },
        ...recommendations.map((recommendation) => recommendationRecord(item.category, recommendation)),
      ),
    )
    : null

  const warningCard = warnings.length
    ? h('section', { class: 'detail-card detail-card--warn' },
      h('h2', { class: 'detail-card-title' }, icon('alert', 18), '相关避雷记录'),
      ...warnings.map((report) => warningLinked(report)),
    )
    : null

  const relatedSection = related.length
    ? h('section', { class: 'related-section' },
      h('div', { class: 'section-head' },
        h('div', {},
          h('h2', { class: 'section-title' }, '同类推荐'),
          h('p', { class: 'section-description' }, '同为这一带或同一板块的记录。'),
        ),
      ),
      h('div', { class: 'place-grid' }, ...related.map((entry) => placeCard(entry))),
    )
    : null

  return h('div', { class: 'place-detail-content' },
    breadcrumb,
    hero,
    h('div', { class: 'detail-layout' },
      h('div', { class: 'detail-main' }, feedbackCard, recommendationCard, warningCard),
      h('aside', { class: 'detail-side' }, infoCard, statCard),
    ),
    relatedSection,
  )
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--place' })
  container.append(pageRoot)
  const content = h('div', { class: 'place-content' }, detailSkeleton())
  pageRoot.append(content)

  let controller = null

  async function load({ silent = false } = {}) {
    controller?.abort()
    controller = new AbortController()
    if (ctx.signal.aborted) controller.abort()
    else ctx.signal.addEventListener('abort', () => controller.abort(), { once: true })
    if (!silent) setChildren(content, detailSkeleton())
    try {
      const result = await api.item(ctx.params.id, { signal: controller.signal })
      if (controller.signal.aborted) return
      ctx.setTitle(`${result.item.name} · 深圳焚诀`)
      setChildren(content, buildDetail({ ...result, onVote: () => load({ silent: true }) }))
    } catch (error) {
      if (isAbortError(error) || controller.signal.aborted) return
      if (silent) {
        toast('评价已提交，但刷新失败，请手动刷新页面。', { tone: 'info' })
        return
      }
      if (error?.status === 404) {
        setChildren(content, emptyState({
          iconName: 'compass',
          title: '找不到这条记录',
          description: '可能是链接输错了，或者这条记录已经被原表删除。',
          actionLabel: '回到美食检索',
          onAction: () => ctx.navigate('/explore'),
        }))
        return
      }
      setChildren(content, errorState({
        title: '这条记录加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: () => { load() },
      }))
    }
  }

  load()
}
