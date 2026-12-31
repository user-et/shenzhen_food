/**
 * Add the user text-review table and indexes to an existing v2 database.
 * Idempotent and backed up before changing the runtime database.
 */
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { parseMigrationCliArgs, runAdditiveMigration } from './_sqlite.mjs'

export function migrateReviews(options = {}) {
  return runAdditiveMigration({
    ...options,
    requiredTables: ['shop_reviews'],
    ddlNames: ['shop_reviews', 'idx_shop_reviews_shop', 'idx_shop_reviews_user'],
  })
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const result = migrateReviews(parseMigrationCliArgs(process.argv.slice(2)))
    console.log(result.changed ? `shop_reviews 迁移完成；备份：${result.backup ?? '已跳过'}` : 'shop_reviews 已存在，无需迁移')
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
