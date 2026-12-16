/**
 * Small inline icon set (Lucide-style, 24px grid, 1.8 stroke).
 * Everything is static trusted markup; data never goes through innerHTML.
 */
const ICONS = {
  search: '<circle cx="11" cy="11" r="7"/><path d="m20 20-3.2-3.2"/>',
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>',
  bowl: '<path d="M3.5 11h17a8.5 8.5 0 0 1-17 0Z"/><path d="M7 7.2c1.1-.9 2.2-1.3 3.4-1.3"/><path d="M12 2.5c.7 1.4.7 2.5 0 3.6"/><path d="M16 3.6c.5 1 .5 1.8 0 2.4"/>',
  mapPin: '<path d="M12 21s7-6.1 7-11a7 7 0 1 0-14 0c0 4.9 7 11 7 11Z"/><circle cx="12" cy="10" r="2.5"/>',
  alert: '<path d="M10.3 3.7 2.5 17a1.8 1.8 0 0 0 1.6 2.7h15.8a1.8 1.8 0 0 0 1.6-2.7L13.7 3.7a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
  wallet: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/><path d="M6 9.5v5M18 9.5v5"/>',
  chart: '<path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6"/><path d="M12 7.5h.01"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M20 15.3A8.5 8.5 0 0 1 8.7 4 8.5 8.5 0 1 0 20 15.3Z"/>',
  arrowLeft: '<path d="M19 12H5"/><path d="m11 18-6-6 6-6"/>',
  arrowRight: '<path d="M5 12h14"/><path d="m13 6 6 6-6 6"/>',
  chevronLeft: '<path d="m15 18-6-6 6-6"/>',
  chevronRight: '<path d="m9 18 6-6-6-6"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  external: '<path d="M14 4h6v6"/><path d="m20 4-9 9"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  list: '<path d="M8 6h12M8 12h12M8 18h12"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  sparkle: '<path d="m12 3 1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z"/><path d="m19 16 .8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8Z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  thumbsUp: '<path d="M7 10v10H4V10z"/><path d="M7 10l4-7 1.5.8a2 2 0 0 1 1 2.3L12.5 9H18a2 2 0 0 1 2 2.4l-1.3 7A2 2 0 0 1 16.7 20H7"/>',
  thumbsDown: '<path d="M17 14V4h3v10z"/><path d="M17 14l-4 7-1.5-.8a2 2 0 0 1-1-2.3l.5-2.9H6a2 2 0 0 1-2-2.4l1.3-7A2 2 0 0 1 7.3 4H17"/>',
  flame: '<path d="M12 22c4 0 7-2.8 7-7 0-3-2-5.2-3.5-6.6-.6 2-1.5 2.8-2.5 3.2.4-2.8-.7-6-3.5-8.1.2 2-.6 3.6-2 5.2C6 10.3 5 12.4 5 15c0 4.2 3 7 7 7Z"/>',
  utensils: '<path d="M7 3v8M4.5 3v5a2.5 2.5 0 0 0 5 0V3M7 11v10"/><path d="M16.5 3c-1.7 0-3 1.8-3 4.2 0 2 1 3.4 2.4 3.8V21"/>',
  cup: '<path d="M5 8h12l-1 11a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 8Z"/><path d="M8 8V5a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v3"/><path d="M17 10h1.5a2.5 2.5 0 0 1 0 5H17"/>',
  cookie: '<path d="M20.5 12.3A8.5 8.5 0 1 1 11.7 3.5a3 3 0 0 0 4.1 4.1 3 3 0 0 0 4.7 4.7Z"/><circle cx="7.5" cy="13" r=".8" fill="currentColor"/><circle cx="11" cy="17" r=".8" fill="currentColor"/><circle cx="14.5" cy="10.5" r=".8" fill="currentColor"/>',
  gamepad: '<rect x="3" y="7" width="18" height="10" rx="5"/><path d="M8 12h4M10 10v4"/><circle cx="16" cy="11" r=".8" fill="currentColor"/><circle cx="18" cy="14" r=".8" fill="currentColor"/>',
  compass: '<circle cx="12" cy="12" r="9"/><path d="m15.5 8.5-2.1 4.9-4.9 2.1 2.1-4.9Z"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  share: '<path d="M12 3v12"/><path d="m7 8 5-5 5 5"/><path d="M5 14v5a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-5"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4 2v-8Z"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0"/><path d="M16 5.5a3.5 3.5 0 0 1 0 7"/><path d="M18 20a6.5 6.5 0 0 0-2.5-5"/>',
  store: '<path d="M3 9 6 4h12l3 5"/><path d="M4 9h16v11H4z"/><path d="M9 20v-6h6v6"/>',
  tag: '<path d="M20 13 11 4H4v7l9 9 7-7Z"/><circle cx="7.5" cy="7.5" r="1" fill="currentColor"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5L5 20"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.1.1l2-2a5 5 0 0 0-7.1-7.1l-1.1 1.1"/><path d="M14 11a5 5 0 0 0-7.1-.1l-2 2a5 5 0 0 0 7.1 7.1l1.1-1.1"/>',
  quote: '<path d="M9.5 7C6.5 8.2 5 10.5 5 14v3h5v-6H7.2c.2-1.4 1-2.4 2.3-3Z"/><path d="M18.5 7C15.5 8.2 14 10.5 14 14v3h5v-6h-2.8c.2-1.4 1-2.4 2.3-3Z"/>',
  coffee: '<path d="M4 9h13v6a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5Z"/><path d="M17 10h1.5a3 3 0 0 1 0 6H17"/><path d="M7 3.5c.6.8.6 1.4 0 2.2M11 3.5c.6.8.6 1.4 0 2.2"/>',
}

export function icon(name, size = 18, className = '') {
  const markup = ICONS[name] ?? ICONS.info
  const classes = `icon ${className}`.trim()
  const template = document.createElement('template')
  template.innerHTML = `<svg viewBox="0 0 24 24" width="${size}" height="${size}" class="${classes}"
    fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
    aria-hidden="true" focusable="false">${markup}</svg>`
  return template.content.firstElementChild
}

export { ICONS }
