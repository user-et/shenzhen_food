/**
 * Tiny hyperscript helpers. Text is appended with textContent / createTextNode,
 * so data from the sheet never becomes markup.
 */
export function appendChildren(parent, children) {
  for (const child of children) {
    if (child === null || child === undefined || child === false || child === true) continue
    if (Array.isArray(child)) {
      appendChildren(parent, child)
    } else if (child instanceof Node) {
      parent.append(child)
    } else {
      parent.append(document.createTextNode(String(child)))
    }
  }
}

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag)
  const props = attrs ?? {}
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue
    if (key === 'class' || key === 'className') {
      el.className = String(value)
    } else if (key === 'style' && typeof value === 'object') {
      for (const [prop, raw] of Object.entries(value)) {
        if (raw === undefined || raw === null) continue
        if (prop.startsWith('--')) el.style.setProperty(prop, String(raw))
        else el.style[prop] = raw
      }
    } else if (key === 'dataset' && typeof value === 'object') {
      Object.assign(el.dataset, value)
    } else if (key === 'value') {
      el.value = value
    } else if (key === 'checked' || key === 'disabled' || key === 'selected' || key === 'indeterminate') {
      el[key] = Boolean(value)
    } else if (key === 'textContent') {
      el.textContent = String(value)
    } else if (key.startsWith('on') && typeof value === 'function') {
      el.addEventListener(key.slice(2).toLowerCase(), value)
    } else if (value === true) {
      el.setAttribute(key, '')
    } else {
      el.setAttribute(key, String(value))
    }
  }
  appendChildren(el, children)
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
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false
}
