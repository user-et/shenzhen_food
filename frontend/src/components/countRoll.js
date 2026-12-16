import { h, prefersReducedMotion } from '../lib/dom.js'
import { formatNumber } from '../lib/format.js'

/**
 * Per-digit rolling number. The final number is announced as one label, while
 * each decimal column animates from 0 to its target digit.
 */
export function countRoll(value, { duration = 460, prefix = '', suffix = '' } = {}) {
  const formatted = formatNumber(value)
  const label = `${prefix}${formatted}${suffix}`
  const digits = []
  const visual = h('span', { class: 'roll-digits', 'aria-hidden': 'true' })

  for (const character of formatted) {
    if (/[0-9]/.test(character)) {
      const cells = []
      for (let i = 0; i < 20; i++) cells.push(h('span', { class: 'roll-cell' }, String(i % 10)))
      const strip = h('span', { class: 'roll-strip' }, ...cells)
      const slot = h('span', { class: 'roll-digit' }, strip)
      digits.push({ slot, strip, target: Number(character) })
      visual.append(slot)
    } else {
      visual.append(h('span', { class: 'roll-sep' }, character))
    }
  }

  const root = h('span', {
    class: 'count-roll',
    role: 'img',
    'aria-label': label,
  },
  prefix ? h('span', { class: 'roll-affix', 'aria-hidden': 'true' }, prefix) : null,
  visual,
  suffix ? h('span', { class: 'roll-affix', 'aria-hidden': 'true' }, suffix) : null,
  )

  const reduced = prefersReducedMotion()

  requestAnimationFrame(() => {
    if (!root.isConnected) return
    const sample = digits[0]?.strip?.firstElementChild
    const height = sample ? sample.getBoundingClientRect().height : 0
    if (!height) return

    for (const digit of digits) {
      const final = `translateY(${-digit.target * height}px)`
      if (reduced || typeof digit.strip.animate !== 'function' || digit.target === 0) {
        digit.strip.style.transform = final
        continue
      }
      const animation = digit.strip.animate([
        { transform: 'translateY(0)' },
        { transform: final },
      ], { duration, easing: 'cubic-bezier(.2,.8,.25,1)', fill: 'both' })
      animation.onfinish = () => {
        digit.strip.style.transform = final
        animation.cancel()
      }
      digit.slot.classList.add('is-flash')
      window.setTimeout(() => digit.slot.classList.remove('is-flash'), 260)
    }

    if (!reduced && typeof visual.animate === 'function' && digits.length > 0) {
      visual.animate([
        { transform: 'translateY(0)' },
        { transform: 'translateY(-2px)' },
        { transform: 'translateY(0)' },
      ], { duration: 420, easing: 'cubic-bezier(.2,.8,.25,1)' })
    }
  })

  return root
}
