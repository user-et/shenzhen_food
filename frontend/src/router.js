import { render as renderHome } from './pages/home.js'
import { render as renderExplore } from './pages/explore.js'
import { render as renderPlace } from './pages/place.js'
import { render as renderWarnings } from './pages/warnings.js'
import { render as renderTips } from './pages/tips.js'
import { render as renderDashboard } from './pages/dashboard.js'
import { render as renderAbout } from './pages/about.js'
import { render as renderWorkspace } from './pages/workspace.js'
import { render as renderNotFound } from './pages/notFound.js'
import { prefersReducedMotion } from './lib/dom.js'

const ROUTES = [
  { name: 'home', pattern: /^\/$/, render: renderHome, title: '深圳焚诀 · 深圳本地美食检索' },
  { name: 'explore', pattern: /^\/explore\/?$/, render: renderExplore, title: '美食检索 · 深圳焚诀' },
  { name: 'place', pattern: /^\/place\/([^/]+)\/?$/, render: renderPlace, title: '店铺详情 · 深圳焚诀', param: 'id' },
  { name: 'warnings', pattern: /^\/warnings\/?$/, render: renderWarnings, title: '避雷榜 · 深圳焚诀' },
  { name: 'tips', pattern: /^\/tips\/?$/, render: renderTips, title: '干饭省钱攻略 · 深圳焚诀' },
  { name: 'dashboard', pattern: /^\/dashboard\/?$/, render: renderDashboard, title: '数据看板 · 深圳焚诀' },
  { name: 'about', pattern: /^\/about\/?$/, render: renderAbout, title: '数据说明 · 深圳焚诀' },
  { name: 'workspace', pattern: /^\/(?:workspace|login)\/?$/, render: renderWorkspace, title: '登录 / 工作台 · 深圳焚诀' },
]

const NOT_FOUND_TITLE = '页面走丢了 · 深圳焚诀'

function matchRoute(pathname) {
  for (const route of ROUTES) {
    const match = route.pattern.exec(pathname)
    if (!match) continue
    const params = {}
    if (route.param && match[1] !== undefined) {
      try { params[route.param] = decodeURIComponent(match[1]) } catch { params[route.param] = match[1] }
    }
    return { route, params }
  }
  return null
}

/**
 * Client-side navigation over the History API. Query updates inside a page
 * call syncUrl() so the page can keep its state; a full render is only needed
 * for a different route or when the user navigates back/forward.
 */
export function createRouter({ main, chrome }) {
  let navigation = null
  let firstRender = true
  let clickListenerBound = false

  function renderRoute() {
    navigation?.abort()
    const controller = new AbortController()
    navigation = controller

    const pathname = window.location.pathname
    const search = window.location.search
    const url = new URL(window.location.href)
    const matched = matchRoute(pathname)
    const routeName = matched?.route.name ?? 'notFound'
    const title = matched?.route.title ?? NOT_FOUND_TITLE

    document.title = title
    document.body.dataset.route = routeName
    window.scrollTo(0, 0)
    chrome.setRoute(routeName)

    main.replaceChildren()
    const shouldFocus = !firstRender
    firstRender = false

    const ctx = {
      signal: controller.signal,
      params: matched?.params ?? {},
      url,
      pathname,
      search,
      navigate,
      syncUrl,
      setTitle: (nextTitle) => {
        if (typeof nextTitle === 'string' && nextTitle) document.title = nextTitle
      },
    }

    try {
      if (matched) matched.route.render(main, ctx)
      else renderNotFound(main, ctx)
    } catch (error) {
      console.error('[szms] route render failed:', error)
      main.replaceChildren()
      const fallback = document.createElement('div')
      fallback.className = 'page container page--error'
      const heading = document.createElement('h1')
      heading.textContent = '页面暂时没能打开'
      const paragraph = document.createElement('p')
      paragraph.textContent = '请刷新页面，或者回到首页再试一次。'
      const link = document.createElement('a')
      link.href = '/'
      link.className = 'btn btn-primary'
      link.textContent = '回到首页'
      fallback.append(heading, paragraph, link)
      main.append(fallback)
    }

    if (shouldFocus) main.focus({ preventScroll: true })
  }

  function updateHistory(url, replace) {
    const target = new URL(url, window.location.origin)
    if (target.origin !== window.location.origin) {
      window.location.assign(target.href)
      return false
    }
    const next = `${target.pathname}${target.search}${target.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (next === current) return true
    if (replace) window.history.replaceState({}, '', next)
    else window.history.pushState({}, '', next)
    return true
  }

  function navigate(url, { replace = false } = {}) {
    const target = new URL(url, window.location.origin)
    if (target.origin !== window.location.origin) {
      window.location.assign(target.href)
      return
    }
    const current = `${window.location.pathname}${window.location.search}`
    const next = `${target.pathname}${target.search}`
    if (current === next) {
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
      return
    }
    updateHistory(target, replace)
    renderRoute()
  }

  function syncUrl(url, { replace = false } = {}) {
    updateHistory(url, replace)
  }

  function bindLinks() {
    if (clickListenerBound) return
    clickListenerBound = true
    document.addEventListener('click', (event) => {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const anchor = event.target.closest?.('a[href]')
      if (!anchor) return
      if (anchor.target && anchor.target !== '_self') return
      if (anchor.hasAttribute('download') || anchor.dataset.native !== undefined) return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      if (url.hash) return
      event.preventDefault()
      navigate(`${url.pathname}${url.search}`)
    })
  }

  function start() {
    bindLinks()
    window.addEventListener('popstate', () => renderRoute())
    renderRoute()
  }

  return { start, navigate, syncUrl }
}
