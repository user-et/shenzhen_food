import { h } from './dom.js'

export function subpageHead(eyebrow, title, lead) {
  return h('header', { class: 'subpage-head' },
    h('p', { class: 'eyebrow' }, eyebrow),
    h('h1', {}, title),
    lead ? h('p', { class: 'page-lead' }, lead) : null,
  )
}

export function sectionHead({ id, title, description, action } = {}) {
  return h('div', { class: 'section-head' },
    h('div', {},
      h('h2', { class: 'section-title', id }, title),
      description ? h('p', { class: 'section-description' }, description) : null,
    ),
    action ?? null,
  )
}

/**
 * Lazy-load the "今天吃什么" modal on demand so randomPicker.js stays out of
 * initial route bundles.
 */
export function createPickerLauncher(getMeta, signal) {
  let promise = null
  return async (trigger) => {
    try {
      promise ??= import('../components/randomPicker.js')
      const module = await promise
      if (signal?.aborted) return
      module.openRandomPicker({ trigger, meta: getMeta?.() ?? null, signal })
    } catch (error) {
      promise = null
      console.error('[szms] random picker failed:', error)
    }
  }
}

export function coveredUrbanDistrictCount(districts = []) {
  return (districts ?? []).filter((district) => {
    const isUrban = typeof district.kind === 'string' && district.kind
      ? district.kind === 'district'
      : district.name !== '深圳市外' && district.name !== '深汕合作区'
    return isUrban && Number(district.count) > 0
  }).length
}

/**
 * Guard an async UI button/form action against double-submission while
 * disabling buttons and surfacing errors cleanly.
 */
export function createBusyRunner({ buttons, errorBox = null, fallbackError = '操作失败，请稍后再试。', onError = null, releaseOnSuccess = true } = {}) {
  let busy = false
  const getButtons = () => (typeof buttons === 'function' ? buttons() : buttons).filter(Boolean)
  const setDisabled = (next) => {
    for (const button of getButtons()) {
      if (button.isConnected) button.disabled = next
    }
  }
  return async (task, callFallback) => {
    if (busy) return false
    busy = true
    if (errorBox) errorBox.textContent = ''
    setDisabled(true)
    let ok = false
    try {
      await task()
      ok = true
      return true
    } catch (error) {
      const fallback = callFallback || fallbackError
      if (onError) onError(error, fallback)
      else if (errorBox) errorBox.textContent = error?.message || fallback
      return false
    } finally {
      if (!ok || releaseOnSuccess) {
        busy = false
        setDisabled(false)
      }
    }
  }
}
