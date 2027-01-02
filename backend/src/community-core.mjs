/**
 * Async community/auth/feedback/reviews/WeChat store operating on any DbAdapter
 * (Cloudflare D1 or Node SQLite).
 *
 * Uses Web Crypto (zero node:crypto) and D1-compatible atomic adapter.batch()
 * statements (zero BEGIN IMMEDIATE / COMMIT / ROLLBACK / PRAGMA).
 */
import { newId, newInviteCode, newSessionToken, sha256Hex } from './crypto.mjs'
import { BUMP_CATALOG_VERSION_STMT } from './catalog-cache.mjs'
import {
  LIST_USERS_SQL,
  ROLES,
  SESSION_DAYS,
  SHOP_STATS_FOR_FEEDBACK_SQL,
  WECHAT_CHANNELS,
  cleanText,
  feedbackCountForRecommendation,
  hasRecommendationContent,
  isNotExpired,
  isSessionActive,
  matchKey,
  normalizeRecommendationInput,
  nowIso,
  parsePayload,
  parseVoteValue,
  publicUser,
  requiredText,
  reviewFromRow,
  searchTextForNewShop,
  searchTextForRecommendation,
  submissionFromRow,
  submissionQuery,
  throwFail,
  userWithInviteFromJoinedRow,
  validateExpiryInput,
  validateNewShopPayload,
  validateRecommendationPayload,
  validateReportTargetKind,
  validateReviewContent,
  validateUserCreateInput,
} from './community-shared.mjs'

const runStmt = (sql, params = []) => ({ sql, params, mode: 'run' })
const allStmt = (sql, params = []) => ({ sql, params, mode: 'all' })

const INSERT_USER_SQL = `
  INSERT INTO users(id, display_name, role, status, created_at, updated_at)
  VALUES (?, ?, ?, 'active', ?, ?)
`
const INSERT_INVITE_SQL = `
  INSERT INTO invite_codes(id, user_id, code_hash, label, expires_at, created_by_user_id, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`
const INSERT_SESSION_SQL = `
  INSERT INTO sessions(id, token_hash, user_id, created_at, expires_at)
  VALUES (?, ?, ?, ?, ?)
`
const INSERT_MOD_LOG_SQL = `
  INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
  VALUES (?, ?, ?, ?, ?)
`
const SELECT_USER_SQL = 'SELECT id, display_name, role, status FROM users WHERE id = ?'
const INSERT_WECHAT_IDENTITY_SQL = `
  INSERT INTO auth_identities(
    id, user_id, provider, channel, app_id, openid, unionid, nickname, avatar_url,
    created_at, updated_at, last_login_at
  ) VALUES (?, ?, 'wechat', ?, ?, ?, ?, ?, ?, ?, ?, ?)
`
const UPDATE_WECHAT_IDENTITY_SQL = `
  UPDATE auth_identities SET
    unionid = COALESCE(?, unionid),
    nickname = COALESCE(?, nickname),
    avatar_url = COALESCE(?, avatar_url),
    last_login_at = ?,
    updated_at = ?
  WHERE id = ?
`
const INSERT_HEYBOX_IDENTITY_SQL = `
  INSERT INTO auth_identities(
    id, user_id, provider, channel, app_id, openid, unionid, nickname, avatar_url,
    created_at, updated_at, last_login_at
  ) VALUES (?, ?, 'heybox', 'miniapp', ?, ?, NULL, ?, ?, ?, ?, ?)
`
const UPDATE_HEYBOX_IDENTITY_SQL = `
  UPDATE auth_identities SET
    nickname = COALESCE(?, nickname),
    avatar_url = COALESCE(?, avatar_url),
    last_login_at = ?,
    updated_at = ?
  WHERE id = ?
`
const INSERT_APPROVED_REC_SQL = `
  INSERT INTO recommendations(
    id, shop_id, origin, user_id, recommender_name, source_tab, source_row,
    item, address, dishes, price, notes, good_notes, bad_notes, extra_notes,
    source_feedback_count, sort_order, raw, status, created_at, updated_at, published_at
  )
  SELECT ?, ?, 'user', ?, ?, NULL, NULL,
         ?, ?, ?, ?, ?, ?, ?, ?,
         ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM recommendations),
         'null', 'published', ?, ?, ?
  WHERE EXISTS (
    SELECT 1 FROM submissions
    WHERE id = ? AND status = 'approved' AND result_recommendation_id = ?
  )
`
const VOTE_COUNT_SQL = (table) => `
  SELECT
    COALESCE(SUM(CASE WHEN value = 1 THEN 1 ELSE 0 END), 0) AS likes,
    COALESCE(SUM(CASE WHEN value = -1 THEN 1 ELSE 0 END), 0) AS dislikes
  FROM ${table}
  WHERE recommendation_id = ?
`

function sessionExpiryIso() {
  return new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString()
}

function parseWechatIdentityInput({ channel, appId, openid, unionid, nickname, avatarUrl }) {
  if (!WECHAT_CHANNELS.has(channel)) throwFail(400, 'invalid_channel', '不支持的微信登录通道')
  const cleanAppId = cleanText(appId, 120)
  const cleanOpenid = cleanText(openid, 120)
  if (!cleanAppId || !cleanOpenid) throwFail(400, 'invalid_identity', '微信身份信息不完整')
  return {
    channel,
    appId: cleanAppId,
    openid: cleanOpenid,
    unionid: cleanText(unionid, 120),
    nickname: cleanText(nickname, 80),
    avatarUrl: cleanText(avatarUrl, 500),
  }
}

function wechatInsertStmt(userId, identity, now) {
  return runStmt(INSERT_WECHAT_IDENTITY_SQL, [
    newId('wechat'), userId, identity.channel, identity.appId, identity.openid,
    identity.unionid, identity.nickname, identity.avatarUrl, now, now, now,
  ])
}

function wechatUpdateStmt(identityId, identity, now) {
  return runStmt(UPDATE_WECHAT_IDENTITY_SQL, [
    identity.unionid, identity.nickname, identity.avatarUrl, now, now, identityId,
  ])
}

function parseHeyboxIdentityInput({ appId, appUserId, nickname, avatarUrl }) {
  const cleanAppId = cleanText(appId, 120)
  const cleanAppUserId = cleanText(appUserId, 120)
  if (!cleanAppId || !cleanAppUserId) throwFail(400, 'invalid_identity', '小黑盒身份信息不完整')
  return {
    appId: cleanAppId,
    appUserId: cleanAppUserId,
    nickname: cleanText(nickname, 80),
    avatarUrl: cleanText(avatarUrl, 500),
  }
}

function heyboxInsertStmt(userId, identity, now) {
  return runStmt(INSERT_HEYBOX_IDENTITY_SQL, [
    newId('heybox'), userId, identity.appId, identity.appUserId,
    identity.nickname, identity.avatarUrl, now, now, now,
  ])
}

function heyboxUpdateStmt(identityId, identity, now) {
  return runStmt(UPDATE_HEYBOX_IDENTITY_SQL, [
    identity.nickname, identity.avatarUrl, now, now, identityId,
  ])
}

function approvedRecInsertStmt({ recommendationId, shopId, shopAddress, submitter, rec, now, submissionId }) {
  return runStmt(INSERT_APPROVED_REC_SQL, [
    recommendationId, shopId, submitter.id, submitter.display_name,
    rec.item, shopAddress || null, rec.dishes, rec.price,
    JSON.stringify(rec.notes), JSON.stringify(rec.goodNotes),
    JSON.stringify(rec.badNotes), JSON.stringify(rec.extraNotes),
    feedbackCountForRecommendation(rec), now, now, now,
    submissionId, recommendationId,
  ])
}

function approvedModLogStmt({ reviewerId, kind, targetId, submissionId, result, resultCol }) {
  return runStmt(`
    INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, submission_id, detail)
    SELECT ?, 'approve_submission', ?, ?, ?, ?
    WHERE EXISTS (
      SELECT 1 FROM submissions
      WHERE id = ? AND status = 'approved' AND ${resultCol} = ?
    )
  `, [reviewerId, kind, targetId, submissionId, JSON.stringify(result), submissionId, targetId])
}

/**
 * @param {ReturnType<import('./db-adapter.mjs').createD1Adapter>} adapter
 */
export function createAsyncCommunityStore(adapter) {
  const userRow = (id) => adapter.first(SELECT_USER_SQL, [id])

  async function requireActiveUser(userId) {
    const row = await userRow(userId)
    if (!row || row.status !== 'active') throwFail(401, 'unauthenticated', '登录状态已失效，请重新登录')
    return row
  }

  async function loadDistrictSet() {
    const rows = await adapter.all('SELECT name FROM districts')
    return new Set(rows.map((row) => row.name))
  }

  async function buildSessionUser(row) {
    const [identitiesBatch, codesBatch] = await adapter.batch([
      allStmt('SELECT provider, channel FROM auth_identities WHERE user_id = ? ORDER BY provider, channel', [row.id]),
      allStmt('SELECT expires_at FROM invite_codes WHERE user_id = ? AND revoked_at IS NULL', [row.id]),
    ])
    const nowMs = Date.now()
    return {
      ...publicUser(row),
      wechatChannels: identitiesBatch.results.filter((r) => r.provider === 'wechat').map((r) => r.channel),
      heyboxBound: identitiesBatch.results.some((r) => r.provider === 'heybox'),
      hasLoginCode: codesBatch.results.some((r) => isNotExpired(r.expires_at, nowMs)),
    }
  }

  async function findActiveInvite(column, value, { requireActiveUserStatus = false } = {}) {
    const row = await adapter.first(`
      SELECT ic.id AS invite_id, ic.expires_at AS invite_expires_at, ic.revoked_at AS invite_revoked_at,
             ic.user_id, u.display_name, u.role, u.status
      FROM invite_codes ic
      JOIN users u ON u.id = ic.user_id
      WHERE ic.${column} = ? AND ic.revoked_at IS NULL
      LIMIT 1
    `, [value])
    if (!row || !isNotExpired(row.invite_expires_at)) return null
    if (requireActiveUserStatus && row.status !== 'active') return null
    return row
  }

  async function activeInviteByCode(codeInput) {
    if (typeof codeInput !== 'string') return null
    const code = codeInput.trim()
    if (!code) return null
    return findActiveInvite('code_hash', await sha256Hex(code), { requireActiveUserStatus: true })
  }

  const activeInviteById = (inviteId) => findActiveInvite('id', inviteId)

  async function createUserWithCode({
    displayName,
    role = 'member',
    label = '',
    expiresAt = null,
    createdByUserId = null,
  }) {
    const { name, role: validRole, labelText, expiry } = validateUserCreateInput({ displayName, role, label, expiresAt })
    const userId = newId('user')
    const inviteId = newId('invite')
    const code = newInviteCode()
    const codeHash = await sha256Hex(code)
    const createdAt = nowIso()

    const statements = [
      runStmt(INSERT_USER_SQL, [userId, name, validRole, createdAt, createdAt]),
      runStmt(INSERT_INVITE_SQL, [inviteId, userId, codeHash, labelText, expiry, createdByUserId, createdAt]),
    ]
    if (createdByUserId) {
      statements.push(runStmt(INSERT_MOD_LOG_SQL, [
        createdByUserId, 'create_user', 'user', userId, JSON.stringify({ role: validRole, label: labelText }),
      ]))
    }
    statements.push(allStmt(SELECT_USER_SQL, [userId]))

    const results = await adapter.batch(statements)
    return {
      user: publicUser(results[results.length - 1].results[0]),
      inviteCode: code,
      invite: { id: inviteId, label: labelText, expiresAt: expiry, createdAt },
    }
  }

  async function loginWithCode(codeInput) {
    const invite = await activeInviteByCode(codeInput)
    if (!invite) return null

    const token = newSessionToken()
    const tokenHash = await sha256Hex(token)
    const expiresAt = sessionExpiryIso()
    const now = nowIso()

    await adapter.batch([
      runStmt('UPDATE invite_codes SET last_used_at = ? WHERE id = ?', [now, invite.invite_id]),
      runStmt(INSERT_SESSION_SQL, [newId('session'), tokenHash, invite.user_id, now, expiresAt]),
    ])

    const user = await buildSessionUser({
      id: invite.user_id,
      display_name: invite.display_name,
      role: invite.role,
      status: invite.status,
    })
    return { user, token, expiresAt }
  }

  async function getSessionUser(tokenInput) {
    if (typeof tokenInput !== 'string') return null
    const token = tokenInput.trim()
    if (!token) return null
    const row = await adapter.first(`
      SELECT u.id, u.display_name, u.role, u.status, s.expires_at, s.revoked_at
      FROM sessions s
      JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
      LIMIT 1
    `, [await sha256Hex(token)])
    if (!row || row.revoked_at || row.status !== 'active' || !isSessionActive(row.expires_at)) return null
    return buildSessionUser(row)
  }

  async function revokeSession(tokenInput) {
    if (typeof tokenInput !== 'string') return
    const token = tokenInput.trim()
    if (!token) return
    await adapter.run(
      'UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL',
      [nowIso(), await sha256Hex(token)],
    )
  }

  async function listUsers() {
    const nowMs = Date.now()
    return (await adapter.all(LIST_USERS_SQL)).map((row) => userWithInviteFromJoinedRow(row, nowMs))
  }

  async function rotateLoginCodeForUser({
    userId,
    generatedByUserId = null,
    label = '备用登录码',
    expiresAt = null,
  }) {
    const user = await userRow(userId)
    if (!user) throwFail(404, 'not_found', '找不到用户')
    if (user.status !== 'active') throwFail(400, 'account_inactive', '账号已停用')
    const expiry = validateExpiryInput(expiresAt, '登录码')
    const code = newInviteCode()
    const codeHash = await sha256Hex(code)
    const inviteId = newId('invite')
    const now = nowIso()
    const cleanLabel = cleanText(label, 200) || '备用登录码'

    const statements = [
      runStmt('UPDATE invite_codes SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [now, userId]),
      runStmt(INSERT_INVITE_SQL, [inviteId, userId, codeHash, cleanLabel, expiry, generatedByUserId, now]),
    ]
    if (generatedByUserId) {
      statements.push(runStmt(INSERT_MOD_LOG_SQL, [
        generatedByUserId, 'rotate_login_code', 'user', userId, JSON.stringify({ label: cleanLabel }),
      ]))
    }
    statements.push(allStmt(SELECT_USER_SQL, [userId]))

    const results = await adapter.batch(statements)
    return {
      user: publicUser(results[results.length - 1].results[0]),
      inviteCode: code,
      invite: { id: inviteId, label: cleanLabel, expiresAt: expiry, createdAt: now },
    }
  }

  async function updateUserRole({ actorUserId, userId, role }) {
    const actor = await requireActiveUser(actorUserId)
    if (actor.role !== 'admin') throwFail(403, 'forbidden', '只有管理员可以修改角色')
    if (!ROLES.has(role)) throwFail(400, 'invalid_role', '角色只能是 member、reviewer 或 admin')
    const target = await userRow(userId)
    if (!target) throwFail(404, 'not_found', '找不到用户')
    if (target.role === role) return publicUser(target)

    const now = nowIso()
    const [updateRes, , readRes] = await adapter.batch([
      runStmt(`
        UPDATE users
        SET role = ?, updated_at = ?
        WHERE id = ?
          AND (
            role <> 'admin'
            OR ? = 'admin'
            OR (SELECT COUNT(*) FROM users WHERE role = 'admin' AND status = 'active') > 1
          )
      `, [role, now, userId, role]),
      runStmt(`
        INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
        SELECT ?, 'change_user_role', 'user', ?, ?
        WHERE EXISTS (SELECT 1 FROM users WHERE id = ? AND role = ? AND updated_at = ?)
      `, [actorUserId, userId, JSON.stringify({ from: target.role, to: role }), userId, role, now]),
      allStmt(SELECT_USER_SQL, [userId]),
    ])

    if (updateRes.changes === 0) throwFail(409, 'last_admin', '至少保留一名管理员')
    return publicUser(readRes.results[0])
  }

  async function loadActiveShopForRecommendation(shopId) {
    const shop = await adapter.first(`
      SELECT s.id, s.name, s.category, s.address, s.normalized_name,
             (SELECT COUNT(*) FROM recommendations r
              WHERE r.shop_id = s.id AND r.status = 'published') AS recommendation_count
      FROM shops s
      WHERE s.id = ? AND s.status = 'active'
    `, [shopId])
    if (!shop) throwFail(404, 'shop_not_found', '找不到这家店铺')
    if (shop.recommendation_count <= 0) {
      throwFail(400, 'invalid_target', '黑榜-only 店铺不能在普通推荐里补充，请从黑榜处理')
    }
    return shop
  }

  async function validateRecommendationSubmission(payload) {
    const shopId = requiredText(payload?.shopId, '请选择要补充推荐的店铺', 120)
    const shop = await loadActiveShopForRecommendation(shopId)
    const rec = validateRecommendationPayload(payload, shop.category)
    return { shopId: shop.id, shopName: shop.name, ...rec }
  }

  async function validateReportPayload(payload) {
    const targetKind = validateReportTargetKind(payload?.targetKind)
    const avoidDishes = cleanText(payload?.avoidDishes, 1000)
    const feedback = cleanText(payload?.feedback, 4000)
    const extra = cleanText(payload?.extra, 2000)
    const image = cleanText(payload?.image, 800)
    if (!avoidDishes && !feedback && !extra) {
      throwFail(400, 'invalid_payload', '避雷内容至少要填写避雷菜或一条反馈')
    }

    if (targetKind === 'shop') {
      const shopId = requiredText(payload?.shopId, '请选择被避雷的店铺', 120)
      const shop = await adapter.first("SELECT id, name, normalized_name, address FROM shops WHERE id = ? AND status = 'active'", [shopId])
      if (!shop) throwFail(404, 'shop_not_found', '找不到这家店铺')
      return { targetKind, shopId: shop.id, targetLabel: shop.name, address: shop.address || null, avoidDishes, feedback, extra, image }
    }

    const targetLabel = requiredText(payload?.targetLabel, '请填写品牌或范围名称', 200)
    return { targetKind, shopId: null, targetLabel, address: cleanText(payload?.address, 300), avoidDishes, feedback, extra, image }
  }

  async function getSubmissionForUser(id, viewerId) {
    const viewer = await requireActiveUser(viewerId)
    const row = await adapter.first(submissionQuery('WHERE s.id = ?'), [id])
    if (!row) throwFail(404, 'submission_not_found', '找不到这条投稿')
    if (viewer.role === 'member' && row.submitter_user_id !== viewer.id) {
      throwFail(403, 'forbidden', '没有权限查看这条投稿')
    }
    return submissionFromRow(row)
  }

  async function createSubmission({ submitterUserId, kind, payload }) {
    await requireActiveUser(submitterUserId)
    if (!['new_shop', 'recommendation', 'report'].includes(kind)) {
      throwFail(400, 'invalid_kind', '未知的投稿类型')
    }

    let normalized
    let targetShopId = null
    if (kind === 'new_shop') {
      normalized = validateNewShopPayload(payload, await loadDistrictSet())
    } else if (kind === 'recommendation') {
      normalized = await validateRecommendationSubmission(payload)
      targetShopId = normalized.shopId
    } else {
      normalized = await validateReportPayload(payload)
      targetShopId = normalized.shopId || null
    }

    const id = newId('submission')
    await adapter.run(`
      INSERT INTO submissions(id, kind, submitter_user_id, target_shop_id, payload, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `, [id, kind, submitterUserId, targetShopId, JSON.stringify(normalized), nowIso()])

    return getSubmissionForUser(id, submitterUserId)
  }

  async function listSubmissions({ viewerId, status }) {
    const viewer = await requireActiveUser(viewerId)
    if (!ROLES.has(viewer.role)) throwFail(403, 'forbidden', '没有权限')
    const conditions = []
    const values = []
    if (viewer.role === 'member') {
      conditions.push('s.submitter_user_id = ?')
      values.push(viewer.id)
    }
    if (status) {
      if (!['pending', 'approved', 'rejected', 'withdrawn'].includes(status)) {
        throwFail(400, 'invalid_status', '状态参数无效')
      }
      conditions.push('s.status = ?')
      values.push(status)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = await adapter.all(`
      ${submissionQuery(where)}
      ORDER BY CASE s.status WHEN 'pending' THEN 0 ELSE 1 END, s.created_at DESC, s.id DESC
      LIMIT 200
    `, values)
    return rows.map(submissionFromRow)
  }

  function assertPendingSubmissionClaim(claimRes, latestRow, onStillPending) {
    if (claimRes.changes > 0) return
    if (!latestRow) throwFail(404, 'submission_not_found', '找不到这条投稿')
    if (latestRow.status !== 'pending') throwFail(409, 'already_reviewed', '这条投稿已经审核过')
    onStillPending()
  }

  /**
   * Upstream d038e1e rule: BOTH reviewers and admins can review any pending
   * submission (including their own). Uses atomic D1 batch() conditional claim
   * to prevent double-approval races.
   */
  async function reviewSubmission({ submissionId, reviewerUserId, decision, note = '' }) {
    const reviewer = await requireActiveUser(reviewerUserId)
    if (reviewer.role !== 'reviewer' && reviewer.role !== 'admin') {
      throwFail(403, 'forbidden', '只有审核员或管理员可以审核')
    }
    if (!['approve', 'reject'].includes(decision)) {
      throwFail(400, 'invalid_decision', '审核结论只能是 approve 或 reject')
    }

    const row = await adapter.first('SELECT * FROM submissions WHERE id = ?', [submissionId])
    if (!row) throwFail(404, 'submission_not_found', '找不到这条投稿')
    if (row.status !== 'pending') throwFail(409, 'already_reviewed', '这条投稿已经审核过')

    const noteText = cleanText(note, 1000)
    const now = nowIso()

    if (decision === 'reject') {
      const [updateRes, , readRes] = await adapter.batch([
        runStmt(`
          UPDATE submissions
          SET status = 'rejected', reviewer_user_id = ?, reviewed_at = ?, decision_note = ?
          WHERE id = ? AND status = 'pending'
        `, [reviewer.id, now, noteText, row.id]),
        runStmt(`
          INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, submission_id, detail)
          SELECT ?, 'reject_submission', ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM submissions
            WHERE id = ? AND status = 'rejected' AND reviewer_user_id = ? AND reviewed_at = ?
          )
            AND NOT EXISTS (
              SELECT 1 FROM moderation_log
              WHERE submission_id = ? AND action IN ('approve_submission', 'reject_submission')
            )
        `, [reviewer.id, row.kind, row.id, row.id, JSON.stringify({ note: noteText }), row.id, reviewer.id, now, row.id]),
        allStmt(submissionQuery('WHERE s.id = ?'), [row.id]),
      ])
      if (updateRes.changes === 0) throwFail(409, 'already_reviewed', '这条投稿已经审核过')
      return {
        submission: submissionFromRow(readRes.results[0]),
        result: { shopId: null, recommendationId: null, reportId: null },
      }
    }

    const submitter = await userRow(row.submitter_user_id)
    if (!submitter) throwFail(409, 'submitter_missing', '投稿人已不存在')
    const payload = parsePayload(row)

    if (row.kind === 'new_shop') {
      const { shop, recommendation: rec } = validateNewShopPayload(payload, await loadDistrictSet())
      const normName = matchKey(shop.name)
      const districtKey = shop.district || ''
      const addressKey = shop.address || ''

      const duplicate = await adapter.first(`
        SELECT id FROM shops
        WHERE status = 'active' AND normalized_name = ? AND category = ?
          AND COALESCE(district, '') = ? AND COALESCE(address, '') = ?
        LIMIT 1
      `, [normName, shop.category, districtKey, addressKey])
      if (duplicate) throwFail(409, 'duplicate_shop', '已有同名同地址的店铺，请改为补充推荐')

      const shopId = newId('shop')
      const recommendationId = newId('rec')
      const result = { shopId, recommendationId, reportId: null }
      const searchText = searchTextForNewShop(shop, rec, { recommenderName: submitter.display_name })

      const [claimRes, , , , readRes] = await adapter.batch([
        runStmt(`
          UPDATE submissions
          SET status = 'approved', reviewer_user_id = ?, reviewed_at = ?, decision_note = ?,
              result_shop_id = ?, result_recommendation_id = ?, result_report_id = NULL
          WHERE id = ? AND status = 'pending'
            AND NOT EXISTS (
              SELECT 1 FROM shops
              WHERE status = 'active' AND normalized_name = ? AND category = ?
                AND COALESCE(district, '') = ? AND COALESCE(address, '') = ?
            )
        `, [reviewer.id, now, noteText, shopId, recommendationId, row.id, normName, shop.category, districtKey, addressKey]),
        runStmt(`
          INSERT INTO shops(
            id, name, normalized_name, district, address, category, scope, brand,
            search_text, sort_order, status, origin, created_by_user_id, created_at, updated_at
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM shops),
                 'active', 'user', ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM submissions WHERE id = ? AND status = 'approved' AND result_shop_id = ?)
        `, [
          shopId, shop.name, normName, shop.district || null, shop.address || null,
          shop.category, shop.scope, shop.brand || null, searchText, submitter.id, now, now, row.id, shopId,
        ]),
        approvedRecInsertStmt({ recommendationId, shopId, shopAddress: shop.address, submitter, rec, now, submissionId: row.id }),
        approvedModLogStmt({ reviewerId: reviewer.id, kind: 'new_shop', targetId: shopId, submissionId: row.id, result, resultCol: 'result_shop_id' }),
        allStmt(submissionQuery('WHERE s.id = ?'), [row.id]),
        BUMP_CATALOG_VERSION_STMT,
      ])

      assertPendingSubmissionClaim(claimRes, readRes.results[0], () => {
        throwFail(409, 'duplicate_shop', '已有同名同地址的店铺，请改为补充推荐')
      })
      return { submission: submissionFromRow(readRes.results[0]), result }
    }

    if (row.kind === 'recommendation') {
      const shop = await loadActiveShopForRecommendation(payload.shopId)
      const rec = normalizeRecommendationInput(payload, shop.category)
      if (!hasRecommendationContent(rec)) throwFail(400, 'invalid_payload', '推荐内容为空')

      const recommendationId = newId('rec')
      const result = { shopId: null, recommendationId, reportId: null }
      const extraSearch = searchTextForRecommendation(rec, { recommenderName: submitter.display_name, category: shop.category })

      const [claimRes, , , , readRes] = await adapter.batch([
        runStmt(`
          UPDATE submissions
          SET status = 'approved', reviewer_user_id = ?, reviewed_at = ?, decision_note = ?,
              result_shop_id = NULL, result_recommendation_id = ?, result_report_id = NULL
          WHERE id = ? AND status = 'pending'
            AND EXISTS (
              SELECT 1 FROM shops s
              WHERE s.id = ? AND s.status = 'active'
                AND (SELECT COUNT(*) FROM recommendations r WHERE r.shop_id = s.id AND r.status = 'published') > 0
            )
        `, [reviewer.id, now, noteText, recommendationId, row.id, shop.id]),
        approvedRecInsertStmt({ recommendationId, shopId: shop.id, shopAddress: shop.address, submitter, rec, now, submissionId: row.id }),
        runStmt(`
          UPDATE shops
          SET search_text = CASE
              WHEN ? = '' THEN search_text
              WHEN search_text = '' THEN ?
              ELSE search_text || ' | ' || ?
            END,
            updated_at = ?
          WHERE id = ?
            AND EXISTS (SELECT 1 FROM submissions WHERE id = ? AND status = 'approved' AND result_recommendation_id = ?)
        `, [extraSearch, extraSearch, extraSearch, now, shop.id, row.id, recommendationId]),
        approvedModLogStmt({ reviewerId: reviewer.id, kind: 'recommendation', targetId: recommendationId, submissionId: row.id, result, resultCol: 'result_recommendation_id' }),
        allStmt(submissionQuery('WHERE s.id = ?'), [row.id]),
        BUMP_CATALOG_VERSION_STMT,
      ])

      if (claimRes.changes === 0) {
        assertPendingSubmissionClaim(claimRes, readRes.results[0], () => {})
        await loadActiveShopForRecommendation(shop.id)
        throwFail(400, 'invalid_target', '黑榜-only 店铺不能在普通推荐里补充')
      }
      return { submission: submissionFromRow(readRes.results[0]), result }
    }

    if (row.kind === 'report') {
      const targetKind = validateReportTargetKind(payload.targetKind)
      let label
      if (targetKind === 'shop') {
        const shop = await adapter.first("SELECT id, name, normalized_name, address FROM shops WHERE id = ? AND status = 'active'", [payload.shopId])
        if (!shop) throwFail(404, 'shop_not_found', '找不到这家店铺')
        label = { id: shop.id, name: shop.name, normalized_name: shop.normalized_name || matchKey(shop.name), address: shop.address || null }
      } else {
        const targetLabel = requiredText(payload.targetLabel, '请填写品牌或范围名称', 200)
        label = { id: null, name: targetLabel, normalized_name: matchKey(targetLabel), address: cleanText(payload.address, 300) }
      }

      const reportId = newId('report')
      const result = { shopId: null, recommendationId: null, reportId }
      const claimWhereShop = targetKind === 'shop' ? ' AND EXISTS (SELECT 1 FROM shops WHERE id = ? AND status = \'active\')' : ''
      const claimParams = targetKind === 'shop'
        ? [reviewer.id, now, noteText, reportId, row.id, label.id]
        : [reviewer.id, now, noteText, reportId, row.id]

      const [claimRes, , , readRes] = await adapter.batch([
        runStmt(`
          UPDATE submissions
          SET status = 'approved', reviewer_user_id = ?, reviewed_at = ?, decision_note = ?,
              result_shop_id = NULL, result_recommendation_id = NULL, result_report_id = ?
          WHERE id = ? AND status = 'pending'${claimWhereShop}
        `, claimParams),
        runStmt(`
          INSERT INTO reports(
            id, origin, target_kind, shop_id, target_label, target_normalized,
            name, normalized_name, address, avoid_dishes, reporter_user_id,
            reporter_name, image, feedback, extra, raw, status, created_at, updated_at, published_at
          )
          SELECT ?, 'user', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'null', 'published', ?, ?, ?
          WHERE EXISTS (SELECT 1 FROM submissions WHERE id = ? AND status = 'approved' AND result_report_id = ?)
        `, [
          reportId, targetKind, targetKind === 'shop' ? label.id : null,
          label.name, label.normalized_name, label.name, label.normalized_name,
          targetKind === 'shop' ? (label.address || payload.address || null) : (payload.address || null),
          payload.avoidDishes || null, submitter.id, submitter.display_name,
          payload.image || null, payload.feedback || null, payload.extra || null,
          now, now, now, row.id, reportId,
        ]),
        approvedModLogStmt({ reviewerId: reviewer.id, kind: 'report', targetId: reportId, submissionId: row.id, result, resultCol: 'result_report_id' }),
        allStmt(submissionQuery('WHERE s.id = ?'), [row.id]),
        BUMP_CATALOG_VERSION_STMT,
      ])

      assertPendingSubmissionClaim(claimRes, readRes.results[0], () => {
        throwFail(404, 'shop_not_found', '找不到这家店铺')
      })
      return { submission: submissionFromRow(readRes.results[0]), result }
    }

    throwFail(400, 'invalid_kind', '未知的投稿类型')
  }

  // -------------------------------------------------------------------------
  // Shop text reviews (logged-in users) & admin visibility moderation
  // -------------------------------------------------------------------------

  async function findReviewWithUser(reviewId) {
    const row = await adapter.first(`
      SELECT r.*, u.display_name AS user_name
      FROM shop_reviews r
      JOIN users u ON u.id = r.user_id
      WHERE r.id = ?
    `, [reviewId])
    return row ? reviewFromRow(row) : null
  }

  async function saveShopReview({ userId, shopId, content }) {
    await requireActiveUser(userId)
    const text = validateReviewContent(content)
    const shop = await adapter.first("SELECT id FROM shops WHERE id = ? AND status = 'active'", [shopId])
    if (!shop) throwFail(404, 'not_found', '找不到这家店铺，或这家店铺没有评价入口')

    const now = nowIso()
    const [, readRes] = await adapter.batch([
      runStmt(`
        INSERT INTO shop_reviews(id, shop_id, user_id, content, status, created_at, updated_at)
        SELECT ?, ?, ?, ?, 'visible', ?, ?
        WHERE EXISTS (SELECT 1 FROM shops WHERE id = ? AND status = 'active')
        ON CONFLICT(user_id, shop_id) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
      `, [newId('review'), shopId, userId, text, now, now, shopId]),
      allStmt(`
        SELECT r.*, u.display_name AS user_name
        FROM shop_reviews r
        JOIN users u ON u.id = r.user_id
        WHERE r.shop_id = ? AND r.user_id = ?
        LIMIT 1
      `, [shopId, userId]),
      BUMP_CATALOG_VERSION_STMT,
    ])
    const saved = readRes.results[0]
    if (!saved) throwFail(404, 'not_found', '找不到这家店铺，或这家店铺没有评价入口')
    return reviewFromRow(saved)
  }

  async function withdrawShopReview({ userId, shopId }) {
    await requireActiveUser(userId)
    const [result] = await adapter.batch([
      runStmt('DELETE FROM shop_reviews WHERE user_id = ? AND shop_id = ?', [userId, shopId]),
      BUMP_CATALOG_VERSION_STMT,
    ])
    return { withdrawn: result.changes > 0 }
  }

  async function listAdminReviews() {
    const rows = await adapter.all(`
      SELECT r.*, s.name AS shop_name, u.display_name AS user_name
      FROM shop_reviews r
      JOIN shops s ON s.id = r.shop_id
      JOIN users u ON u.id = r.user_id
      ORDER BY r.updated_at DESC, r.id DESC
    `)
    return rows.map((row) => ({ ...reviewFromRow(row), shopName: row.shop_name }))
  }

  async function setReviewVisibility({ actorUserId, reviewId, hidden }) {
    if (typeof hidden !== 'boolean') throwFail(400, 'invalid_review', 'hidden 必须是布尔值')
    const actor = await requireActiveUser(actorUserId)
    if (actor.role !== 'admin') throwFail(403, 'forbidden', '只有管理员可以管理评价可见性')
    const before = await adapter.first('SELECT id, shop_id, status FROM shop_reviews WHERE id = ?', [reviewId])
    if (!before) throwFail(404, 'not_found', '找不到这条评价')

    const nextStatus = hidden ? 'hidden' : 'visible'
    if (before.status !== nextStatus) {
      const now = nowIso()
      const hiddenAt = hidden ? now : null
      const action = hidden ? 'hide_shop_review' : 'unhide_shop_review'
      const detail = JSON.stringify({ shopId: before.shop_id, previousStatus: before.status, status: nextStatus })
      await adapter.batch([
        runStmt(`
          UPDATE shop_reviews
          SET status = ?, hidden_at = ?, hidden_by_user_id = ?
          WHERE id = ? AND status = ?
        `, [nextStatus, hiddenAt, hidden ? actorUserId : null, reviewId, before.status]),
        runStmt(`
          INSERT INTO moderation_log(actor_user_id, action, target_type, target_id, detail)
          SELECT ?, ?, 'shop_review', ?, ?
          WHERE EXISTS (
            SELECT 1 FROM shop_reviews
            WHERE id = ? AND status = ? AND ((? IS NULL AND hidden_at IS NULL) OR hidden_at = ?)
          )
            AND NOT EXISTS (
              SELECT 1 FROM moderation_log
              WHERE target_type = 'shop_review' AND target_id = ? AND action = ? AND detail = ?
                AND created_at >= datetime('now', '-2 seconds')
            )
        `, [actorUserId, action, reviewId, detail, reviewId, nextStatus, hiddenAt, hiddenAt, reviewId, action, detail]),
        BUMP_CATALOG_VERSION_STMT,
      ])
    }
    return findReviewWithUser(reviewId)
  }

  // -------------------------------------------------------------------------
  // WeChat dual-channel OAuth (pure Web Standard + D1 batch)
  // -------------------------------------------------------------------------

  async function resolveInviteCode(codeInput) {
    const invite = await activeInviteByCode(codeInput)
    return invite ? { inviteId: invite.invite_id, userId: invite.user_id } : null
  }

  async function createOAuthState({ channel, mode, userId = null, inviteId = null, ttlSeconds = 600 }) {
    if (!WECHAT_CHANNELS.has(channel)) throwFail(400, 'invalid_channel', '不支持的微信登录通道')
    if (mode !== 'login' && mode !== 'bind') throwFail(400, 'invalid_mode', '不支持的登录模式')
    if (mode === 'bind' && !userId) throwFail(400, 'invalid_user', '绑定微信需要先登录')
    if (ttlSeconds <= 0 || ttlSeconds > 3600) throwFail(400, 'invalid_ttl', '登录状态有效期无效')

    const state = newSessionToken()
    const now = nowIso()
    const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString()

    await adapter.batch([
      runStmt('DELETE FROM oauth_states WHERE consumed_at IS NOT NULL OR expires_at <= ?', [now]),
      runStmt(`
        INSERT INTO oauth_states(id, provider, channel, mode, user_id, invite_id, expires_at, created_at)
        VALUES (?, 'wechat', ?, ?, ?, ?, ?, ?)
      `, [await sha256Hex(state), channel, mode, userId, inviteId, expiresAt, now]),
    ])
    return { state, expiresAt }
  }

  async function consumeOAuthState(stateInput) {
    if (typeof stateInput !== 'string') return null
    const state = stateInput.trim()
    if (!state) return null
    const id = await sha256Hex(state)
    const now = nowIso()

    const [updateRes, readRes] = await adapter.batch([
      runStmt('UPDATE oauth_states SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?', [now, id, now]),
      allStmt('SELECT channel, mode, user_id, invite_id FROM oauth_states WHERE id = ? LIMIT 1', [id]),
    ])
    if (updateRes.changes === 0) return null
    const row = readRes.results[0]
    return row ? { channel: row.channel, mode: row.mode, userId: row.user_id || null, inviteId: row.invite_id || null } : null
  }

  async function loginWithWechat(input) {
    const identity = parseWechatIdentityInput(input)
    const inviteId = input.inviteId ?? null
    const now = nowIso()

    const exact = await adapter.first(`
      SELECT ai.id AS identity_id, u.id, u.display_name, u.role, u.status
      FROM auth_identities ai
      JOIN users u ON u.id = ai.user_id
      WHERE ai.provider = 'wechat' AND ai.app_id = ? AND ai.openid = ?
      LIMIT 1
    `, [identity.appId, identity.openid])

    const token = newSessionToken()
    const tokenHash = await sha256Hex(token)
    const expiresAt = sessionExpiryIso()
    let user = null
    const statements = []

    if (exact) {
      if (exact.status !== 'active') throwFail(403, 'account_inactive', '账号已停用')
      statements.push(wechatUpdateStmt(exact.identity_id, identity, now))
      user = exact
    }

    if (!user && identity.unionid) {
      const matches = await adapter.all(`
        SELECT u.id, u.display_name, u.role, u.status
        FROM auth_identities ai
        JOIN users u ON u.id = ai.user_id
        WHERE ai.provider = 'wechat' AND ai.unionid = ?
        GROUP BY u.id
        LIMIT 2
      `, [identity.unionid])
      if (matches.length > 1) throwFail(409, 'wechat_identity_conflict', '该微信关联了多个账号，请联系管理员')
      if (matches.length === 1) {
        user = matches[0]
        if (user.status !== 'active') throwFail(403, 'account_inactive', '账号已停用')
        const sameChannel = await adapter.first('SELECT id FROM auth_identities WHERE user_id = ? AND channel = ? LIMIT 1', [user.id, identity.channel])
        if (sameChannel) throwFail(409, 'wechat_identity_conflict', '该账号已绑定另一个微信身份')
        statements.push(wechatInsertStmt(user.id, identity, now))
      }
    }

    if (!user && inviteId) {
      const invite = await activeInviteById(inviteId)
      if (!invite) throwFail(401, 'invalid_invite', '邀请码无效或已失效')
      if (invite.status !== 'active') throwFail(403, 'account_inactive', '账号已停用')
      const bound = await adapter.first(
        "SELECT id FROM auth_identities WHERE user_id = ? AND provider = 'wechat' LIMIT 1",
        [invite.user_id],
      )
      if (bound) throwFail(409, 'wechat_already_bound', '该账号已绑定微信；请先用登录码登录后再绑定')
      statements.push(
        wechatInsertStmt(invite.user_id, identity, now),
        runStmt('UPDATE invite_codes SET last_used_at = ? WHERE id = ?', [now, invite.invite_id]),
      )
      user = { id: invite.user_id, display_name: invite.display_name, role: invite.role, status: invite.status }
    }

    if (!user) {
      const userId = newId('user')
      const displayName = identity.nickname || '微信用户'
      statements.push(
        runStmt(INSERT_USER_SQL, [userId, displayName, 'member', now, now]),
        wechatInsertStmt(userId, identity, now),
      )
      user = { id: userId, display_name: displayName, role: 'member', status: 'active' }
    }

    statements.push(runStmt(INSERT_SESSION_SQL, [newId('session'), tokenHash, user.id, now, expiresAt]))
    await adapter.batch(statements)
    return { user: await buildSessionUser(user), token, expiresAt }
  }

  async function bindWechatIdentity(input) {
    const identity = parseWechatIdentityInput(input)
    const userId = input.userId
    const activeUser = await requireActiveUser(userId)
    const now = nowIso()

    const exact = await adapter.first(
      "SELECT id, user_id FROM auth_identities WHERE provider = 'wechat' AND app_id = ? AND openid = ? LIMIT 1",
      [identity.appId, identity.openid],
    )
    if (exact) {
      if (exact.user_id !== userId) throwFail(409, 'wechat_account_in_use', '这个微信已绑定其他账号')
      const upd = wechatUpdateStmt(exact.id, identity, now)
      await adapter.run(upd.sql, upd.params)
      return buildSessionUser(activeUser)
    }

    if (identity.unionid) {
      const conflict = await adapter.first(
        "SELECT 1 AS hit FROM auth_identities WHERE provider = 'wechat' AND unionid = ? AND user_id <> ? LIMIT 1",
        [identity.unionid, userId],
      )
      if (conflict) throwFail(409, 'wechat_unionid_in_use', '这个微信已关联其他账号')
    }
    const sameChannel = await adapter.first(
      'SELECT id FROM auth_identities WHERE user_id = ? AND channel = ? LIMIT 1',
      [userId, identity.channel],
    )
    if (sameChannel) throwFail(409, 'wechat_already_bound', '该账号已绑定此微信登录通道')

    const ins = wechatInsertStmt(userId, identity, now)
    await adapter.run(ins.sql, ins.params)
    return buildSessionUser(activeUser)
  }

  // -------------------------------------------------------------------------
  // Xiaoheihe (@heybox/hb-sdk) miniapp OAuth
  // -------------------------------------------------------------------------

  async function loginWithHeybox(input) {
    const identity = parseHeyboxIdentityInput(input)
    const cleanInviteCode = typeof input.inviteCode === 'string' ? input.inviteCode.trim() : ''
    const now = nowIso()

    const exact = await adapter.first(`
      SELECT ai.id AS identity_id, u.id, u.display_name, u.role, u.status
      FROM auth_identities ai
      JOIN users u ON u.id = ai.user_id
      WHERE ai.provider = 'heybox' AND ai.app_id = ? AND ai.openid = ?
      LIMIT 1
    `, [identity.appId, identity.appUserId])

    const token = newSessionToken()
    const tokenHash = await sha256Hex(token)
    const expiresAt = sessionExpiryIso()
    let user = null
    let boundAccount = false
    let autoCreated = false
    const statements = []

    if (exact) {
      if (exact.status !== 'active') throwFail(403, 'account_inactive', '账号已停用')
      if (cleanInviteCode) {
        const invite = await findActiveInvite('code_hash', await sha256Hex(cleanInviteCode))
        if (!invite) throwFail(401, 'invalid_invite', '邀请码无效或已失效')
        if (invite.user_id !== exact.id) {
          throwFail(409, 'heybox_account_in_use', '这个小黑盒账号已绑定其他用户')
        }
      }
      statements.push(heyboxUpdateStmt(exact.identity_id, identity, now))
      user = exact
    } else if (cleanInviteCode) {
      const invite = await findActiveInvite('code_hash', await sha256Hex(cleanInviteCode))
      if (!invite) throwFail(401, 'invalid_invite', '邀请码无效或已失效')
      if (invite.status !== 'active') throwFail(403, 'account_inactive', '账号已停用')
      const bound = await adapter.first(
        "SELECT id FROM auth_identities WHERE user_id = ? AND (provider = 'heybox' OR channel = 'miniapp') LIMIT 1",
        [invite.user_id],
      )
      if (bound) throwFail(409, 'heybox_already_bound', '该账号已绑定其他小黑盒账号')
      statements.push(
        heyboxInsertStmt(invite.user_id, identity, now),
        runStmt('UPDATE invite_codes SET last_used_at = ? WHERE id = ?', [now, invite.invite_id]),
      )
      user = { id: invite.user_id, display_name: invite.display_name, role: invite.role, status: invite.status }
      boundAccount = true
    } else {
      const userId = newId('user')
      const displayName = identity.nickname || '小黑盒食客'
      statements.push(
        runStmt(INSERT_USER_SQL, [userId, displayName, 'member', now, now]),
        heyboxInsertStmt(userId, identity, now),
      )
      user = { id: userId, display_name: displayName, role: 'member', status: 'active' }
      autoCreated = true
    }

    statements.push(runStmt(INSERT_SESSION_SQL, [newId('session'), tokenHash, user.id, now, expiresAt]))
    await adapter.batch(statements)
    return {
      user: await buildSessionUser(user),
      token,
      expiresAt,
      boundAccount,
      autoCreated,
    }
  }

  async function bindHeyboxIdentity(input) {
    const identity = parseHeyboxIdentityInput(input)
    const userId = input.userId
    const activeUser = await requireActiveUser(userId)
    const now = nowIso()

    const exact = await adapter.first(
      "SELECT id, user_id FROM auth_identities WHERE provider = 'heybox' AND app_id = ? AND openid = ? LIMIT 1",
      [identity.appId, identity.appUserId],
    )
    if (exact) {
      if (exact.user_id !== userId) throwFail(409, 'heybox_account_in_use', '这个小黑盒账号已绑定其他用户')
      const upd = heyboxUpdateStmt(exact.id, identity, now)
      await adapter.run(upd.sql, upd.params)
      return buildSessionUser(activeUser)
    }

    const existingForUser = await adapter.first(
      "SELECT id FROM auth_identities WHERE user_id = ? AND (provider = 'heybox' OR channel = 'miniapp') LIMIT 1",
      [userId],
    )
    if (existingForUser) throwFail(409, 'heybox_already_bound', '该账号已绑定另一个小黑盒账号')

    const ins = heyboxInsertStmt(userId, identity, now)
    await adapter.run(ins.sql, ins.params)
    return buildSessionUser(activeUser)
  }

  // -------------------------------------------------------------------------
  // Per-recommendation 夯/拉 voting & shop check-in (logged-in users + guests)
  // -------------------------------------------------------------------------

  async function resolveInteractionActor({ userId = null, guestHash = null }) {
    if (userId) {
      await requireActiveUser(userId)
      return { kind: 'user', userId, guestHash: null, actorKey: `user:${userId}` }
    }
    if (typeof guestHash === 'string' && guestHash.trim()) {
      const normalized = guestHash.trim()
      return { kind: 'guest', userId: null, guestHash: normalized, actorKey: `guest:${normalized}` }
    }
    throwFail(401, 'unauthenticated', '请先登录')
  }

  async function toggleRecommendationVote({ userId = null, guestHash = null, recommendationId, value }) {
    const actor = await resolveInteractionActor({ userId, guestHash })
    const vote = parseVoteValue(value)
    if (!Number.isFinite(vote)) throwFail(400, 'bad_request', '评价只能是夯或拉')

    const recId = String(recommendationId ?? '').trim()
    const target = await adapter.first(`
      SELECT r.id, r.shop_id
      FROM recommendations r
      JOIN shops s ON s.id = r.shop_id
      WHERE r.id = ? AND r.status = 'published' AND s.status = 'active'
    `, [recId])
    if (!target) throwFail(404, 'not_found', '找不到这条推荐，或它已下架')

    const table = actor.kind === 'user' ? 'recommendation_votes' : 'guest_recommendation_votes'
    const keyCol = actor.kind === 'user' ? 'user_id' : 'guest_hash'
    const keyVal = actor.kind === 'user' ? actor.userId : actor.guestHash

    const existing = await adapter.first(
      `SELECT value FROM ${table} WHERE ${keyCol} = ? AND recommendation_id = ?`,
      [keyVal, target.id],
    )
    const now = nowIso()
    const writeStmt = existing?.value === vote
      ? runStmt(`DELETE FROM ${table} WHERE ${keyCol} = ? AND recommendation_id = ? AND value = ?`, [keyVal, target.id, vote])
      : runStmt(`
          INSERT INTO ${table}(${keyCol}, recommendation_id, value, created_at)
          SELECT ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM recommendations r JOIN shops s ON s.id = r.shop_id
            WHERE r.id = ? AND r.status = 'published' AND s.status = 'active'
          )
          ON CONFLICT(${keyCol}, recommendation_id) DO UPDATE SET value = excluded.value, created_at = excluded.created_at
        `, [keyVal, target.id, vote, now, target.id])

    const [, voteAfterBatch, userCountsBatch, guestCountsBatch, checkinBatch, shopStatsBatch] = await adapter.batch([
      writeStmt,
      allStmt(`SELECT value FROM ${table} WHERE ${keyCol} = ? AND recommendation_id = ?`, [keyVal, target.id]),
      allStmt(VOTE_COUNT_SQL('recommendation_votes'), [target.id]),
      allStmt(VOTE_COUNT_SQL('guest_recommendation_votes'), [target.id]),
      allStmt('SELECT 1 AS checked FROM shop_checkins WHERE actor_key = ? AND shop_id = ?', [actor.actorKey, target.shop_id]),
      allStmt(`
        SELECT st.site_like_count, st.site_dislike_count, st.site_checkin_count
        FROM shops s
        JOIN shop_stats st ON st.shop_id = s.id
        WHERE s.id = ? AND s.status = 'active'
      `, [target.shop_id]),
      BUMP_CATALOG_VERSION_STMT,
    ])

    const shopCounts = shopStatsBatch.results[0]
    if (!shopCounts) throwFail(404, 'not_found', '找不到这条推荐，或它已下架')
    const nextValue = voteAfterBatch.results[0]?.value ?? 0

    return {
      recommendationId: target.id,
      shopId: target.shop_id,
      value: nextValue,
      liked: nextValue === 1,
      disliked: nextValue === -1,
      siteLikes: Number(userCountsBatch.results[0]?.likes ?? 0) + Number(guestCountsBatch.results[0]?.likes ?? 0),
      siteDislikes: Number(userCountsBatch.results[0]?.dislikes ?? 0) + Number(guestCountsBatch.results[0]?.dislikes ?? 0),
      shopSiteLikes: shopCounts.site_like_count ?? 0,
      shopSiteDislikes: shopCounts.site_dislike_count ?? 0,
      shopSiteCheckins: shopCounts.site_checkin_count ?? 0,
      checkedIn: checkinBatch.results.length > 0,
    }
  }

  async function toggleShopCheckin({ userId = null, guestHash = null, shopId }) {
    const actor = await resolveInteractionActor({ userId, guestHash })
    const shop = await adapter.first(`
      SELECT s.id
      FROM shops s
      WHERE s.id = ? AND s.status = 'active'
        AND EXISTS (SELECT 1 FROM recommendations r WHERE r.shop_id = s.id AND r.status = 'published')
    `, [shopId])
    if (!shop) throwFail(404, 'not_found', '找不到这家店铺，或这家店铺没有打卡入口')

    const existing = await adapter.first(
      'SELECT 1 AS checked FROM shop_checkins WHERE actor_key = ? AND shop_id = ?',
      [actor.actorKey, shopId],
    )
    const now = nowIso()

    const writeStmt = existing
      ? runStmt('DELETE FROM shop_checkins WHERE actor_key = ? AND shop_id = ?', [actor.actorKey, shopId])
      : runStmt(`
          INSERT INTO shop_checkins(actor_key, shop_id, user_id, created_at)
          SELECT ?, ?, ?, ?
          WHERE EXISTS (
            SELECT 1 FROM shops s
            WHERE s.id = ? AND s.status = 'active'
              AND EXISTS (SELECT 1 FROM recommendations r WHERE r.shop_id = s.id AND r.status = 'published')
          )
          ON CONFLICT(actor_key, shop_id) DO NOTHING
        `, [actor.actorKey, shopId, actor.userId, now, shopId])

    const [, checkinAfterBatch, statsBatch] = await adapter.batch([
      writeStmt,
      allStmt('SELECT 1 AS checked FROM shop_checkins WHERE actor_key = ? AND shop_id = ?', [actor.actorKey, shopId]),
      allStmt(`${SHOP_STATS_FOR_FEEDBACK_SQL} AND s.status = 'active' AND st.recommendation_count > 0`, [shopId]),
      BUMP_CATALOG_VERSION_STMT,
    ])

    const after = statsBatch.results[0]
    if (!after) throwFail(404, 'not_found', '找不到这家店铺，或这家店铺没有打卡入口')

    return {
      shopId: after.id,
      checkedIn: checkinAfterBatch.results.length > 0,
      siteCheckins: after.site_checkin_count ?? 0,
      siteLikes: after.site_like_count ?? 0,
      siteDislikes: after.site_dislike_count ?? 0,
      sourceLikes: after.source_like_count ?? 0,
      praise: after.praise_count ?? 0,
      criticism: after.criticism_count ?? 0,
    }
  }

  return {
    close: () => adapter.close(),
    createUserWithCode,
    loginWithCode,
    getSessionUser,
    revokeSession,
    listUsers,
    createSubmission,
    getSubmission: getSubmissionForUser,
    listSubmissions,
    reviewSubmission,
    toggleRecommendationVote,
    toggleShopCheckin,
    saveShopReview,
    withdrawShopReview,
    listAdminReviews,
    setReviewVisibility,
    resolveInviteCode,
    createOAuthState,
    consumeOAuthState,
    loginWithWechat,
    bindWechatIdentity,
    loginWithHeybox,
    bindHeyboxIdentity,
    rotateLoginCodeForUser,
    updateUserRole,
  }
}
