import { h } from './lib/dom.js'
import { initThemeToggle } from './lib/theme.js'
import { createChrome } from './components/chrome.js'
import { createRouter } from './router.js'
import { onSessionChange, refreshSession } from './session.js'

const app = document.getElementById('app')
const boot = document.getElementById('boot')

if (app) {
  const chrome = createChrome()
  const main = h('main', { id: 'main', class: 'site-main', tabindex: '-1' })
  app.replaceChildren(chrome.header, main, chrome.bottomNav, chrome.footer)

  onSessionChange((user) => chrome.setAccount(user))
  initThemeToggle(chrome.header.querySelector('[data-theme-toggle]'))
  chrome.init()

  const router = createRouter({ main, chrome })
  router.start()
  refreshSession().catch(() => {})

  boot?.remove()
}
