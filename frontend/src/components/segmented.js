import { h } from '../lib/dom.js'

/**
 * A 2–5 option segmented control with a sliding indicator.
 * Returns the element and a small imperative refresh hook.
 */
export function createSegmented({ options, value, ariaLabel = '分类', onChange, signal }) {
  const indicator = h('span', { class: 'segmented-indicator', 'aria-hidden': 'true' })
  const root = h('div', { class: 'segmented', role: 'group', 'aria-label': ariaLabel }, indicator)
  const buttons = []

  for (const option of options) {
    const button = h('button', {
      class: 'segmented-option',
      type: 'button',
      'aria-pressed': String(option.value === value),
      dataset: { value: option.value },
    }, option.label)
    button.addEventListener('click', () => {
      if (option.value === value) return
      setValue(option.value)
    })
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const currentIndex = buttons.indexOf(button)
      let nextIndex = currentIndex
      if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + buttons.length) % buttons.length
      if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % buttons.length
      if (event.key === 'Home') nextIndex = 0
      if (event.key === 'End') nextIndex = buttons.length - 1
      const next = buttons[nextIndex]
      next.focus()
      next.click()
    })
    buttons.push(button)
    root.append(button)
  }

  function moveIndicator() {
    const active = buttons.find((button) => button.dataset.value === value)
    if (!active) return
    const width = active.offsetWidth
    if (!width) return
    indicator.style.width = `${width}px`
    indicator.style.left = `${active.offsetLeft}px`
  }

  function setValue(next, { silent = false } = {}) {
    value = next
    for (const button of buttons) {
      const active = button.dataset.value === value
      button.classList.toggle('is-active', active)
      button.setAttribute('aria-pressed', String(active))
    }
    moveIndicator()
    if (!silent) onChange?.(value)
  }

  // Paint the initial selection before the caller mounts the control.
  setValue(value, { silent: true })
  requestAnimationFrame(moveIndicator)
  if (signal) {
    window.addEventListener('resize', () => requestAnimationFrame(moveIndicator), { passive: true, signal })
  }

  return { element: root, setValue, refresh: moveIndicator }
}
