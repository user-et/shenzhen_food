function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue
    if (Array.isArray(child)) {
      appendChildren(parent, child)
    } else if (child instanceof Node) {
      parent.appendChild(child)
    } else {
      parent.appendChild(document.createTextNode(String(child)))
    }
  }
}

/**
 * Create a DOM element with attributes, event listeners and child nodes.
 */
export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag)
  let hasPendingValue = false
  let pendingValue
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'class' || key === 'className') el.className = String(value)
    else if (key === 'style' && typeof value === 'object') {
      for (const [prop, raw] of Object.entries(value)) {
        if (raw === undefined || raw === null) continue
        if (prop.startsWith('--')) el.style.setProperty(prop, String(raw))
        else el.style[prop] = raw
      }
    } else if (key === 'dataset' && typeof value === 'object') Object.assign(el.dataset, value)
    else if (key === 'value') { hasPendingValue = true; pendingValue = value }
    else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'indeterminate') el[key] = Boolean(value)
    else if (key === 'textContent') el.textContent = String(value)
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2).toLowerCase(), value)
    else if (value === true) el.setAttribute(key, '')
    else el.setAttribute(key, String(value))
  }
  appendChildren(el, children)
  if (hasPendingValue) el.value = pendingValue
  return el
}

export function fragment(...children) {
  const node = document.createDocumentFragment()
  appendChildren(node, children)
  return node
}

export function clear(el) {
  el.replaceChildren()
  return el
}

export function setChildren(el, ...children) {
  el.replaceChildren()
  appendChildren(el, children)
  return el
}

export function debounce(fn, wait = 150) {
  let timer
  return (...args) => {
    clearTimeout(timer)
    timer = setTimeout(() => fn(...args), wait)
  }
}

export function isAbortError(error) {
  return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'
}

export function prefersReducedMotion() {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches ?? false
}

export function scrollIntoViewSmooth(el, block = 'start') {
  el?.scrollIntoView({ block, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
}

/**
 * Manage latest-wins AbortControllers tied to a parent route AbortSignal,
 * guaranteeing parent listener cleanup on completion or route abort.
 */
export function createRequestScope(parentSignal, onAbort) {
  let controller = null
  let cleanupParent = null
  let seq = 0

  const abortCurrent = () => {
    cleanupParent?.()
    cleanupParent = null
    controller?.abort()
    controller = null
  }

  parentSignal?.addEventListener('abort', () => {
    onAbort?.()
    abortCurrent()
  }, { once: true })

  return {
    next() {
      abortCurrent()
      const local = new AbortController()
      controller = local
      const id = ++seq
      const onParentAbort = () => local.abort()
      if (parentSignal?.aborted) {
        local.abort()
      } else if (parentSignal) {
        parentSignal.addEventListener('abort', onParentAbort, { once: true })
        cleanupParent = () => parentSignal.removeEventListener('abort', onParentAbort)
      }
      return {
        signal: local.signal,
        isCurrent: () => !local.signal.aborted && id === seq,
        done: () => {
          parentSignal?.removeEventListener('abort', onParentAbort)
          if (controller === local) {
            controller = null
            cleanupParent = null
          }
        },
      }
    },
    abort: abortCurrent,
  }
}
