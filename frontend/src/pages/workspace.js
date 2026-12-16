import { api } from '../api.js'
import { h, isAbortError, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, categoryMeta, formatDateTime } from '../lib/format.js'
import { errorState, skeletonBlock } from '../components/states.js'
import { getUser, loginWithInvite, logout, refreshSession, roleLabel } from '../session.js'

const CATEGORY_KEYS = Object.keys(CATEGORY_META)
const KIND_LABELS = {
  new_shop: '新店 + 推荐',
  recommendation: '补充推荐',
  report: '避雷报告',
}
const STATUS_LABELS = {
  pending: '待审核',
  approved: '已通过',
  rejected: '已拒绝',
  withdrawn: '已撤回',
}
const TARGET_KIND_LABELS = {
  shop: '具体店铺',
  brand: '品牌级提醒',
  area: '范围级提醒',
}

function field(labelText, control, hint = '', wide = false) {
  return h('label', { class: `ws-field${wide ? ' ws-field--wide' : ''}` },
    h('span', { class: 'ws-field-label' }, labelText),
    control,
    hint ? h('span', { class: 'ws-hint' }, hint) : null,
  )
}

function textInput(name, options = {}) {
  return h('input', {
    class: 'ws-input',
    name,
    type: 'text',
    autocomplete: 'off',
    ...options,
  })
}

function textArea(name, options = {}) {
  return h('textarea', {
    class: 'ws-textarea',
    name,
    rows: 3,
    ...options,
  })
}

function selectInput(name, options, optionsList) {
  return h('select', { class: 'ws-input', name, ...options },
    ...optionsList.map(([value, label]) => h('option', { value }, label)),
  )
}

function lines(value) {
  return String(value ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

function noteLine(value) {
  return value && value.length ? value.join('；') : '—'
}

function shopOptionLabel(shop) {
  return `${shop.name} · ${categoryMeta(shop.category).label}${shop.district ? ` · ${shop.district}` : ' · 品牌级'}`
}

function actionCard(title, description, children) {
  return h('section', { class: 'detail-card workspace-card' },
    h('div', { class: 'ws-card-head' },
      h('h2', { class: 'detail-card-title' }, title),
      description ? h('p', { class: 'ws-hint' }, description) : null,
    ),
    ...children,
  )
}

function metaRow(label, value) {
  if (value === null || value === undefined || value === '') return null
  return h('li', { class: 'ws-meta-row' },
    h('span', { class: 'ws-meta-label' }, label),
    h('span', { class: 'ws-meta-value' }, value),
  )
}

function describePayload(submission) {
  const payload = submission.payload ?? {}
  const rows = []
  if (submission.kind === 'new_shop') {
    const shop = payload.shop ?? {}
    const rec = payload.recommendation ?? {}
    rows.push(
      metaRow('店铺', shop.name),
      metaRow('分类', categoryMeta(shop.category).label),
      metaRow('区域', shop.district || '未填'),
      metaRow('地址', shop.address || '—'),
      metaRow('范围', shop.scope === 'brand' ? '品牌级（无具体地址）' : '门店/分店'),
      metaRow('推荐', rec.extra),
      metaRow('价格', rec.price),
      metaRow('备注', noteLine([...(rec.notes ?? []), ...(rec.goodNotes ?? []), ...(rec.badNotes ?? []), ...(rec.extraNotes ?? [])])),
    )
  } else if (submission.kind === 'recommendation') {
    rows.push(
      metaRow('店铺', payload.shopName || payload.shopId || '—'),
      metaRow('推荐', payload.extra),
      metaRow('价格', payload.price),
      metaRow('备注', noteLine([...(payload.notes ?? []), ...(payload.goodNotes ?? []), ...(payload.badNotes ?? []), ...(payload.extraNotes ?? [])])),
    )
  } else if (submission.kind === 'report') {
    rows.push(
      metaRow('类型', TARGET_KIND_LABELS[payload.targetKind] || payload.targetKind || '—'),
      metaRow('目标', payload.targetLabel || payload.shopId || '—'),
      metaRow('地址', payload.address),
      metaRow('避雷菜', payload.avoidDishes),
      metaRow('反馈', payload.feedback),
      metaRow('补充', payload.extra),
    )
  }
  return h('ul', { class: 'ws-meta-list' }, ...rows.filter(Boolean))
}

function statusLabel(status) {
  return STATUS_LABELS[status] || status || '未知'
}

function submissionCard(submission, { viewer, allowReview = false }) {
  const isPending = submission.status === 'pending'
  const canAct = viewer.role === 'admin' || submission.submitterId !== viewer.id
  const reviewForm = allowReview && isPending && canAct
    ? (() => {
        const note = textInput('reviewNote', { placeholder: '审核备注（可选）', maxlength: 500 })
        const errorBox = h('p', { class: 'ws-error', role: 'alert' })
        const approve = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '通过')
        const reject = h('button', { class: 'btn btn-soft', type: 'button' }, icon('x', 16), '拒绝')
        let busy = false
        async function decide(decision) {
          if (busy) return
          busy = true
          errorBox.textContent = ''
          approve.disabled = true
          reject.disabled = true
          try {
            await api.reviewSubmission(submission.id, decision, note.value)
            window.location.reload()
          } catch (error) {
            errorBox.textContent = error?.message || '审核失败，请稍后再试。'
            approve.disabled = false
            reject.disabled = false
            busy = false
          }
        }
        approve.addEventListener('click', () => decide('approve'))
        reject.addEventListener('click', () => decide('reject'))
        return h('div', { class: 'ws-review-box' },
          field('审核备注', note, '', true),
          h('div', { class: 'ws-actions' }, approve, reject),
          errorBox,
        )
      })()
    : null

  const selfNote = allowReview && isPending && !canAct
    ? h('p', { class: 'ws-hint' }, '审核员不能审核自己的投稿，请让其他审核员或管理员处理。')
    : null

  const decision = submission.reviewerName
    ? h('p', { class: 'ws-hint' }, `审核：${submission.reviewerName} · ${formatDateTime(submission.reviewedAt)}${submission.decisionNote ? ` · ${submission.decisionNote}` : ''}`)
    : null

  return h('article', { class: 'ws-item' },
    h('div', { class: 'ws-item-head' },
      h('div', { class: 'ws-item-title' },
        h('span', { class: 'ws-kind' }, KIND_LABELS[submission.kind] || submission.kind),
        h('span', { class: `ws-status ws-status--${submission.status}` }, statusLabel(submission.status)),
      ),
      h('span', { class: 'ws-hint' }, `${submission.submitterName || '未知用户'} · ${formatDateTime(submission.createdAt)}`),
    ),
    describePayload(submission),
    selfNote,
    decision,
    reviewForm,
  )
}

function loginCard() {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('users', 16), '登录')
  const form = h('form', { class: 'ws-form ws-form--single' },
    field('邀请码', textInput('code', { required: true, autocomplete: 'off', spellcheck: false, placeholder: 'szms-…' }),
      '一人一码，由管理员生成；邀请码失效后请联系管理员。', true),
    h('div', { class: 'ws-actions' }, button),
    errorBox,
  )
  let busy = false
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    errorBox.textContent = ''
    button.disabled = true
    try {
      await loginWithInvite(new FormData(form).get('code'))
      window.location.assign('/workspace')
    } catch (error) {
      errorBox.textContent = error?.message || '登录失败，请检查邀请码。'
      button.disabled = false
      busy = false
    }
  })
  return actionCard('用邀请码登录', '浏览不需要登录；投稿、审核和管理账号需要登录。', [form])
}

function bindForm({ form, button, errorBox, successBox, payload, request }) {
  let busy = false
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    errorBox.textContent = ''
    successBox.textContent = ''
    button.disabled = true
    try {
      await request(payload())
      successBox.textContent = '已提交，等待审核。'
      window.setTimeout(() => window.location.reload(), 900)
    } catch (error) {
      errorBox.textContent = error?.message || '提交失败，请稍后再试。'
      button.disabled = false
      busy = false
    }
  })
}

function newShopForm(meta) {
  const scope = selectInput('scope', {}, [['branch', '门店 / 分店'], ['brand', '品牌级（饮品/零食，无具体地址）']])
  const address = textInput('address', { placeholder: '例如：福保地铁站附近' })
  const addressField = field('地址', address, '品牌级可以留空。', true)
  scope.addEventListener('change', () => {
    const brand = scope.value === 'brand'
    addressField.hidden = brand
    address.disabled = brand
  })

  const extra = textInput('extra', { required: true, placeholder: '例如：招牌牛肉饭 / 金桔柠檬' })
  const form = h('form', { class: 'ws-form' },
    field('店铺名称', textInput('name', { required: true, maxlength: 120, placeholder: '例如：XX 肠粉' }), '', true),
    field('分类', selectInput('category', {}, CATEGORY_KEYS.map((key) => [key, CATEGORY_META[key].label]))),
    field('区域', selectInput('district', {}, [['', '未指定'], ...meta.districts.map((district) => [district.name, district.name])])),
    field('范围', scope),
    addressField,
    field('推荐菜 / 品名 / 主要业务', extra, '审核通过后会成为店铺的第一条推荐。', true),
    field('价格', textInput('price', { placeholder: '例如：12 元 / 人均 30' })),
    field('备注与推荐理由（每行一条）', textArea('notes', { placeholder: '写一句真实的推荐理由' }), '', true),
  )
  const successBox = h('p', { class: 'ws-success', role: 'status' })
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('sparkle', 16), '提交新店')
  form.append(h('div', { class: 'ws-actions' }, button), successBox, errorBox)
  bindForm({
    form, button, errorBox, successBox,
    payload: () => {
      const data = new FormData(form)
      return {
        shop: {
          name: data.get('name'),
          category: data.get('category'),
          district: data.get('district') || null,
          address: data.get('address') || null,
          scope: data.get('scope'),
        },
        recommendation: {
          extra: data.get('extra'),
          price: data.get('price'),
          notes: lines(data.get('notes')),
        },
      }
    },
    request: (payload) => api.createSubmission('new_shop', payload),
  })
  return form
}

function shopSelect(options, name = 'shopId') {
  return selectInput(name, { required: true },
    [['', '请选择店铺'], ...options.shops
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
      .map((shop) => [shop.id, shopOptionLabel(shop)])],
  )
}

function recommendationForm(options) {
  const form = h('form', { class: 'ws-form' },
    field('店铺', shopSelect(options), '只列出普通可检索店铺；黑榜-only 店铺不在普通推荐入口。', true),
    field('推荐菜 / 品名 / 主要业务', textInput('extra', { required: true, placeholder: '例如：新出的芒果冰' }), '', true),
    field('价格', textInput('price', { placeholder: '例如：18 元' })),
    field('备注与推荐理由（每行一条）', textArea('notes', { placeholder: '写一句真实的推荐理由' }), '', true),
  )
  const successBox = h('p', { class: 'ws-success', role: 'status' })
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('thumbsUp', 16), '提交推荐')
  form.append(h('div', { class: 'ws-actions' }, button), successBox, errorBox)
  bindForm({
    form, button, errorBox, successBox,
    payload: () => {
      const data = new FormData(form)
      return {
        shopId: data.get('shopId'),
        extra: data.get('extra'),
        price: data.get('price'),
        notes: lines(data.get('notes')),
      }
    },
    request: (payload) => api.createSubmission('recommendation', payload),
  })
  return form
}

function reportForm(options) {
  const targetKind = selectInput('targetKind', {}, Object.entries(TARGET_KIND_LABELS))
  const shopField = field('店铺', shopSelect(options), '', true)
  const targetLabelField = field('品牌 / 范围名称', textInput('targetLabel', { placeholder: '例如：深圳所有某连锁 / 某地铁站附近' }), '', true)
  const targetAddressField = field('范围说明（可选）', textInput('address', { placeholder: '例如：地铁站所有的新疆烧烤' }), '', true)
  const syncTarget = () => {
    const shop = targetKind.value === 'shop'
    shopField.hidden = !shop
    targetLabelField.hidden = shop
    targetAddressField.hidden = shop
    shopField.querySelector('select').disabled = !shop
    targetLabelField.querySelector('input').disabled = shop
    targetAddressField.querySelector('input').disabled = shop
  }
  targetKind.addEventListener('change', syncTarget)
  syncTarget()

  const form = h('form', { class: 'ws-form' },
    field('提醒类型', targetKind),
    shopField,
    targetLabelField,
    targetAddressField,
    field('避雷菜（可选）', textInput('avoidDishes', { placeholder: '例如：某道菜' }), '', true),
    field('具体反馈', textArea('feedback', { placeholder: '写清楚发生了什么；证据越具体越好' }), '', true),
    field('补充（可选）', textArea('extra', { placeholder: '价格、时间、同行人数等' }), '', true),
  )
  const successBox = h('p', { class: 'ws-success', role: 'status' })
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('alert', 16), '提交避雷')
  form.append(h('div', { class: 'ws-actions' }, button), successBox, errorBox)
  bindForm({
    form, button, errorBox, successBox,
    payload: () => {
      const data = new FormData(form)
      const kind = data.get('targetKind')
      return {
        targetKind: kind,
        shopId: kind === 'shop' ? data.get('shopId') : undefined,
        targetLabel: kind === 'shop' ? undefined : data.get('targetLabel'),
        address: kind === 'shop' ? undefined : data.get('address'),
        avoidDishes: data.get('avoidDishes'),
        feedback: data.get('feedback'),
        extra: data.get('extra'),
      }
    },
    request: (payload) => api.createSubmission('report', payload),
  })
  return form
}

function detailsBlock(title, summaryText, form, open = false) {
  return h('details', { class: 'ws-details', open },
    h('summary', {},
      h('span', { class: 'ws-details-title' }, title),
      h('span', { class: 'ws-details-summary' }, summaryText),
    ),
    h('div', { class: 'ws-details-body' }, form),
  )
}

function contributeSection(meta, options) {
  return actionCard('投稿 / 补充', '新店、推荐和避雷都会先进入审核；审核通过后才会进入公开页面。', [
    detailsBlock('新增店铺', '带上第一条推荐', newShopForm(meta), true),
    detailsBlock('补充推荐', '给已有店铺再加一条群友记录', recommendationForm(options)),
    detailsBlock('避雷报告', '给具体店铺或品牌/范围提醒', reportForm(options)),
  ])
}

function reviewSection(user, submissions) {
  const pending = submissions.filter((submission) => submission.status === 'pending')
  const items = pending.length
    ? pending.map((submission) => submissionCard(submission, { viewer: user, allowReview: true }))
    : [h('p', { class: 'ws-hint' }, '目前没有待审核的投稿。')]
  return actionCard(`待审核（${pending.length}）`, '审核员不能审核自己的投稿；管理员可以审核自己的投稿。', [
    h('div', { class: 'ws-list' }, ...items),
  ])
}

function mySubmissionsSection(user, submissions) {
  const mine = submissions.filter((submission) => submission.submitterId === user.id)
  const items = mine.length
    ? mine.map((submission) => submissionCard(submission, { viewer: user, allowReview: false }))
    : [h('p', { class: 'ws-hint' }, user.role === 'member' ? '你还没有投稿。' : '你还没有投稿。')]
  return actionCard(`我的投稿（${mine.length}）`, '', [h('div', { class: 'ws-list' }, ...items)])
}

function userList(users) {
  if (!users.length) return h('p', { class: 'ws-hint' }, '还没有用户。')
  return h('ul', { class: 'ws-user-list' },
    ...users.map((user) => h('li', { class: 'ws-user' },
      h('div', { class: 'ws-user-main' },
        h('strong', {}, user.displayName),
        h('span', { class: `ws-role ws-role--${user.role}` }, roleLabel(user.role)),
      ),
      h('span', { class: 'ws-hint' },
        user.invite
          ? `${user.invite.label || '邀请码'} · ${user.invite.active ? '有效' : '已失效'}${user.invite.lastUsedAt ? ` · 最近使用 ${formatDateTime(user.invite.lastUsedAt)}` : ''}`
          : '没有有效邀请码',
      ),
    )),
  )
}

function adminUsersSection(users) {
  const result = h('div', { class: 'ws-code-result', 'aria-live': 'polite' })
  const userListBox = h('div', { class: 'ws-user-list-box' }, userList(users))
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('users', 16), '生成用户与邀请码')
  const form = h('form', { class: 'ws-form' },
    field('显示名称', textInput('displayName', { required: true, maxlength: 80, placeholder: '例如：群友小王' })),
    field('角色', selectInput('role', {}, [['member', '成员'], ['reviewer', '审核员'], ['admin', '管理员']])),
    field('邀请码备注（可选）', textInput('label', { maxlength: 200, placeholder: '例如：2026 秋季审核员' })),
    h('div', { class: 'ws-actions' }, button),
    errorBox,
  )

  let busy = false
  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    if (busy) return
    busy = true
    errorBox.textContent = ''
    button.disabled = true
    try {
      const data = new FormData(form)
      const created = await api.adminCreateUser({
        displayName: data.get('displayName'),
        role: data.get('role'),
        label: data.get('label') || '',
      })
      const copyButton = h('button', {
        class: 'btn btn-soft',
        type: 'button',
        onclick: async () => {
          try {
            await navigator.clipboard.writeText(created.inviteCode)
            copyButton.textContent = '已复制'
          } catch {
            copyButton.textContent = '请手动选中复制'
          }
        },
      }, icon('copy', 16), '复制邀请码')
      result.replaceChildren(
        h('div', { class: 'ws-code-panel' },
          h('p', { class: 'ws-code-title' }, `${created.user.displayName} · ${roleLabel(created.user.role)}`),
          h('code', { class: 'ws-code', tabindex: '0' }, created.inviteCode),
          h('div', { class: 'ws-actions' }, copyButton),
          h('p', { class: 'ws-hint' }, '邀请码明文只显示这一次；刷新页面后不能再次查看。请现在保存并交给对方。'),
        ),
      )
      form.reset()
      try {
        const next = await api.adminUsers()
        setChildren(userListBox, userList(next.users))
      } catch {
        // The code has already been issued; the list can refresh on the next page load.
      }
      button.disabled = false
      busy = false
    } catch (error) {
      errorBox.textContent = error?.message || '创建失败，请稍后再试。'
      button.disabled = false
      busy = false
    }
  })

  return actionCard('用户与邀请码', '每个人一条邀请码；管理员创建后，邀请码明文只显示一次。', [
    form,
    result,
    h('h3', { class: 'ws-subheading' }, '已有用户'),
    userListBox,
  ])
}

function accountCard(user) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-soft', type: 'button' }, icon('arrowLeft', 16), '退出登录')
  let busy = false
  button.addEventListener('click', async () => {
    if (busy) return
    busy = true
    button.disabled = true
    errorBox.textContent = ''
    try {
      await logout()
      window.location.assign('/workspace')
    } catch (error) {
      errorBox.textContent = error?.message || '退出失败，请稍后再试。'
      button.disabled = false
      busy = false
    }
  })
  return h('section', { class: 'detail-card workspace-card ws-account-card' },
    h('div', { class: 'ws-account-top' },
      h('span', { class: 'ws-avatar', 'aria-hidden': 'true' }, icon('users', 22)),
      h('div', { class: 'ws-account-main' },
        h('h2', { class: 'detail-card-title' }, user.displayName),
        h('p', { class: 'ws-hint' }, `${roleLabel(user.role)} · 账号正常`),
      ),
      h('div', { class: 'ws-account-actions' }, button),
    ),
    errorBox,
  )
}

function workspaceBody(user, meta, options, submissions, users) {
  const sections = [accountCard(user)]
  if (user.role === 'admin') sections.push(adminUsersSection(users))
  if (user.role === 'admin' || user.role === 'reviewer') sections.push(reviewSection(user, submissions))
  sections.push(contributeSection(meta, options))
  sections.push(mySubmissionsSection(user, submissions))
  return sections
}

function loadingBlock() {
  return h('div', { class: 'ws-loading' }, skeletonBlock({ lines: 4 }), skeletonBlock({ lines: 4 }))
}

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--workspace' })
  const body = h('div', { class: 'ws-body' }, loadingBlock())
  container.append(pageRoot)
  pageRoot.append(
    h('header', { class: 'subpage-head' },
      h('p', { class: 'eyebrow' }, '群友工作台'),
      h('h1', {}, '登录 / 工作台'),
      h('p', { class: 'page-lead' }, '浏览随便逛，不用登录。投稿、审核和管理账号在这里。'),
    ),
    body,
  )

  async function load() {
    setChildren(body, loadingBlock())
    try {
      await refreshSession()
      if (ctx.signal.aborted) return
      const user = getUser()
      if (!user) {
        setChildren(body, loginCard())
        return
      }
      const [meta, options, submissionsResult, userResult] = await Promise.all([
        api.meta({ signal: ctx.signal }),
        api.shopOptions({ signal: ctx.signal }),
        api.submissions({}, { signal: ctx.signal }),
        user.role === 'admin' ? api.adminUsers({ signal: ctx.signal }) : Promise.resolve({ users: [] }),
      ])
      if (ctx.signal.aborted) return
      setChildren(body, ...workspaceBody(user, meta, options, submissionsResult.submissions, userResult.users))
    } catch (error) {
      if (isAbortError(error) || ctx.signal.aborted) return
      setChildren(body, errorState({
        title: '工作台加载失败',
        description: error?.message || '请稍后再试。',
        onRetry: load,
      }))
    }
  }

  load()
}
