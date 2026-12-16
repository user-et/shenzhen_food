const CATEGORIES = new Set(['all', 'food', 'drink', 'snack', 'entertainment'])
const SORTS = new Set(['default', 'likes', 'praise', 'feedback', 'criticism', 'name'])
const VIEWS = new Set(['grid', 'list'])

/**
 * Read the explore page's URL state. Unknown values fall back to defaults
 * instead of leaking arbitrary strings into the API query.
 */
export function parseExploreSearch(search = '') {
  const params = new URLSearchParams(search.startsWith('?') ? search : `?${search}`)
  const q = (params.get('q') ?? '').trim()
  const categoryValue = params.get('category') ?? 'all'
  const category = CATEGORIES.has(categoryValue) ? categoryValue : 'all'
  const sortValue = params.get('sort') ?? 'default'
  const sort = SORTS.has(sortValue) ? sortValue : 'default'
  const viewValue = params.get('view') ?? 'grid'
  const view = VIEWS.has(viewValue) ? viewValue : 'grid'
  const page = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1)
  let district = (params.get('district') ?? '').trim()
  if (category !== 'all' && category !== 'food') district = ''
  return { q, category, district, sort, page, view }
}

/** Write only non-default values so shared links stay short. */
export function buildExploreQuery(state = {}) {
  const params = new URLSearchParams()
  const q = String(state.q ?? '').trim()
  const category = CATEGORIES.has(state.category) ? state.category : 'all'
  const sort = SORTS.has(state.sort) ? state.sort : 'default'
  const view = VIEWS.has(state.view) ? state.view : 'grid'
  const district = category === 'all' || category === 'food' ? String(state.district ?? '').trim() : ''
  const page = Math.max(1, Number.parseInt(state.page ?? '1', 10) || 1)

  if (q) params.set('q', q)
  if (category !== 'all') params.set('category', category)
  if (district) params.set('district', district)
  if (sort !== 'default') params.set('sort', sort)
  if (page > 1) params.set('page', String(page))
  if (view !== 'grid') params.set('view', view)
  return params.toString()
}
