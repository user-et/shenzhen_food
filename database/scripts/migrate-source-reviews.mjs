/**
 * Add the source-commenter mapping and extracted source-review tables.
 * Idempotent and backed up before changing the runtime database.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseMigrationCliArgs, runAdditiveMigration } from './_sqlite.mjs'

export function migrateSourceReviews(options = {}) {
  return runAdditiveMigration({
    ...options,
    requiredTables: ['source_commenter_accounts', 'source_reviews'],
    ddlNames: [
      'source_commenter_accounts', 'idx_source_commenter_accounts_user',
      'source_reviews', 'idx_source_reviews_shop', 'idx_source_reviews_recommendation', 'idx_source_reviews_user',
    ],
  })
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const result = migrateSourceReviews(parseMigrationCliArgs(process.argv.slice(2)))
    console.log(result.changed ? `source_reviews 迁移完成；备份：${result.backup ?? '已跳过'}` : 'source_reviews 已存在，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
