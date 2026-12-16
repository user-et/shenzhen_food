let region = null

function ensureRegion() {
  if (region && document.body.contains(region)) return region
  region = document.createElement('div')
  region.className = 'toast-region'
  region.setAttribute('role', 'status')
  region.setAttribute('aria-live', 'polite')
  document.body.append(region)
  return region
}

/** Show a short announcement; never pass untrusted HTML as the message. */
export function toast(message, options = {}) {
  const host = ensureRegion()
  const node = document.createElement('div')
  node.className = `toast toast--${options.tone ?? 'info'}`
  node.textContent = message
  host.append(node)
  const duration = options.duration ?? 2200
  window.setTimeout(() => {
    node.classList.add('is-leaving')
    window.setTimeout(() => node.remove(), 180)
  }, duration)
}

export async function copyText(text, successMessage = '已复制') {
  const value = String(text ?? '')
  if (!value) {
    toast('没有可复制的文字', { tone: 'danger' })
    return false
  }
  try {
    await navigator.clipboard.writeText(value)
    toast(successMessage)
    return true
  } catch {
    try {
      const area = document.createElement('textarea')
      area.value = value
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.append(area)
      area.select()
      const ok = document.execCommand('copy')
      area.remove()
      toast(ok ? successMessage : '复制失败，请手动复制', { tone: ok ? 'info' : 'danger' })
      return ok
    } catch {
      toast('复制失败，请手动复制', { tone: 'danger' })
      return false
    }
  }
}
