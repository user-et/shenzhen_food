import { prefersReducedMotion } from './lib/dom.js'

const ROUTES = [
  { name: 'home', pattern: /^\/$/, load: () => import('./pages/home.js'), title: '深圳焚诀 · 深圳本地美食检索' },
  { name: 'districts', pattern: /^\/districts\/?$/, load: () => import('./pages/districts.js'), title: '区域分布 · 深圳焚诀' },
  { name: 'explore', pattern: /^\/explore\/?$/, load: () => import('./pages/explore.js'), title: '美食检索 · 深圳焚诀' },
  { name: 'place', pattern: /^\/place\/([^/]+)\/?$/, load: () => import('./pages/place.js'), title: '店铺详情 · 深圳焚诀', param: 'id' },
  { name: 'warnings', pattern: /^\/warnings\/?$/, load: () => import('./pages/warnings.js'), title: '避雷榜 · 深圳焚诀' },
  { name: 'tips', pattern: /^\/tips\/?$/, load: () => import('./pages/tips.js'), title: '干饭省钱攻略 · 深圳焚诀' },
  { name: 'dashboard', pattern: /^\/dashboard\/?$/, load: () => import('./pages/dashboard.js'), title: '数据看板 · 深圳焚诀' },
  { name: 'about', pattern: /^\/about\/?$/, load: () => import('./pages/about.js'), title: '数据说明 · 深圳焚诀' },
  { name: 'workspace', pattern: /^\/(?:workspace|login)\/?$/, load: () => import('./pages/workspace.js'), title: '登录 / 工作台 · 深圳焚诀' },
]

const NOT_FOUND_TITLE = '页面走丢了 · 深圳焚诀'
const loadNotFound = () => import('./pages/notFound.js')

function isServerRoute(pathname) {
  return pathname === '/api' || pathname.startsWith('/api/') || pathname.startsWith('/go/')
}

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
  let scrollTrackingBound = false
  let entryCounter = 0
  let routeRenderId = 0
  let lastLocation = ''
  const scrollPositions = new Map()
  let pendingRestore = null

  function readHistoryState() {
    const state = window.history.state
    return state && typeof state === 'object' ? state : {}
  }

  function createEntryKey() {
    entryCounter += 1
    return `scroll-${Date.now()}-${entryCounter}`
  }

  function ensureEntryKey() {
    const state = readHistoryState()
    if (typeof state.scrollKey === 'string' && state.scrollKey) return state.scrollKey
    const key = createEntryKey()
    window.history.replaceState({ ...state, scrollKey: key }, '', window.location.href)
    return key
  }

  function saveCurrentScroll() {
    const key = ensureEntryKey()
    if (pendingRestore?.key === key) return
    scrollPositions.set(key, Math.max(0, Math.round(window.scrollY || 0)))
  }

  function clearPendingRestore() {
    if (!pendingRestore) return
    pendingRestore.cleanup()
    pendingRestore = null
  }

  function setPendingRestore(key, y) {
    clearPendingRestore()
    if (y <= 0) return
    const cancel = () => clearPendingRestore()
    const cleanup = () => {
      window.removeEventListener('wheel', cancel)
      window.removeEventListener('touchstart', cancel)
      window.removeEventListener('pointerdown', cancel)
      window.removeEventListener('keydown', cancel)
    }
    window.addEventListener('wheel', cancel, { passive: true, once: true })
    window.addEventListener('touchstart', cancel, { passive: true, once: true })
    window.addEventListener('pointerdown', cancel, { once: true })
    window.addEventListener('keydown', cancel, { once: true })
    pendingRestore = { key, y, cleanup }
  }

  function bindScrollTracking() {
    if (scrollTrackingBound) return
    scrollTrackingBound = true
    window.addEventListener('scroll', saveCurrentScroll, { passive: true })
    window.addEventListener('pagehide', saveCurrentScroll)
  }

  function renderRouteFailure() {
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

  async function renderRoute({ restoreScroll = false } = {}) {
    navigation?.abort()
    const controller = new AbortController()
    navigation = controller

    clearPendingRestore()
    const renderId = ++routeRenderId
    let restoreTarget = null
    if (restoreScroll) {
      const key = ensureEntryKey()
      const y = scrollPositions.get(key) ?? 0
      if (y > 0) {
        setPendingRestore(key, y)
        restoreTarget = { key, y }
      }
    }

    const pathname = window.location.pathname
    const search = window.location.search
    lastLocation = `${pathname}${search}`
    const url = new URL(window.location.href)
    const matched = matchRoute(pathname)
    const routeName = matched?.route.name ?? 'notFound'
    const title = matched?.route.title ?? NOT_FOUND_TITLE

    document.title = title
    document.body.dataset.route = routeName
    chrome.setRoute(routeName)

    let render
    try {
      const module = matched ? await matched.route.load() : await loadNotFound()
      render = module.render
      if (typeof render !== 'function') throw new Error('route module does not export render')
    } catch (error) {
      if (controller.signal.aborted) return
      console.error('[szms] route module failed:', error)
      clearPendingRestore()
      renderRouteFailure()
      return
    }
    if (controller.signal.aborted) return

    window.scrollTo(0, 0)
    const markReady = () => {
      if (renderId !== routeRenderId || !pendingRestore) return
      const targetY = pendingRestore.y
      requestAnimationFrame(() => {
        if (renderId !== routeRenderId || !pendingRestore) return
        window.scrollTo(0, targetY)
        clearPendingRestore()
      })
    }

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
      markReady,
      shouldRestoreScroll: Boolean(restoreTarget),
      setTitle: (nextTitle) => {
        if (typeof nextTitle === 'string' && nextTitle) document.title = nextTitle
      },
    }

    try {
      render(main, ctx)
    } catch (error) {
      console.error('[szms] route render failed:', error)
      clearPendingRestore()
      renderRouteFailure()
    }

    if (shouldFocus) main.focus({ preventScroll: true })
  }

  function updateHistory(url, { replace = false, freshEntry = false, initialScroll = null } = {}) {
    const target = new URL(url, window.location.origin)
    if (target.origin !== window.location.origin) {
      window.location.assign(target.href)
      return false
    }
    const next = `${target.pathname}${target.search}${target.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (next === current) {
      lastLocation = `${target.pathname}${target.search}`
      return true
    }
    if (!replace) saveCurrentScroll()
    if (replace) {
      const state = readHistoryState()
      const key = freshEntry ? createEntryKey() : ensureEntryKey()
      if (freshEntry) {
        if (initialScroll === null) scrollPositions.delete(key)
        else scrollPositions.set(key, initialScroll)
      }
      window.history.replaceState(freshEntry ? { scrollKey: key } : { ...state, scrollKey: key }, '', next)
    } else {
      const key = createEntryKey()
      if (initialScroll === null) scrollPositions.delete(key)
      else scrollPositions.set(key, initialScroll)
      window.history.pushState({ scrollKey: key }, '', next)
    }
    lastLocation = `${target.pathname}${target.search}`
    return true
  }

  function navigate(url, { replace = false } = {}) {
    const target = new URL(url, window.location.origin)
    if (target.origin !== window.location.origin || isServerRoute(target.pathname)) {
      window.location.assign(target.href)
      return
    }
    const current = `${window.location.pathname}${window.location.search}`
    const next = `${target.pathname}${target.search}`
    if (current === next) {
      window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' })
      return
    }
    updateHistory(target, { replace, freshEntry: replace, initialScroll: 0 })
    renderRoute()
  }

  function syncUrl(url, { replace = false } = {}) {
    updateHistory(url, {
      replace,
      initialScroll: Math.max(0, Math.round(window.scrollY || 0)),
    })
  }

  function bindLinks() {
    if (clickListenerBound) return
    clickListenerBound = true
    const prefetched = new Set()
    const resolveLink = (e) => {
      const el = e.target instanceof Element ? e.target : e.target?.parentElement
      const a = el?.closest?.('a[href]')
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download') || a.dataset.native !== undefined) return null
      let url
      try { url = new URL(a.href, location.href) } catch { return null }
      if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin !== location.origin || isServerRoute(url.pathname)) return null
      return url
    }
    const onPrefetch = (e) => {
      const c = navigator.connection
      if (c?.saveData || c?.effectiveType?.includes('2g')) return
      const url = resolveLink(e)
      const m = url && matchRoute(url.pathname)
      if (!m || prefetched.has(m.route.name)) return
      prefetched.add(m.route.name)
      m.route.load().catch(() => { prefetched.delete(m.route.name) })
    }
    document.addEventListener('pointerover', onPrefetch, { passive: true })
    document.addEventListener('focusin', onPrefetch, { passive: true })
    document.addEventListener('click', (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
      const url = resolveLink(e)
      if (!url || url.hash) return
      e.preventDefault()
      navigate(`${url.pathname}${url.search}`)
    })
  }

  async function start() {
    if ('scrollRestoration' in window.history) window.history.scrollRestoration = 'manual'
    ensureEntryKey()
    bindLinks()
    bindScrollTracking()
    window.addEventListener('popstate', () => {
      const nextLocation = `${window.location.pathname}${window.location.search}`
      if (nextLocation === lastLocation) return
      renderRoute({ restoreScroll: true })
    })
    await renderRoute()
  }

  return { start, navigate, syncUrl }
}
