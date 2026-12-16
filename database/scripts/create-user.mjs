/**
 * Create one user and issue their invite-code login credential.
 *
 * Usage:
 *   node database/scripts/create-user.mjs --name 管理员 --role admin --label 初始管理员
 *
 * The plaintext code is printed once and only its hash is stored.
 */
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCommunityStore } from '../../backend/src/community.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')

function argument(name, fallback) {
  const index = process.argv.indexOf(name)
  if (index >= 0) return process.argv[index + 1] ?? fallback
  return fallback
}

const dbPath = resolve(argument('--db', process.env.SZMS_DB_PATH ?? DEFAULT_DB))
const name = argument('--name', '管理员')
const role = argument('--role', 'admin')
const label = argument('--label', role === 'admin' ? '初始管理员' : '邀请码')

if (!existsSync(dbPath)) {
  console.error(`数据库不存在：${dbPath}。请先运行 pnpm build:db。`)
  process.exit(1)
}

const store = createCommunityStore(dbPath)
try {
  const created = store.createUserWithCode({ displayName: name, role, label })
  console.log('用户已创建')
  console.log(`  显示名：${created.user.displayName}`)
  console.log(`  角色：${created.user.role}`)
  console.log(`  邀请码：${created.inviteCode}`)
  console.log('邀请码只显示这一次；请立即保存。登录后用管理员工作台还能为其他人生成邀请码。')
} finally {
  store.close()
}
