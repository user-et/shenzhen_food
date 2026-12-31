/**
 * Node SQLite convenience wrapper around `createAsyncCommunityStore`.
 * Opens a writable WAL database with `foreign_keys = ON` and `busy_timeout = 5000`
 * via `createNodeSqliteAdapter` so local CLI scripts and tests share the exact
 * same async community store as Node HTTP and Cloudflare D1.
 */
import { createNodeSqliteAdapter } from './node-sqlite-adapter.mjs'
import { createAsyncCommunityStore } from './community-core.mjs'

export { createAsyncCommunityStore } from './community-core.mjs'

/**
 * @param {string} dbPath
 * @param {{ busyTimeoutMs?: number, wal?: boolean, foreignKeys?: boolean }} [options]
 */
export function createCommunityStore(dbPath, options = {}) {
  const adapter = createNodeSqliteAdapter(dbPath, {
    readOnly: false,
    wal: true,
    foreignKeys: true,
    ...options,
  })
  const store = createAsyncCommunityStore(adapter)
  return { ...store, db: adapter.rawDb }
}
