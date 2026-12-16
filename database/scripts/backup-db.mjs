/**
 * Create a consistent online backup of the runtime database.
 *
 * Uses SQLite's VACUUM INTO (works with WAL and a live server). Backups are
 * named with a UTC timestamp and old matching files are pruned by age.
 */
import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')
const DEFAULT_BACKUP_DIR = resolve(HERE, '../backups')

function stamp() {
  return new Date().toISOString().replace(/[-:.]/g, '')
}

function nextBackupPath(backupDir) {
  const base = `szms-${stamp()}`
  let candidate = join(backupDir, `${base}.sqlite`)
  if (!existsSync(candidate)) return candidate
  for (let index = 1; index < 100; index += 1) {
    candidate = join(backupDir, `${base}-${index}.sqlite`)
    if (!existsSync(candidate)) return candidate
  }
  throw new Error('无法生成唯一的备份文件名')
}

function pruneBackups(backupDir, keepDays, keepPath) {
  if (!Number.isFinite(keepDays) || keepDays <= 0) return []
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000
  const removed = []
  for (const name of readdirSync(backupDir)) {
    if (!name.startsWith('szms-') || !name.endsWith('.sqlite')) continue
    const path = join(backupDir, name)
    if (path === keepPath) continue
    try {
      if (statSync(path).mtimeMs < cutoff) {
        rmSync(path, { force: true })
        removed.push(path)
      }
    } catch {
      // A file disappearing during cleanup is harmless.
    }
  }
  return removed
}

/**
 * @param {{dbPath?: string, backupDir?: string, keepDays?: number}} options
 */
export function backupDatabase(options = {}) {
  const dbPath = resolve(options.dbPath ?? process.env.SZMS_DB_PATH ?? DEFAULT_DB)
  const backupDir = resolve(options.backupDir ?? process.env.SZMS_BACKUP_DIR ?? DEFAULT_BACKUP_DIR)
  const keepDays = options.keepDays ?? 30
  if (!existsSync(dbPath)) throw new Error(`数据库不存在：${dbPath}`)
  mkdirSync(backupDir, { recursive: true })
  const target = nextBackupPath(backupDir)

  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA busy_timeout = 10000')
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`)
  } finally {
    db.close()
  }

  const check = new DatabaseSync(target, { readOnly: true })
  try {
    const integrity = check.prepare('PRAGMA integrity_check').get()?.integrity_check
    if (integrity !== 'ok') throw new Error(`备份完整性检查失败：${integrity}`)
  } finally {
    check.close()
  }

  const removed = pruneBackups(backupDir, keepDays, target)
  const bytes = statSync(target).size
  return { path: target, bytes, removed }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const arg = (name, fallback) => {
    const index = process.argv.indexOf(name)
    return index >= 0 ? process.argv[index + 1] ?? fallback : fallback
  }
  const result = backupDatabase({
    dbPath: arg('--db', process.env.SZMS_DB_PATH ?? DEFAULT_DB),
    backupDir: arg('--dir', process.env.SZMS_BACKUP_DIR ?? DEFAULT_BACKUP_DIR),
    keepDays: Number.parseInt(arg('--keep-days', '30'), 10),
  })
  console.log(`备份完成：${result.path}`)
  console.log(`大小：${(result.bytes / 1024).toFixed(1)} KB；旧备份清理：${result.removed.length} 个`)
}
