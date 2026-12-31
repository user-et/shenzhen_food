import { h, prefersReducedMotion } from '../lib/dom.js'
import { icon } from '../lib/icons.js'
import { SOURCE_URL } from '../config.js'

const NAV_ITEMS = [
  ['home', '/', '首页'],
  ['districts', '/districts', '区域分布'],
  ['explore', '/explore', '美食检索'],
  ['warnings', '/warnings', '避雷榜'],
  ['tips', '/tips', '省钱攻略'],
  ['dashboard', '/dashboard', '数据看板'],
  ['about', '/about', '数据说明'],
]

const MOBILE_ITEMS = [
  ['home', '/', '首页', 'home'],
  ['districts', '/districts', '区域', 'compass'],
  ['explore', '/explore', '检索', 'search'],
  ['warnings', '/warnings', '避雷', 'alert'],
  ['tips', '/tips', '省钱', 'wallet'],
  ['dashboard', '/dashboard', '数据', 'chart'],
]

const brandMark = (size = 22) => h('span', { class: 'brand-mark' }, icon('bowl', size))
const setActiveLink = (el, active) => {
  el.classList.toggle('is-active', active)
  if (active) el.setAttribute('aria-current', 'page')
  else el.removeAttribute('aria-current')
}

export function createChrome() {
  const accountText = h('span', { class: 'account-text' }, '登录')
  const accountLink = h('a', { class: 'account-link', href: '/workspace', 'aria-label': '登录 / 工作台' }, icon('users', 17), accountText)

  const header = h('header', { id: 'site-header', class: 'site-header' },
    h('div', { class: 'header-inner container' },
      h('a', { class: 'brand', href: '/', 'aria-label': '深圳焚诀 · 首页' },
        brandMark(),
        h('span', { class: 'brand-text' }, h('strong', {}, '深圳焚诀'), h('small', {}, '深圳本地美食检索')),
      ),
      h('nav', { class: 'main-nav', 'aria-label': '主导航' },
        ...NAV_ITEMS.map(([route, href, label]) => h('a', { class: 'nav-link', href, dataset: { route } }, label)),
      ),
      h('div', { class: 'header-actions' },
        accountLink,
        h('button', {
          class: 'icon-button theme-toggle', type: 'button', 'aria-label': '切换主题', dataset: { themeToggle: '' },
        }, icon('sun', 18, 'theme-icon theme-icon-sun'), icon('moon', 18, 'theme-icon theme-icon-moon')),
      ),
    ),
  )

  const indicator = h('span', { class: 'bottom-nav-indicator', 'aria-hidden': 'true' })
  const bottomNav = h('nav', { class: 'bottom-nav', 'aria-label': '移动端主导航', dataset: { bottomNav: '' } },
    indicator,
    ...MOBILE_ITEMS.map(([route, href, label, ic]) => h('a', { class: 'bottom-nav-link', href, dataset: { route } }, icon(ic, 21), h('span', {}, label))),
  )

  const footer = h('footer', { class: 'site-footer' },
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
        ...NAV_ITEMS.map(([, href, label]) => h('a', { href }, label)),
        h('a', { href: '/workspace' }, '登录 / 工作台'),
        h('a', { href: SOURCE_URL, target: '_blank', rel: 'noopener noreferrer' }, '腾讯文档原表', icon('external', 13)),
      ),
      h('button', {
        class: 'footer-top', type: 'button',
        onclick: () => window.scrollTo({ top: 0, behavior: prefersReducedMotion() ? 'auto' : 'smooth' }),
      }, '回到顶部 ↑'),
    ),
  )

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
    if (!active) { indicator.style.opacity = '0'; return }
    const navRect = bottomNav.getBoundingClientRect()
    const linkRect = active.getBoundingClientRect()
    if (!linkRect.width || !navRect.width) { indicator.style.opacity = '0'; return }
    const width = linkRect.width * 0.42
    if (!animate) indicator.classList.add('no-transition')
    indicator.style.width = `${width}px`
    indicator.style.left = `${linkRect.left - navRect.left + (linkRect.width - width) / 2}px`
    indicator.style.opacity = '1'
    if (!animate) requestAnimationFrame(() => indicator.classList.remove('no-transition'))
  }

  const setRoute = (routeName) => {
    const activeRoute = routeName === 'place' ? 'explore' : routeName
    for (const link of header.querySelectorAll('.main-nav [data-route]')) setActiveLink(link, link.dataset.route === activeRoute)
    setActiveLink(accountLink, routeName === 'workspace')
    for (const link of bottomNav.querySelectorAll('.bottom-nav-link')) setActiveLink(link, link.dataset.route === activeRoute)
    header.classList.toggle('is-overlay', routeName === 'home')
    syncScroll()
    requestAnimationFrame(() => { syncIndicator({ animate: !firstRoute }); firstRoute = false })
  }

  const init = () => {
    window.addEventListener('scroll', syncScroll, { passive: true })
    window.addEventListener('resize', () => requestAnimationFrame(() => syncIndicator({ animate: false })), { passive: true })
    document.fonts?.ready?.then(() => syncIndicator({ animate: false })).catch(() => {})
  }

  const setAccount = (user) => {
    accountText.textContent = user?.displayName || '登录'
    const label = user ? `${user.displayName} · 工作台` : '登录 / 工作台'
    accountLink.setAttribute('aria-label', label)
    accountLink.title = label
    accountLink.dataset.role = user?.role ?? ''
    accountLink.classList.toggle('is-authenticated', Boolean(user))
  }

  return { header, bottomNav, footer, setRoute, setAccount, init }
}
