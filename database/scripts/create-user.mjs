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
import { parseFlag } from '../lib/cli-args.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_DB = resolve(HERE, '../data/szms.sqlite')

export function parseCreateUserArgs(argv, env = process.env) {
  const dbPath = resolve(parseFlag(argv, '--db', env.SZMS_DB_PATH ?? DEFAULT_DB))
  const name = parseFlag(argv, '--name', '管理员')
  const role = parseFlag(argv, '--role', 'admin')
  const label = parseFlag(argv, '--label', role === 'admin' ? '初始管理员' : '邀请码')
  const expiresAt = parseFlag(argv, '--expires-at', null)
  return { dbPath, name, role, label, expiresAt }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const { dbPath, name, role, label, expiresAt } = parseCreateUserArgs(process.argv.slice(2))

  if (!existsSync(dbPath)) {
    console.error(`数据库不存在：${dbPath}。请先运行 pnpm build:db。`)
    process.exit(1)
  }

  const store = createCommunityStore(dbPath)
  try {
    const created = await store.createUserWithCode({ displayName: name, role, label, expiresAt })
    console.log('用户已创建')
    console.log(`  显示名：${created.user.displayName}`)
    console.log(`  角色：${created.user.role}`)
    console.log(`  邀请码：${created.inviteCode}`)
    console.log('邀请码只显示这一次；请立即保存。登录后用管理员工作台还能为其他人生成邀请码。')
  } finally {
    store.close()
  }
}
