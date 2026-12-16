import { h, prefersReducedMotion } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { SOURCE_URL } from '../config.js'

const NAV_ITEMS = [
  { route: 'home', href: '/', label: '首页' },
  { route: 'explore', href: '/explore', label: '美食检索' },
  { route: 'warnings', href: '/warnings', label: '避雷榜' },
  { route: 'tips', href: '/tips', label: '省钱攻略' },
  { route: 'dashboard', href: '/dashboard', label: '数据看板' },
  { route: 'about', href: '/about', label: '数据说明' },
]

const MOBILE_ITEMS = [
  { route: 'home', href: '/', label: '首页', icon: 'home' },
  { route: 'explore', href: '/explore', label: '检索', icon: 'search' },
  { route: 'warnings', href: '/warnings', label: '避雷', icon: 'alert' },
  { route: 'tips', href: '/tips', label: '省钱', icon: 'wallet' },
  { route: 'dashboard', href: '/dashboard', label: '数据', icon: 'chart' },
]

function brandMark(size = 22) {
  return h('span', { class: 'brand-mark' }, icon('bowl', size))
}

function createHeader() {
  const brand = h(
    'a',
    { class: 'brand', href: '/', 'aria-label': '深圳焚诀 · 首页' },
    brandMark(),
    h('span', { class: 'brand-text' },
      h('strong', {}, '深圳焚诀'),
      h('small', {}, '深圳本地美食检索'),
    ),
  )
  const nav = h('nav', { class: 'main-nav', 'aria-label': '主导航' },
    ...NAV_ITEMS.map((item) => h('a', {
      class: 'nav-link',
      href: item.href,
      dataset: { route: item.route },
    }, item.label)),
  )
  const accountText = h('span', { class: 'account-text' }, '登录')
  const accountLink = h('a', {
    class: 'account-link',
    href: '/workspace',
    'aria-label': '登录 / 工作台',
  }, icon('users', 17), accountText)
  const themeButton = h('button', {
    class: 'icon-button theme-toggle',
    type: 'button',
    'aria-label': '切换主题',
    dataset: { themeToggle: '' },
  }, icon('sun', 18, 'theme-icon theme-icon-sun'), icon('moon', 18, 'theme-icon theme-icon-moon'))

  return h('header', { id: 'site-header', class: 'site-header' },
    h('div', { class: 'header-inner container' },
      brand,
      nav,
      h('div', { class: 'header-actions' }, accountLink, themeButton),
    ),
  )
}

function createBottomNav() {
  return h('nav', { class: 'bottom-nav', 'aria-label': '移动端主导航', dataset: { bottomNav: '' } },
    h('span', { class: 'bottom-nav-indicator', 'aria-hidden': 'true' }),
    ...MOBILE_ITEMS.map((item) => h('a', {
      class: 'bottom-nav-link',
      href: item.href,
      dataset: { route: item.route },
    },
    icon(item.icon, 21),
    h('span', {}, item.label),
    )),
  )
}

function createFooter() {
  const top = h('button', {
    class: 'footer-top',
    type: 'button',
    onclick: () => window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' }),
  }, '回到顶部 ↑')

  return h('footer', { class: 'site-footer' },
    h('div', { class: 'footer-inner container' },
      h('div', { class: 'footer-brand' },
        h('a', { class: 'brand brand--footer', href: '/', 'aria-label': '深圳焚诀 · 首页' },
          brandMark(20),
          h('span', { class: 'brand-text' }, h('strong', {}, '深圳焚诀')),
        ),
        h('p', {}, '深圳本地美食，群友帮你试过。'),
        h('p', { class: 'footer-note' }, '数据来自群友共创的腾讯文档快照；避雷内容为个人体验，仅供参考。'),
      ),
      h('nav', { class: 'footer-nav', 'aria-label': '页脚导航' },
        ...NAV_ITEMS.map((item) => h('a', { href: item.href }, item.label)),
        h('a', { href: '/workspace' }, '登录 / 工作台'),
        h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener noreferrer' },
          '腾讯文档原表', icon('external', 13),
        ),
      ),
      top,
    ),
  )
}

/**
 * Build the persistent header / footer / mobile nav and expose the route hook.
 */
export function createChrome() {
  const header = createHeader()
  const bottomNav = createBottomNav()
  const footer = createFooter()
  const indicator = bottomNav.querySelector('.bottom-nav-indicator')
  let lastScrolled = null
  let firstRoute = true

  const syncScroll = () => {
    const scrolled = window.scrollY > 40
    if (scrolled === lastScrolled) return
    lastScrolled = scrolled
    header.classList.toggle('is-scrolled', scrolled)
  }

  const syncIndicator = ({ animate = true } = {}) => {
    const active = bottomNav.querySelector('.bottom-nav-link.is-active')
    if (!active) {
      indicator.style.opacity = '0'
      return
    }
    const navRect = bottomNav.getBoundingClientRect()
    const linkRect = active.getBoundingClientRect()
    if (!linkRect.width || !navRect.width) {
      indicator.style.opacity = '0'
      return
    }
    const width = linkRect.width * 0.42
    const left = linkRect.left - navRect.left + (linkRect.width - width) / 2
    if (!animate) indicator.classList.add('no-transition')
    indicator.style.width = `${width}px`
    indicator.style.left = `${left}px`
    indicator.style.opacity = '1'
    if (!animate) requestAnimationFrame(() => indicator.classList.remove('no-transition'))
  }

  const setRoute = (routeName) => {
    const activeRoute = routeName === 'place' ? 'explore' : routeName
    for (const link of header.querySelectorAll('.main-nav [data-route]')) {
      const active = link.dataset.route === activeRoute
      link.classList.toggle('is-active', active)
      if (active) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    }
    for (const link of bottomNav.querySelectorAll('.bottom-nav-link')) {
      const active = link.dataset.route === activeRoute
      link.classList.toggle('is-active', active)
      if (active) link.setAttribute('aria-current', 'page')
      else link.removeAttribute('aria-current')
    }
    header.classList.toggle('is-overlay', routeName === 'home')
    syncScroll()
    requestAnimationFrame(() => {
      syncIndicator({ animate: !firstRoute })
      firstRoute = false
    })
  }

  const init = () => {
    window.addEventListener('scroll', syncScroll, { passive: true })
    window.addEventListener('resize', () => {
      requestAnimationFrame(() => syncIndicator({ animate: false }))
    }, { passive: true })
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => syncIndicator({ animate: false })).catch(() => {})
    }
  }

  const setAccount = (user) => {
    const link = header.querySelector('.account-link')
    const text = header.querySelector('.account-text')
    if (!link || !text) return
    text.textContent = user?.displayName || '登录'
    const label = user ? `${user.displayName} · 工作台` : '登录 / 工作台'
    link.setAttribute('aria-label', label)
    link.title = label
    link.dataset.role = user?.role ?? ''
    link.classList.toggle('is-authenticated', Boolean(user))
  }

  return { header, bottomNav, footer, setRoute, setAccount, init }
}
