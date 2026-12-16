const STORAGE_KEY = 'szms-theme'

export function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light'
}

export function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light'
  document.documentElement.dataset.theme = next
  document.documentElement.style.colorScheme = next
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) meta.setAttribute('content', next === 'dark' ? '#17110d' : '#f5efe4')
  return next
}

function storedTheme() {
  try {
    const value = localStorage.getItem(STORAGE_KEY)
    return value === 'light' || value === 'dark' ? value : null
  } catch {
    return null
  }
}

export function initThemeToggle(button) {
  if (!button) return
  const media = window.matchMedia?.('(prefers-color-scheme: dark)')
  const paint = () => {
    const dark = currentTheme() === 'dark'
    button.setAttribute('aria-label', dark ? '切换到浅色模式' : '切换到深色模式')
    button.setAttribute('aria-pressed', String(dark))
    button.title = dark ? '切换到浅色模式' : '切换到深色模式'
  }
  button.addEventListener('click', () => {
    const next = currentTheme() === 'dark' ? 'light' : 'dark'
    applyTheme(next)
    try { localStorage.setItem(STORAGE_KEY, next) } catch { /* storage unavailable */ }
    paint()
  })
  media?.addEventListener?.('change', (event) => {
    if (storedTheme()) return
    applyTheme(event.matches ? 'dark' : 'light')
    paint()
  })
  paint()
}
