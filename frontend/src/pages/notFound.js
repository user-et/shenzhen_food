import { h } from '../lib/dom.js'
import { notFoundState } from '../components/states.js'

export function render(container, ctx) {
  container.append(h('div', { class: 'page container page--not-found' },
    notFoundState({ onAction: () => ctx.navigate('/') }),
  ))
}
