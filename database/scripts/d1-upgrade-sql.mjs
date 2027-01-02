/**
 * Generate Cloudflare D1-safe upgrade SQL (ZERO PRAGMA/BEGIN/COMMIT) to migrate
 * an existing D1 database to the 25-table Route 2 schema without losing users,
 * invite_codes, sessions, submissions, shops, recommendations, or reports.
 *
 * Extracts all `CREATE TABLE`/`CREATE INDEX`/`CREATE VIEW` DDL directly from
 * `database/d1/0001_init.sql` (single DDL source of truth).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { hasFlag, parseFlag } from '../lib/cli-args.mjs'
import { assertD1StatementSafe } from '../lib/sql-format.mjs'
import { extractInitStatements, extractViewDefinition } from './_sqlite.mjs'

const UPGRADE_DDL_NAMES = [
  'auth_identities', 'idx_auth_identities_user', 'idx_auth_identities_unionid',
  'oauth_states', 'idx_oauth_states_expiry',
  'recommendation_votes', 'idx_recommendation_votes_recommendation', 'idx_recommendation_votes_rec_value',
  'guest_recommendation_votes', 'idx_guest_recommendation_votes_rec',
  'legacy_shop_votes', 'idx_legacy_shop_votes_shop', 'idx_legacy_shop_votes_shop_value',
  'shop_checkins', 'idx_shop_checkins_shop', 'idx_shop_checkins_user',
  'shop_reviews', 'idx_shop_reviews_shop', 'idx_shop_reviews_user',
  'source_commenter_accounts', 'idx_source_commenter_accounts_user',
  'source_reviews', 'idx_source_reviews_shop', 'idx_source_reviews_recommendation', 'idx_source_reviews_user',
  'idx_submissions_submitter_status',
]

const AUTH_IDENTITY_COLUMNS = 'id, user_id, provider, channel, app_id, openid, unionid, nickname, avatar_url, created_at, updated_at, last_login_at'

function pushAuthIdentitiesRebuild(push, { ensureTable = true } = {}) {
  const [authTableDdl, idxUserDdl, idxUnionDdl] = extractInitStatements([
    'auth_identities',
    'idx_auth_identities_user',
    'idx_auth_identities_unionid',
  ])
  const newTableDdl = authTableDdl.replace(
    /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?auth_identities\b/i,
    'CREATE TABLE auth_identities_new',
  )
  if (ensureTable) push(authTableDdl)
  push('DROP TABLE IF EXISTS auth_identities_new;')
  push(newTableDdl)
  push(`INSERT INTO auth_identities_new (${AUTH_IDENTITY_COLUMNS}) SELECT ${AUTH_IDENTITY_COLUMNS} FROM auth_identities;`)
  push('DROP TABLE auth_identities;')
  push('ALTER TABLE auth_identities_new RENAME TO auth_identities;')
  push(idxUserDdl)
  push(idxUnionDdl)
}

export function generateD1UpgradeSql(options = {}) {
  const from = options.from ?? 'pre-d038e1e'
  if (from !== 'pre-d038e1e' && from !== 'upstream-d038e1e' && from !== 'pre-heybox') {
    throw new Error(`不支持的 --from 模式：${from}（仅支持 pre-d038e1e、upstream-d038e1e 或 pre-heybox）`)
  }

  const statements = []
  const push = (sql) => statements.push(
    assertD1StatementSafe(sql.replace(/--[^\r\n]*/g, '').replace(/\s+/g, ' ').trim()),
  )

  if (from === 'pre-heybox') {
    pushAuthIdentitiesRebuild(push, { ensureTable: true })
  } else {
    for (const ddl of extractInitStatements(UPGRADE_DDL_NAMES)) push(ddl)
    pushAuthIdentitiesRebuild(push, { ensureTable: false })

    if (from === 'pre-d038e1e') {
      push(`INSERT OR IGNORE INTO recommendation_votes (user_id, recommendation_id, value, created_at)
        SELECT v.user_id, r.id, CASE WHEN v.value = -1 THEN -1 ELSE 1 END, COALESCE(v.created_at, CURRENT_TIMESTAMP)
        FROM votes v
        JOIN recommendations r ON r.shop_id = v.shop_id AND r.status = 'published'
        WHERE (SELECT COUNT(*) FROM recommendations r2 WHERE r2.shop_id = v.shop_id AND r2.status = 'published') = 1;`)
      push(`INSERT OR IGNORE INTO legacy_shop_votes (user_id, shop_id, value, created_at)
        SELECT v.user_id, v.shop_id, CASE WHEN v.value = -1 THEN -1 ELSE 1 END, COALESCE(v.created_at, CURRENT_TIMESTAMP)
        FROM votes v
        WHERE (SELECT COUNT(*) FROM recommendations r2 WHERE r2.shop_id = v.shop_id AND r2.status = 'published') <> 1;`)
      push(`INSERT OR IGNORE INTO guest_recommendation_votes (guest_hash, recommendation_id, value, created_at)
        SELECT gv.guest_hash, r.id, CASE WHEN gv.value = -1 THEN -1 ELSE 1 END, COALESCE(gv.created_at, CURRENT_TIMESTAMP)
        FROM guest_votes gv
        JOIN recommendations r ON r.shop_id = gv.shop_id AND r.status = 'published'
        WHERE (SELECT COUNT(*) FROM recommendations r2 WHERE r2.shop_id = gv.shop_id AND r2.status = 'published') = 1;`)
      push('DROP TABLE IF EXISTS votes;')
      push('DROP TABLE IF EXISTS guest_votes;')
    }

    push('DROP INDEX IF EXISTS ux_recommendations_sheet_row;')
    for (const ddl of extractInitStatements(['ux_recommendations_sheet_row'])) push(ddl)
    push('DROP INDEX IF EXISTS ux_reports_sheet_row;')
    for (const ddl of extractInitStatements(['ux_reports_sheet_row'])) push(ddl)
    push('DROP VIEW IF EXISTS shop_stats;')
    push(`${extractViewDefinition('shop_stats')};`)
  }

  const header = [
    `-- szms Cloudflare D1 upgrade SQL (from: ${from} -> Route 2 / 25 tables)`,
    '-- Preserves users, invite_codes, sessions, submissions, shops, recommendations, and reports.',
    '-- Apply with: npx wrangler d1 execute <DB_NAME> --remote --file=<this-file>',
  ]
  const sql = `${header.join('\n')}\n${statements.join('\n')}\n`

  if (options.outPath) {
    const resolvedOut = resolve(options.outPath)
    mkdirSync(dirname(resolvedOut), { recursive: true })
    writeFileSync(resolvedOut, sql, 'utf8')
  }

  return { from, sql, statements, statementCount: statements.length, outPath: options.outPath ? resolve(options.outPath) : null }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const argv = process.argv.slice(2)
  const from = parseFlag(argv, '--from', 'pre-d038e1e')
  const outPath = hasFlag(argv, '--stdout') ? null : parseFlag(argv, '--out', null)
  const result = generateD1UpgradeSql({ from, outPath })
  if (!outPath) process.stdout.write(result.sql)
  else console.log(`已生成 D1 升级 SQL（from=${result.from}，${result.statementCount} 条语句）：${result.outPath}`)
}
