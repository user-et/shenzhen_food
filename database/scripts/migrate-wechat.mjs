/**
 * Add external login identity and OAuth state tables to an existing v2 DB.
 * Additive and idempotent; a backup is made before the first change.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseMigrationCliArgs, runAdditiveMigration } from './_sqlite.mjs'

export function migrateWechat(options = {}) {
  return runAdditiveMigration({
    ...options,
    requiredTables: ['auth_identities', 'oauth_states'],
    ddlNames: [
      'auth_identities', 'idx_auth_identities_user', 'idx_auth_identities_unionid',
      'oauth_states', 'idx_oauth_states_expiry',
    ],
  })
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const result = migrateWechat(parseMigrationCliArgs(process.argv.slice(2)))
    console.log(result.changed ? `微信身份表迁移完成；备份：${result.backup ?? '已跳过'}` : '微信身份表已存在，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
