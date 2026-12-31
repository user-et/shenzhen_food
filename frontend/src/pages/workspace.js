import { api } from '../api.js'
import { createRequestScope, h, isAbortError, scrollIntoViewSmooth, setChildren } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { CATEGORY_META, categoryMeta, formatDateTime } from '../lib/format.js'
import { copyText, toast } from '../lib/toast.js'
import { createBusyRunner, subpageHead } from '../lib/page.js'
import { errorState, skeletonBlock } from '../components/states.js'
import { createPager } from '../components/pager.js'
import { getUser, loginWithInvite, logout, refreshSession, roleLabel } from '../session.js'
import { isWechatBrowser, pickWechatChannel, wechatChannelHint } from '../lib/auth.js'

const CATEGORY_KEYS = Object.keys(CATEGORY_META)
const BRAND_CATEGORIES = new Set(['drink', 'snack'])
const KIND_LABELS = { new_shop: '新店 + 推荐', recommendation: '补充推荐', report: '避雷报告' }
const ROLE_OPTIONS = [['member', '成员'], ['reviewer', '审核员'], ['admin', '管理员']]
const STATUS_LABELS = { pending: '待审核', approved: '已通过', rejected: '已拒绝', withdrawn: '已撤回' }
const TARGET_KIND_LABELS = { shop: '具体店铺', brand: '品牌级提醒', area: '范围级提醒' }
const WECHAT_BOUND_LABELS = { service_account: '微信内', website_app: '网站扫码' }
const USER_PAGE_SIZE = 10

const WECHAT_ERROR_MESSAGES = {
  state_invalid: '微信登录状态已失效，请重新发起登录。',
  wechat_not_configured: '微信登录暂未配置。',
  access_denied: '微信授权未完成，请重试。',
  wechat_exchange_failed: '微信授权校验失败，请稍后再试。',
  invalid_invite: '邀请码无效或已失效。',
  account_inactive: '账号已停用，请联系管理员。',
  wechat_identity_conflict: '该微信关联了多个账号或已绑定其他身份，请联系管理员。',
  wechat_already_bound: '该账号已绑定微信，请直接用微信登录，或先登录后绑定。',
  wechat_account_in_use: '这个微信已绑定其他账号。',
  wechat_unionid_in_use: '这个微信已关联其他账号。',
  bind_session_mismatch: '登录状态发生变化，请重新登录后再绑定。',
  wechat_failed: '微信登录失败，请重试。',
}

const wechatErrorMessage = (code) => WECHAT_ERROR_MESSAGES[code] || '微信登录未完成，请重试。'
const field = (label, control, hint = '', wide = false) => h('label', { class: `ws-field${wide ? ' ws-field--wide' : ''}` },
  h('span', { class: 'ws-field-label' }, label), control, hint ? h('span', { class: 'ws-hint' }, hint) : null)
const textInput = (name, opts = {}) => h('input', { class: 'ws-input', name, type: 'text', autocomplete: 'off', ...opts })
const textArea = (name, opts = {}) => h('textarea', { class: 'ws-textarea', name, rows: 3, ...opts })
const selectInput = (name, opts, list) => h('select', { class: 'ws-input', name, ...opts }, ...list.map(([v, l]) => h('option', { value: v }, l)))
const lines = (v) => String(v ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
const noteLine = (v) => (v?.length ? v.join('；') : '—')
const actionCard = (title, desc, children) => h('section', { class: 'detail-card workspace-card' },
  h('div', { class: 'ws-card-head' }, h('h2', { class: 'detail-card-title' }, title), desc ? h('p', { class: 'ws-hint' }, desc) : null),
  ...children)
const metaRow = (label, value) => ((value === null || value === undefined || value === '')
  ? null
  : h('li', { class: 'ws-meta-row' }, h('span', { class: 'ws-meta-label' }, label), h('span', { class: 'ws-meta-value' }, value)))

function createCopyButton(code, idleText = '复制登录码', toastText = '登录码已复制') {
  const label = h('span', {}, idleText)
  return h('button', {
    class: 'btn btn-soft',
    type: 'button',
    onclick: async () => { label.textContent = (await copyText(code, toastText)) ? '已复制' : '请手动选中复制' },
  }, icon('copy', 16), label)
}

const codePanel = (title, code, hint) => h('div', { class: 'ws-code-panel' },
  h('p', { class: 'ws-code-title' }, title),
  h('code', { class: 'ws-code', tabindex: '0' }, code),
  h('div', { class: 'ws-actions' }, createCopyButton(code)),
  h('p', { class: 'ws-hint' }, hint),
)

function describePayload(sub) {
  const p = sub.payload ?? {}
  const joinNotes = (obj) => noteLine([...(obj.notes ?? []), ...(obj.goodNotes ?? []), ...(obj.badNotes ?? []), ...(obj.extraNotes ?? [])])
  const rows = sub.kind === 'new_shop'
    ? [
      metaRow('店铺', p.shop?.name),
      metaRow('分类', categoryMeta(p.shop?.category).label),
      metaRow('区域', p.shop?.district || '未填'),
      metaRow('地址', p.shop?.address || '—'),
      metaRow('范围', p.shop?.scope === 'brand' ? '品牌级（无具体地址）' : '门店/分店'),
      metaRow('推荐', p.recommendation?.extra),
      metaRow('价格', p.recommendation?.price),
      metaRow('备注', joinNotes(p.recommendation ?? {})),
    ]
    : sub.kind === 'recommendation'
      ? [metaRow('店铺', p.shopName || p.shopId || '—'), metaRow('推荐', p.extra), metaRow('价格', p.price), metaRow('备注', joinNotes(p))]
      : sub.kind === 'report'
        ? [
          metaRow('类型', TARGET_KIND_LABELS[p.targetKind] || p.targetKind || '—'),
          metaRow('目标', p.targetLabel || p.shopId || '—'),
          metaRow('地址', p.address),
          metaRow('避雷菜', p.avoidDishes),
          metaRow('反馈', p.feedback),
          metaRow('补充', p.extra),
        ]
        : []
  return h('ul', { class: 'ws-meta-list' }, ...rows.filter(Boolean))
}

function submissionCard(sub, { allowReview = false, onReviewed = null } = {}) {
  let reviewForm = null
  if (allowReview && sub.status === 'pending') {
    const note = textInput('reviewNote', { placeholder: '审核备注（可选）', maxlength: 500 })
    const errorBox = h('p', { class: 'ws-error', role: 'alert' })
    const approve = h('button', { class: 'btn btn-primary', type: 'button' }, icon('check', 16), '通过')
    const reject = h('button', { class: 'btn btn-soft', type: 'button' }, icon('x', 16), '拒绝')
    const run = createBusyRunner({ buttons: [approve, reject], errorBox, fallbackError: '审核失败，请稍后再试。', releaseOnSuccess: false })
    const decide = (decision) => run(async () => {
      await api.reviewSubmission(sub.id, decision, note.value)
      toast(decision === 'approve' ? '已通过审核' : '已拒绝该投稿')
      await onReviewed?.()
    })
    approve.addEventListener('click', () => decide('approve'))
    reject.addEventListener('click', () => decide('reject'))
    reviewForm = h('div', { class: 'ws-review-box' }, field('审核备注', note, '', true), h('div', { class: 'ws-actions' }, approve, reject), errorBox)
  }

  return h('article', { class: 'ws-item' },
    h('div', { class: 'ws-item-head' },
      h('div', { class: 'ws-item-title' },
        h('span', { class: 'ws-kind' }, KIND_LABELS[sub.kind] || sub.kind),
        h('span', { class: `ws-status ws-status--${sub.status}` }, STATUS_LABELS[sub.status] || sub.status || '未知'),
      ),
      h('span', { class: 'ws-hint' }, `${sub.submitterName || '未知用户'} · ${formatDateTime(sub.createdAt)}`),
    ),
    describePayload(sub),
    sub.reviewerName ? h('p', { class: 'ws-hint' }, `审核：${sub.reviewerName} · ${formatDateTime(sub.reviewedAt)}${sub.decisionNote ? ` · ${sub.decisionNote}` : ''}`) : null,
    reviewForm,
  )
}

function loginCard(providers = { wechat: {} }, authError = '', { onLoggedIn } = {}) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' }, authError ? wechatErrorMessage(authError) : '')
  const codeInput = textInput('code', { spellcheck: 'false', placeholder: '邀请码' })
  const wechat = providers?.wechat ?? {}
  const channel = pickWechatChannel(providers, navigator.userAgent)
  const serviceOnlyHint = !channel && wechat.service_account && !wechat.website_app && !isWechatBrowser(navigator.userAgent)
    ? '微信登录需要在微信客户端内打开本页；也可以先用邀请码登录。' : ''
  const inviteButton = h('button', { class: channel ? 'btn btn-soft' : 'btn btn-primary', type: 'submit' }, icon('users', 16), '用邀请码登录')
  const wechatButton = channel ? h('button', { class: 'btn btn-primary', type: 'button' }, icon('link', 16), '微信登录') : null
  const form = h('form', { class: 'ws-form ws-form--single' },
    field('邀请码', codeInput, '直接登录时填写；用微信登录时也填这里，可绑定对应角色。', true),
    channel ? h('p', { class: 'ws-hint' }, `微信登录：${wechatChannelHint(channel)}。`) : null,
    serviceOnlyHint ? h('p', { class: 'ws-hint' }, serviceOnlyHint) : null,
    h('div', { class: 'ws-actions' }, wechatButton, inviteButton),
    errorBox,
  )
  const run = createBusyRunner({ buttons: [wechatButton, inviteButton], errorBox, releaseOnSuccess: false })

  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const code = codeInput.value.trim()
    if (!code) { errorBox.textContent = '请输入邀请码。'; codeInput.focus(); return }
    run(async () => { await loginWithInvite(code); toast('登录成功'); await onLoggedIn?.() }, '登录失败，请检查邀请码。')
  })
  wechatButton?.addEventListener('click', () => run(async () => {
    const result = await api.startWechat({ channel, inviteCode: codeInput.value.trim() })
    window.location.assign(result.url)
  }, '微信登录发起失败，请稍后再试。'))
  return actionCard('登录', '浏览、打卡和给推荐点夯/拉不需要登录；写文字评价、投稿、审核和管理账号需要登录。', [form])
}

function createSubmissionForm({ fields, submitIcon, submitLabel, kind, buildPayload, onSubmitted, onReset = null }) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon(submitIcon, 16), submitLabel)
  const form = h('form', { class: 'ws-form' }, ...fields, h('div', { class: 'ws-actions' }, button), errorBox)
  if (onReset) form.addEventListener('reset', () => queueMicrotask(onReset))
  const run = createBusyRunner({ buttons: [button], errorBox, fallbackError: '提交失败，请稍后再试。', releaseOnSuccess: false })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    run(async () => {
      await api.createSubmission(kind, buildPayload(new FormData(form)))
      form.reset()
      toast('已提交，等待审核')
      await onSubmitted?.()
    })
  })
  return form
}

const shopSelect = (options) => selectInput('shopId', { required: true }, [
  ['', '请选择店铺'],
  ...(options.shops ?? []).slice().sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'))
    .map((s) => [s.id, `${s.name} · ${categoryMeta(s.category).label}${s.district ? ` · ${s.district}` : ' · 品牌级'}`]),
])

function contributeSection(meta, options, { onSubmitted } = {}) {
  const category = selectInput('category', {}, CATEGORY_KEYS.map((k) => [k, CATEGORY_META[k].label]))
  const district = selectInput('district', {}, [['', '未指定'], ...(meta.districts ?? []).map((d) => [d.name, d.name])])
  const districtField = field('区域', district)
  const scope = selectInput('scope', {}, [['branch', '门店 / 分店'], ['brand', '品牌级（饮品/零食，无具体地址）']])
  const brandOption = scope.querySelector('option[value="brand"]')
  const address = textInput('address', { placeholder: '例如：福保地铁站附近' })
  const addressField = field('地址', address, '品牌级可以留空。', true)
  const syncShopScope = () => {
    const allowBrand = BRAND_CATEGORIES.has(category.value)
    if (brandOption) brandOption.disabled = !allowBrand
    if (!allowBrand && scope.value === 'brand') scope.value = 'branch'
    const isBrand = scope.value === 'brand'
    addressField.hidden = districtField.hidden = address.disabled = district.disabled = isBrand
    if (isBrand) district.value = ''
  }
  category.addEventListener('change', syncShopScope)
  scope.addEventListener('change', syncShopScope)
  syncShopScope()

  const newShop = createSubmissionForm({
    kind: 'new_shop', submitIcon: 'sparkle', submitLabel: '提交新店', onSubmitted, onReset: syncShopScope,
    fields: [
      field('店铺名称', textInput('name', { required: true, maxlength: 120, placeholder: '例如：XX 肠粉' }), '', true),
      field('分类', category),
      districtField,
      field('范围', scope),
      addressField,
      field('推荐菜 / 品名 / 主要业务', textInput('extra', { required: true, placeholder: '例如：招牌牛肉饭 / 金桔柠檬' }), '审核通过后会成为店铺的第一条推荐。', true),
      field('价格', textInput('price', { placeholder: '例如：12 元 / 人均 30' })),
      field('备注与推荐理由（每行一条）', textArea('notes', { placeholder: '写一句真实的推荐理由' }), '', true),
    ],
    buildPayload: (data) => {
      const nextScope = data.get('scope')
      return {
        shop: {
          name: data.get('name'), category: data.get('category'), scope: nextScope,
          district: nextScope === 'brand' ? null : (data.get('district') || null),
          address: nextScope === 'brand' ? null : (data.get('address') || null),
        },
        recommendation: { extra: data.get('extra'), price: data.get('price'), notes: lines(data.get('notes')) },
      }
    },
  })

  const addRec = createSubmissionForm({
    kind: 'recommendation', submitIcon: 'thumbsUp', submitLabel: '提交推荐', onSubmitted,
    fields: [
      field('店铺', shopSelect(options), '只列出普通可检索店铺；黑榜-only 店铺不在普通推荐入口。', true),
      field('推荐菜 / 品名 / 主要业务', textInput('extra', { required: true, placeholder: '例如：新出的芒果冰' }), '', true),
      field('价格', textInput('price', { placeholder: '例如：18 元' })),
      field('备注与推荐理由（每行一条）', textArea('notes', { placeholder: '写一句真实的推荐理由' }), '', true),
    ],
    buildPayload: (data) => ({ shopId: data.get('shopId'), extra: data.get('extra'), price: data.get('price'), notes: lines(data.get('notes')) }),
  })

  const targetKind = selectInput('targetKind', {}, Object.entries(TARGET_KIND_LABELS))
  const shopField = field('店铺', shopSelect(options), '', true)
  const targetLabelInput = textInput('targetLabel', { placeholder: '例如：深圳所有某连锁 / 某地铁站附近' })
  const targetLabelField = field('品牌 / 范围名称', targetLabelInput, '', true)
  const targetAddressInput = textInput('address', { placeholder: '例如：地铁站所有的新疆烧烤' })
  const targetAddressField = field('范围说明（可选）', targetAddressInput, '', true)
  const shopControl = shopField.querySelector('select')
  const syncTarget = () => {
    const shop = targetKind.value === 'shop'
    shopField.hidden = !shop
    targetLabelField.hidden = targetAddressField.hidden = shop
    shopControl.disabled = !shop
    shopControl.required = shop
    targetLabelInput.disabled = targetAddressInput.disabled = shop
    targetLabelInput.required = !shop
  }
  targetKind.addEventListener('change', syncTarget)
  syncTarget()

  const addReport = createSubmissionForm({
    kind: 'report', submitIcon: 'alert', submitLabel: '提交避雷', onSubmitted, onReset: syncTarget,
    fields: [
      field('提醒类型', targetKind), shopField, targetLabelField, targetAddressField,
      field('避雷菜（可选）', textInput('avoidDishes', { placeholder: '例如：某道菜' }), '', true),
      field('具体反馈', textArea('feedback', { placeholder: '写清楚发生了什么；证据越具体越好' }), '', true),
      field('补充（可选）', textArea('extra', { placeholder: '价格、时间、同行人数等' }), '', true),
    ],
    buildPayload: (data) => {
      const kind = data.get('targetKind')
      return {
        targetKind: kind,
        shopId: kind === 'shop' ? data.get('shopId') : undefined,
        targetLabel: kind === 'shop' ? undefined : data.get('targetLabel'),
        address: kind === 'shop' ? undefined : data.get('address'),
        avoidDishes: data.get('avoidDishes'), feedback: data.get('feedback'), extra: data.get('extra'),
      }
    },
  })

  const detailsBlock = (title, summaryText, form, open = false) => h('details', { class: 'ws-details', open },
    h('summary', {}, h('span', { class: 'ws-details-title' }, title), h('span', { class: 'ws-details-summary' }, summaryText)),
    h('div', { class: 'ws-details-body' }, form))

  return actionCard('投稿 / 补充', '新店、推荐和避雷都会先进入审核；审核通过后才会进入公开页面。', [
    detailsBlock('新增店铺', '带上第一条推荐', newShop, true),
    detailsBlock('补充推荐', '给已有店铺再加一条群友记录', addRec),
    detailsBlock('避雷报告', '给具体店铺或品牌/范围提醒', addReport),
  ])
}

function inviteStatusText(invite) {
  if (!invite) return '没有备用登录码'
  let stateText = '有效'
  if (!invite.active) stateText = '已失效'
  else if (invite.expiresAt) {
    const ms = Date.parse(invite.expiresAt)
    if (!Number.isFinite(ms)) stateText = '已失效'
    else if (ms <= Date.now()) stateText = '已过期'
  }
  return `${invite.label || '登录码'} · ${stateText}${invite.lastUsedAt ? ` · 最近使用 ${formatDateTime(invite.lastUsedAt)}` : ''}`
}

const isInviteUsable = (invite) => Boolean(invite?.active) && (!invite.expiresAt || (Number.isFinite(Date.parse(invite.expiresAt)) && Date.parse(invite.expiresAt) > Date.now()))

function adminUsersSection(users, viewerId = null, { signal, onOwnRoleChanged } = {}) {
  const result = h('div', { class: 'ws-code-result', 'aria-live': 'polite' })
  const listError = h('p', { class: 'ws-error', role: 'alert' })
  const userListBox = h('div', { class: 'ws-user-list-box' })
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  let currentUsers = users
  let currentPage = 1

  const button = h('button', { class: 'btn btn-primary', type: 'submit' }, icon('users', 16), '生成用户与邀请码')
  const form = h('form', { class: 'ws-form' },
    field('显示名称', textInput('displayName', { required: true, maxlength: 80, placeholder: '例如：群友小王' })),
    field('角色', selectInput('role', {}, ROLE_OPTIONS)),
    field('邀请码备注（可选）', textInput('label', { maxlength: 200, placeholder: '例如：2026 秋季审核员' })),
    h('div', { class: 'ws-actions' }, button),
    errorBox,
  )

  const refreshUsers = async () => {
    const next = await api.adminUsers({ signal })
    if (!signal?.aborted) renderUserList(next.users ?? [])
  }

  function renderUserList(nextUsers, { scrollToList = false } = {}) {
    currentUsers = nextUsers
    const totalPages = Math.max(1, Math.ceil(currentUsers.length / USER_PAGE_SIZE))
    currentPage = Math.min(Math.max(1, currentPage), totalPages)
    const start = (currentPage - 1) * USER_PAGE_SIZE
    const pageUsers = currentUsers.slice(start, start + USER_PAGE_SIZE)
    const pager = createPager({
      page: currentPage, totalPages,
      onChange: (page) => { currentPage = page; renderUserList(currentUsers, { scrollToList: true }) },
    })

    const listNode = pageUsers.length
      ? h('ul', { class: 'ws-user-list' }, ...pageUsers.map((u) => {
        const roleSelect = selectInput('role', { 'aria-label': `设置 ${u.displayName} 的角色`, value: u.role }, ROLE_OPTIONS)
        const saveRole = h('button', { class: 'btn btn-soft', type: 'button' }, '保存角色')
        const hasActiveCode = isInviteUsable(u.invite)
        const actionLabel = hasActiveCode ? '重置登录码' : '生成登录码'
        const resetBtn = h('button', { class: 'btn btn-soft', type: 'button', 'aria-label': `${actionLabel}：${u.displayName}` }, icon('clock', 15), actionLabel)
        const runRole = createBusyRunner({ buttons: [saveRole], errorBox: listError, fallbackError: '操作失败，请稍后再试。', releaseOnSuccess: false })
        const runReset = createBusyRunner({ buttons: [resetBtn], errorBox: listError, fallbackError: '操作失败，请稍后再试。' })
        saveRole.addEventListener('click', () => runRole(async () => {
          await api.adminUpdateUserRole(u.id, roleSelect.value)
          toast('角色已更新')
          if (u.id === viewerId) { await onOwnRoleChanged?.(); return }
          await refreshUsers()
        }))
        resetBtn.addEventListener('click', () => {
          if (hasActiveCode && !window.confirm('重置后原来的登录码会立即失效，确定继续吗？')) return
          runReset(async () => {
            const generated = await api.adminResetLoginCode(u.id)
            result.replaceChildren(codePanel(`${u.displayName} · 登录码`, generated.inviteCode, '旧登录码已失效；新码只显示这一次，请现在保存并交给对方。'))
            try { await refreshUsers() } catch { listError.textContent = '登录码已重置，但用户列表刷新失败；请刷新页面查看最新状态。' }
          })
        })
        return h('li', { class: 'ws-user' },
          h('div', { class: 'ws-user-main' }, h('strong', {}, u.displayName), h('span', { class: `ws-role ws-role--${u.role}` }, roleLabel(u.role))),
          h('span', { class: 'ws-hint' }, inviteStatusText(u.invite)),
          h('div', { class: 'ws-user-controls' }, roleSelect, saveRole, resetBtn),
        )
      }))
      : h('p', { class: 'ws-hint' }, '还没有用户。')

    setChildren(userListBox,
      currentUsers.length ? h('p', { class: 'ws-hint ws-user-summary' }, `共 ${currentUsers.length} 位成员 · 第 ${currentPage} / ${totalPages} 页`) : null,
      listNode,
      pager ? h('div', { class: 'ws-user-pager' }, pager) : null,
    )
    if (scrollToList) {
      scrollIntoViewSmooth(userListBox)
      userListBox.querySelector('.pager .pg[aria-current="page"]')?.focus({ preventScroll: true })
    }
  }

  renderUserList(users)

  const runCreate = createBusyRunner({ buttons: [button], errorBox, fallbackError: '创建失败，请稍后再试。' })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    runCreate(async () => {
      const data = new FormData(form)
      const created = await api.adminCreateUser({ displayName: data.get('displayName'), role: data.get('role'), label: data.get('label') || '' })
      result.replaceChildren(codePanel(
        `${created.user.displayName} · ${roleLabel(created.user.role)}`,
        created.inviteCode,
        '登录码明文只显示这一次；刷新页面后不能再次查看。请现在保存并交给对方。',
      ))
      form.reset()
      try { await refreshUsers() } catch { /* code issued; list updates on next load */ }
    })
  })

  return actionCard('用户与登录码', '管理员可以创建角色账号、修改已有用户的角色，也可以为用户生成或重置登录码；至少保留一名管理员。', [
    form, result, h('h3', { class: 'ws-subheading' }, '已有用户'), userListBox, listError,
  ])
}

function accountCard(user, providers = { wechat: {} }, authError = '', { onLoggedOut } = {}) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' }, authError ? wechatErrorMessage(authError) : '')
  const logoutBtn = h('button', { class: 'btn btn-soft', type: 'button' }, icon('arrowLeft', 16), '退出登录')
  const runLogout = createBusyRunner({ buttons: [logoutBtn], errorBox, fallbackError: '退出失败，请稍后再试。', releaseOnSuccess: false })
  logoutBtn.addEventListener('click', () => runLogout(async () => { await logout(); toast('已退出登录'); await onLoggedOut?.() }))

  const wechat = providers?.wechat ?? {}
  const boundChannels = user.wechatChannels ?? []
  const channel = pickWechatChannel(providers, navigator.userAgent)
  let wechatSection = null
  if (wechat.service_account || wechat.website_app) {
    const parts = [h('h3', { class: 'ws-subheading' }, '微信登录')]
    if (boundChannels.length) parts.push(h('p', { class: 'ws-hint' }, `已绑定：${boundChannels.map((c) => WECHAT_BOUND_LABELS[c] || c).join('、')}`))
    if (channel) {
      if (boundChannels.includes(channel)) {
        parts.push(h('p', { class: 'ws-hint' }, `当前环境可用的微信登录已绑定（${wechatChannelHint(channel)}）。`))
      } else {
        const bindBtn = h('button', { class: 'btn btn-soft', type: 'button' }, icon('link', 16), '绑定微信')
        const runBind = createBusyRunner({ buttons: [bindBtn], errorBox, fallbackError: '发起绑定失败，请稍后再试。', releaseOnSuccess: false })
        bindBtn.addEventListener('click', () => runBind(async () => {
          const result = await api.startWechat({ channel, mode: 'bind' })
          window.location.assign(result.url)
        }))
        parts.push(h('p', { class: 'ws-hint' }, `当前环境可使用：${wechatChannelHint(channel)}。`), h('div', { class: 'ws-actions' }, bindBtn))
      }
    } else if (wechat.service_account) {
      parts.push(h('p', { class: 'ws-hint' }, '微信登录需要在微信客户端内打开本页。'))
    }
    wechatSection = h('div', { class: 'ws-account-section' }, ...parts)
  }

  let hasLoginCode = Boolean(user.hasLoginCode)
  const codeStatus = h('p', { class: 'ws-hint' }, hasLoginCode
    ? '已启用备用登录码；如果忘记，可以在这里重置，旧码会立即失效。'
    : '未生成备用登录码。需要时再生成，生成后只显示一次。')
  const codeBtn = h('button', { class: 'btn btn-soft', type: 'button' }, icon('clock', 16), hasLoginCode ? '重置备用登录码' : '生成备用登录码')
  const codeResult = h('div', { class: 'ws-code-result', 'aria-live': 'polite' })
  const runCode = createBusyRunner({ buttons: [codeBtn], errorBox, fallbackError: '生成备用登录码失败，请稍后再试。' })
  codeBtn.addEventListener('click', () => {
    if (hasLoginCode && !window.confirm('重置后原来的备用登录码会立即失效，确定继续吗？')) return
    runCode(async () => {
      const generated = await api.generateLoginCode()
      hasLoginCode = true
      codeStatus.textContent = '已启用备用登录码；如果忘记，可以在这里重置，旧码会立即失效。'
      codeBtn.replaceChildren(icon('clock', 16), '重置备用登录码')
      codeResult.replaceChildren(codePanel('备用登录码', generated.inviteCode, '这个登录码只显示这一次；刷新后不能再次查看。请保存好，或在忘记时重新生成。'))
    })
  })

  return h('section', { class: 'detail-card workspace-card ws-account-card' },
    h('div', { class: 'ws-account-top' },
      h('span', { class: 'ws-avatar', 'aria-hidden': 'true' }, icon('users', 22)),
      h('div', { class: 'ws-account-main' },
        h('h2', { class: 'detail-card-title' }, user.displayName),
        h('p', { class: 'ws-hint' }, `${roleLabel(user.role)} · 账号正常`),
      ),
      h('div', { class: 'ws-account-actions' }, logoutBtn),
    ),
    errorBox,
    wechatSection,
    h('div', { class: 'ws-account-section' }, h('h3', { class: 'ws-subheading' }, '备用登录码'), codeStatus, h('div', { class: 'ws-actions' }, codeBtn), codeResult),
  )
}

function adminReviewsSection(reviews, { signal } = {}) {
  const errorBox = h('p', { class: 'ws-error', role: 'alert' })
  const listBox = h('div', { class: 'ws-list' })
  const renderList = (items) => setChildren(listBox, ...(items.length
    ? items.map((r) => {
      const hidden = r.status === 'hidden'
      const btn = h('button', { class: 'btn btn-soft', type: 'button' }, icon(hidden ? 'check' : 'x', 16), hidden ? '恢复公开' : '隐藏')
      const run = createBusyRunner({ buttons: [btn], errorBox, fallbackError: '修改评价状态失败，请稍后再试。', releaseOnSuccess: false })
      btn.addEventListener('click', () => run(async () => {
        await api.setReviewVisibility(r.id, !hidden)
        const next = await api.adminReviews({ signal })
        if (!signal?.aborted) renderList(next.reviews ?? [])
      }))
      return h('article', { class: 'ws-item' },
        h('div', { class: 'ws-item-head' },
          h('div', { class: 'ws-item-title' },
            h('span', { class: 'ws-kind' }, '用户评价'),
            h('span', { class: `ws-status ws-status--${r.status}` }, hidden ? '已隐藏' : '公开'),
          ),
          h('span', { class: 'ws-hint' }, `${r.userName || '未知用户'} · ${formatDateTime(r.updatedAt)}`),
        ),
        h('p', { class: 'ws-hint' }, h('a', { href: `/place/${encodeURIComponent(r.shopId)}` }, r.shopName)),
        h('p', { class: 'ws-review-content' }, r.content),
        h('div', { class: 'ws-actions' }, btn),
      )
    })
    : [h('p', { class: 'ws-hint' }, '还没有用户评价。')]))
  renderList(reviews)
  return actionCard(`用户评价（${reviews.length}）`, '立即公开；隐藏只影响公开页面，作者仍能看到并修改。', [listBox, errorBox])
}

const loadingBlock = () => h('div', { class: 'ws-loading' }, skeletonBlock({ lines: 4 }), skeletonBlock({ lines: 4 }))

export function render(container, ctx) {
  const pageRoot = h('div', { class: 'page container page--workspace' })
  const body = h('div', { class: 'ws-body' }, loadingBlock())
  container.append(pageRoot)
  pageRoot.append(
    subpageHead('群友工作台', '登录 / 工作台', '浏览、打卡和给推荐点夯/拉随便逛，不用登录。写文字评价、投稿、审核和管理账号在这里。'),
    body,
  )

  const requests = createRequestScope(ctx.signal)

  async function load({ silent = false } = {}) {
    if (ctx.signal.aborted) return
    const req = requests.next()
    if (!silent) setChildren(body, loadingBlock())
    try {
      await refreshSession({ throwOnError: true })
      if (!req.isCurrent()) return
      const user = getUser()
      const authError = new URL(window.location.href).searchParams.get('wechat_error') || ''
      if (!user) {
        const providers = await api.authProviders({ signal: req.signal }).catch((err) => {
          if (isAbortError(err) || !req.isCurrent()) throw err
          return { wechat: {} }
        })
        if (!req.isCurrent()) return
        setChildren(body, loginCard(providers, authError, {
          onLoggedIn: async () => {
            if (ctx.signal.aborted) return
            if (window.location.pathname !== '/workspace' || window.location.search) ctx.syncUrl('/workspace', { replace: true })
            await load()
          },
        }))
        ctx.markReady?.()
        return
      }
      const isAdmin = user.role === 'admin'
      const [meta, options, subRes, userRes, revRes, providers, syncBundle] = await Promise.all([
        api.meta({ signal: req.signal }),
        api.shopOptions({ signal: req.signal }),
        api.submissions({}, { signal: req.signal }),
        isAdmin ? api.adminUsers({ signal: req.signal }) : { users: [] },
        isAdmin ? api.adminReviews({ signal: req.signal }) : { reviews: [] },
        api.authProviders({ signal: req.signal }).catch((err) => {
          if (isAbortError(err) || !req.isCurrent()) throw err
          return { wechat: {} }
        }),
        isAdmin
          ? Promise.all([
            import('../components/adminSyncCard.js'),
            api.adminSyncStatus({ signal: req.signal }).then(
              (data) => ({ data, error: null }),
              (error) => { if (isAbortError(error) || !req.isCurrent()) throw error; return { data: null, error } },
            ),
          ])
          : null,
      ])
      if (!req.isCurrent()) return
      const submissions = subRes.submissions ?? []
      const pending = submissions.filter((s) => s.status === 'pending')
      const mine = submissions.filter((s) => s.submitterId === user.id)
      const onChanged = () => load({ silent: true })
      const sections = [
        accountCard(user, providers, authError, { onLoggedOut: () => load() }),
        ...(isAdmin ? [
          syncBundle?.[0].createAdminSyncCard(syncBundle[1], { signal: ctx.signal }),
          adminUsersSection(userRes.users ?? [], user.id, { signal: ctx.signal, onOwnRoleChanged: () => load() }),
          adminReviewsSection(revRes.reviews ?? [], { signal: ctx.signal }),
        ] : []),
        ...(isAdmin || user.role === 'reviewer' ? [
          actionCard(`待审核（${pending.length}）`, '审核通过后会进入公开页面；审核动作会写入审计日志。', [
            h('div', { class: 'ws-list' }, ...(pending.length ? pending.map((s) => submissionCard(s, { allowReview: true, onReviewed: onChanged })) : [h('p', { class: 'ws-hint' }, '目前没有待审核的投稿。')])),
          ]),
        ] : []),
        contributeSection(meta, options, { onSubmitted: onChanged }),
        actionCard(`我的投稿（${mine.length}）`, '', [
          h('div', { class: 'ws-list' }, ...(mine.length ? mine.map((s) => submissionCard(s)) : [h('p', { class: 'ws-hint' }, '你还没有投稿。')])),
        ]),
      ].filter(Boolean)
      setChildren(body, ...sections)
      ctx.markReady?.()
    } catch (error) {
      if (isAbortError(error) || !req.isCurrent()) return
      if (silent) { toast('操作已完成，但刷新工作台失败，请手动刷新页面。', { tone: 'info' }); return }
      setChildren(body, errorState({ title: '工作台加载失败', description: error?.message || '请稍后再试。', onRetry: () => { load() } }))
      ctx.markReady?.()
    } finally {
      req.done()
    }
  }

  load()
}
