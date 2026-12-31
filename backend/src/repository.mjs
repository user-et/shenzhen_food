/**
 * Node SQLite convenience wrapper around `createAsyncRepository`.
 * Opens a read-only SQLite connection (`busy_timeout = 5000`, `PRAGMA data_version`
 * cache invalidation) via `createNodeSqliteAdapter` so local scripts and tests
 * share the exact same pre-indexed async repository as Node HTTP and Cloudflare D1.
 */
import { createNodeSqliteAdapter } from './node-sqlite-adapter.mjs'
import { createAsyncRepository } from './repository-core.mjs'

export { createAsyncRepository } from './repository-core.mjs'

/**
 * @param {string} dbPath
 * @param {{ catalogStore?: object, busyTimeoutMs?: number }} [options]
 */
export function createRepository(dbPath, options = {}) {
  const adapter = createNodeSqliteAdapter(dbPath, {
    readOnly: true,
    busyTimeoutMs: options.busyTimeoutMs,
  })
  const repository = createAsyncRepository(adapter, options)
  return { ...repository, db: adapter.rawDb }
}
