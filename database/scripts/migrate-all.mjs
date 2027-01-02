/**
 * Run all v2 additive & vote/interaction schema migrations idempotently in one
 * command with a single pre-migration backup.
 */
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { migrateWechat } from './migrate-wechat.mjs'
import { migrateHeybox } from './migrate-heybox.mjs'
import { migrateReviews } from './migrate-reviews.mjs'
import { migrateSourceReviews } from './migrate-source-reviews.mjs'
import { migrateVotes } from './migrate-votes.mjs'
import { DEFAULT_DB, parseMigrationCliArgs } from './_sqlite.mjs'

const STEPS = [
  ['wechat', migrateWechat],
  ['heybox', migrateHeybox],
  ['reviews', migrateReviews],
  ['sourceReviews', migrateSourceReviews],
  ['votes', migrateVotes],
]

export function migrateAll({ dbPath = process.env.SZMS_DB_PATH ?? DEFAULT_DB, backup = true, backupDir } = {}) {
  const resolved = resolve(dbPath)
  if (!existsSync(resolved)) throw new Error(`数据库不存在：${resolved}`)

  let backupPath = null
  const steps = {}
  for (const [name, fn] of STEPS) {
    const res = fn({ dbPath: resolved, backup: backup && !backupPath, backupDir })
    if (res.backup && !backupPath) backupPath = res.backup
    steps[name] = res.changed
  }
  return { changed: Object.values(steps).some(Boolean), backup: backupPath, steps }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  try {
    const result = migrateAll(parseMigrationCliArgs(process.argv.slice(2)))
    if (!result.changed) {
      console.log('数据库所有 v2 结构均已最新，无需迁移')
    } else {
      console.log('数据库一键升级完成：')
      console.log(`  wechat=${result.steps.wechat} heybox=${result.steps.heybox} reviews=${result.steps.reviews} sourceReviews=${result.steps.sourceReviews} votes=${result.steps.votes}`)
      console.log(`  备份：${result.backup ?? '已跳过'}`)
    }
  } catch (error) {
    console.error(error?.message ?? error)
    process.exitCode = 1
  }
}
