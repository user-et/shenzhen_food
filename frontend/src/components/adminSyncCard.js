import { api } from '../api.js'
import { h, isAbortError } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { formatDateTime } from '../lib/format.js'
import { toast } from '../lib/toast.js'
import { formatSyncError, formatSyncSummary, shortHash, syncStatusLabel, syncStatusTone } from '../lib/syncSummary.js'

const metaRow = (label, value) => ((value === null || value === undefined || value === '')
  ? null
  : h('li', { class: 'ws-meta-row' }, h('span', { class: 'ws-meta-label' }, label), h('span', { class: 'ws-meta-value' }, value)))

/**
 * Lazy-loaded admin card for Tencent Sheet incremental sync status and triggers.
 * Imported dynamically from workspace.js only when user.role === 'admin'.
 */
export function createAdminSyncCard(initialState = { data: null, error: null }, { signal } = {}) {
  let status = initialState?.data ?? null
  let busy = false

  const panel = h('div', { class: 'ws-sync-panel' })
  const errorBox = h('p', { class: 'ws-error ws-sync-feedback', role: 'alert' })
  const successBox = h('p', { class: 'ws-success ws-sync-feedback', role: 'status' })
  const syncBtn = h('button', { class: 'btn btn-primary', type: 'button', dataset: { syncAction: 'trigger' } }, icon('sparkle', 16), '立即检查并同步')
  const refreshBtn = h('button', { class: 'btn btn-soft', type: 'button', dataset: { syncAction: 'refresh' } }, icon('clock', 15), '刷新状态')

  if (initialState?.error) errorBox.textContent = formatSyncError(initialState.error)

  const setButtonsBusy = (next) => {
    busy = next
    const running = Boolean(status?.inProgress)
    syncBtn.disabled = next || running
    refreshBtn.disabled = next
    syncBtn.replaceChildren(icon('sparkle', 16), next ? '正在检查并同步…' : (running ? '后台同步中…' : '立即检查并同步'))
  }

  function renderPanel() {
    if (!status) {
      panel.replaceChildren(h('p', { class: 'ws-hint' }, '尚未获取到同步状态；可点击「刷新状态」重试。'))
      setButtonsBusy(busy)
      return
    }
    const tone = syncStatusTone(status.lastStatus, { inProgress: status.inProgress })
    const summaryText = formatSyncSummary(status.lastSummary)
    const rows = [
      metaRow('源文档 ID', status.docId || '默认'),
      metaRow('自动同步', status.autoSyncEnabled ? '已开启' : '未开启（支持手动触发或 GitHub Actions 定时同步）'),
      metaRow('最近检查', status.lastCheckedAt ? formatDateTime(status.lastCheckedAt) : '尚未检查'),
      metaRow('最近同步', status.lastSyncedAt ? formatDateTime(status.lastSyncedAt) : '尚未同步'),
      metaRow('内容哈希', shortHash(status.sourceContentHash)),
      summaryText ? metaRow('上次变更', summaryText) : null,
      status.lastError ? metaRow('上次错误', status.lastError) : null,
      metaRow('可选能力', [status.r2Configured ? 'R2 备份已配' : 'R2 未配', status.cookieConfigured ? '登录态已配' : '公开只读抓取'].join(' · ')),
    ].filter(Boolean)

    panel.replaceChildren(
      h('div', { class: 'ws-sync-head' },
        h('div', { class: 'ws-item-title' },
          h('span', { class: 'ws-kind' }, '同步状态'),
          h('span', { class: `ws-status ws-status--sync-${tone}` }, syncStatusLabel(status.lastStatus, { inProgress: status.inProgress })),
        ),
        status.lastCheckedAt ? h('span', { class: 'ws-hint' }, `检查于 ${formatDateTime(status.lastCheckedAt)}`) : null,
      ),
      h('ul', { class: 'ws-meta-list' }, ...rows),
    )
    setButtonsBusy(busy)
  }

  const refreshStatus = async ({ silent = false } = {}) => {
    try {
      const next = await api.adminSyncStatus({ signal })
      if (signal?.aborted) return
      status = next
      if (!silent) errorBox.textContent = ''
      renderPanel()
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return
      if (!silent) errorBox.textContent = formatSyncError(error)
    }
  }

  refreshBtn.addEventListener('click', async () => {
    if (busy) return
    errorBox.textContent = ''
    successBox.textContent = ''
    setButtonsBusy(true)
    await refreshStatus()
    if (!signal?.aborted) setButtonsBusy(false)
  })

  syncBtn.addEventListener('click', async () => {
    if (busy || status?.inProgress) return
    errorBox.textContent = ''
    successBox.textContent = ''
    setButtonsBusy(true)
    try {
      const result = await api.adminTriggerSync({}, { signal })
      if (signal?.aborted) return
      if (result.status === 'unchanged' || result.skipped) {
        successBox.textContent = '腾讯文档暂无内容变更，已跳过写入。'
        toast('源文档无变更，已是最新')
      } else {
        const diff = formatSyncSummary(result.summary)
        successBox.textContent = diff ? `增量同步完成：${diff}。` : '增量同步完成。'
        toast('腾讯文档增量同步完成')
      }
      status = {
        ...(status ?? {}),
        docId: result.docId ?? status?.docId,
        inProgress: false,
        sourceContentHash: result.contentHash ?? status?.sourceContentHash,
        lastCheckedAt: result.checkedAt ?? status?.lastCheckedAt,
        lastSyncedAt: result.syncedAt ?? status?.lastSyncedAt,
        lastStatus: result.status ?? 'synced',
        lastSummary: result.summary ?? status?.lastSummary,
        lastError: null,
      }
      renderPanel()
      await refreshStatus({ silent: true })
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) return
      const msg = formatSyncError(error)
      errorBox.textContent = msg
      toast(msg, { tone: 'danger' })
      await refreshStatus({ silent: true })
    } finally {
      if (!signal?.aborted) setButtonsBusy(false)
    }
  })

  renderPanel()
  return h('section', { class: 'detail-card workspace-card', dataset: { adminSync: 'true' } },
    h('div', { class: 'ws-card-head' },
      h('h2', { class: 'detail-card-title' }, '腾讯文档同步'),
      h('p', { class: 'ws-hint' }, '检查原表内容哈希并执行增量同步；无变更零写入，更新时保留全部用户、审核、评价与游客打卡数据。'),
    ),
    panel,
    h('div', { class: 'ws-sync-actions' }, syncBtn, refreshBtn),
    successBox,
    errorBox,
  )
}
