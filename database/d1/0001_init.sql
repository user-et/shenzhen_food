-- szms v2 Cloudflare D1 initial migration (25 tables + 2 views, aligned with upstream d038e1e + guest recommendation votes + shop check-ins)
-- Compatible with both `wrangler d1 migrations apply` and `wrangler d1 execute --file`.
-- Note: Cloudflare D1 enforces foreign keys automatically for every query and runs
-- migration files inside an implicit transaction, so PRAGMA foreign_keys and
-- explicit BEGIN/COMMIT statements are intentionally omitted.

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS districts (
  name TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'district'
);

CREATE TABLE IF NOT EXISTS source_tabs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'unknown',
  cells INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0
);

-- ---------------------------------------------------------------------------
-- Community: identity, sessions, submissions and audit
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member'
    CHECK (role IN ('member', 'reviewer', 'admin')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS invite_codes (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  expires_at TEXT,
  revoked_at TEXT,
  created_by_user_id TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_invite_codes_user ON invite_codes(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_invite_codes_active_user
  ON invite_codes(user_id) WHERE revoked_at IS NULL;

CREATE TABLE IF NOT EXISTS auth_identities (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL DEFAULT 'wechat' CHECK (provider IN ('wechat', 'heybox')),
  channel TEXT NOT NULL CHECK (channel IN ('service_account', 'website_app', 'miniapp')),
  app_id TEXT NOT NULL,
  openid TEXT NOT NULL,
  unionid TEXT,
  nickname TEXT,
  avatar_url TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_login_at TEXT,
  UNIQUE (provider, app_id, openid),
  UNIQUE (user_id, channel)
);

CREATE INDEX IF NOT EXISTS idx_auth_identities_user ON auth_identities(user_id);
CREATE INDEX IF NOT EXISTS idx_auth_identities_unionid ON auth_identities(provider, unionid);

CREATE TABLE IF NOT EXISTS oauth_states (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL DEFAULT 'wechat' CHECK (provider IN ('wechat')),
  channel TEXT NOT NULL CHECK (channel IN ('service_account', 'website_app')),
  mode TEXT NOT NULL CHECK (mode IN ('login', 'bind')),
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  invite_id TEXT REFERENCES invite_codes(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_oauth_states_expiry ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS submissions (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('new_shop', 'recommendation', 'report')),
  submitter_user_id TEXT NOT NULL REFERENCES users(id),
  target_shop_id TEXT,
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  reviewer_user_id TEXT REFERENCES users(id),
  reviewed_at TEXT,
  decision_note TEXT,
  result_shop_id TEXT,
  result_recommendation_id TEXT,
  result_report_id TEXT,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_submissions_status ON submissions(status, created_at);
CREATE INDEX IF NOT EXISTS idx_submissions_submitter ON submissions(submitter_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_submissions_submitter_status ON submissions(submitter_user_id, status);

-- ---------------------------------------------------------------------------
-- Content: shops and contribution records
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS shops (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL DEFAULT '',
  district TEXT,
  address TEXT,
  category TEXT
    CHECK (category IS NULL OR category IN ('food', 'drink', 'snack', 'entertainment')),
  scope TEXT NOT NULL DEFAULT 'branch' CHECK (scope IN ('branch', 'brand')),
  brand TEXT,
  search_text TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'hidden', 'merged')),
  merged_into TEXT REFERENCES shops(id),
  origin TEXT NOT NULL DEFAULT 'user'
    CHECK (origin IN ('sheet', 'user', 'admin')),
  created_by_user_id TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((status = 'merged' AND merged_into IS NOT NULL AND merged_into <> id)
      OR (status <> 'merged' AND merged_into IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_shops_name ON shops(name);
CREATE INDEX IF NOT EXISTS idx_shops_normalized_name ON shops(normalized_name);
CREATE INDEX IF NOT EXISTS idx_shops_district ON shops(district);
CREATE INDEX IF NOT EXISTS idx_shops_category ON shops(category);
CREATE INDEX IF NOT EXISTS idx_shops_status ON shops(status);

CREATE TABLE IF NOT EXISTS recommendations (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE RESTRICT,
  origin TEXT NOT NULL CHECK (origin IN ('sheet', 'user')),
  user_id TEXT REFERENCES users(id),
  recommender_name TEXT,
  source_tab TEXT,
  source_row INTEGER,
  item TEXT,
  address TEXT,
  dishes TEXT,
  price TEXT,
  notes TEXT NOT NULL DEFAULT '[]',
  good_notes TEXT NOT NULL DEFAULT '[]',
  bad_notes TEXT NOT NULL DEFAULT '[]',
  extra_notes TEXT NOT NULL DEFAULT '[]',
  source_feedback_count INTEGER NOT NULL DEFAULT 0,
  source_praise INTEGER NOT NULL DEFAULT 0,
  source_criticism INTEGER NOT NULL DEFAULT 0,
  source_likes_sheet INTEGER NOT NULL DEFAULT 0,
  source_likes_log INTEGER NOT NULL DEFAULT 0,
  source_checkins INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  raw TEXT NOT NULL DEFAULT 'null',
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('published', 'hidden')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TEXT,
  CHECK ((origin = 'sheet' AND source_tab IS NOT NULL AND source_row IS NOT NULL)
      OR (origin = 'user' AND user_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_recommendations_shop ON recommendations(shop_id, status);
CREATE INDEX IF NOT EXISTS idx_recommendations_user ON recommendations(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_recommendations_sheet_row
  ON recommendations(source_tab, source_row) WHERE origin = 'sheet' AND status = 'published';

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  origin TEXT NOT NULL CHECK (origin IN ('sheet', 'user')),
  target_kind TEXT NOT NULL DEFAULT 'shop'
    CHECK (target_kind IN ('shop', 'brand', 'area')),
  shop_id TEXT REFERENCES shops(id) ON DELETE RESTRICT,
  target_label TEXT NOT NULL,
  target_normalized TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL DEFAULT '',
  address TEXT,
  avoid_dishes TEXT,
  reporter_user_id TEXT REFERENCES users(id),
  reporter_name TEXT,
  image TEXT,
  feedback TEXT,
  extra TEXT,
  source_tab TEXT,
  source_row INTEGER,
  raw TEXT NOT NULL DEFAULT 'null',
  status TEXT NOT NULL DEFAULT 'published'
    CHECK (status IN ('published', 'hidden')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  published_at TEXT,
  CHECK ((target_kind = 'shop' AND shop_id IS NOT NULL)
      OR (target_kind <> 'shop' AND shop_id IS NULL)),
  CHECK ((origin = 'sheet' AND source_tab IS NOT NULL AND source_row IS NOT NULL)
      OR (origin = 'user' AND reporter_user_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS idx_reports_shop ON reports(shop_id, status);
CREATE INDEX IF NOT EXISTS idx_reports_target ON reports(target_kind, target_normalized);
CREATE INDEX IF NOT EXISTS idx_reports_reporter ON reports(reporter_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_reports_sheet_row
  ON reports(source_tab, source_row) WHERE origin = 'sheet' AND status = 'published';

CREATE TABLE IF NOT EXISTS recommendation_votes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recommendation_id TEXT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, recommendation_id)
);

CREATE INDEX IF NOT EXISTS idx_recommendation_votes_recommendation ON recommendation_votes(recommendation_id);
CREATE INDEX IF NOT EXISTS idx_recommendation_votes_rec_value ON recommendation_votes(recommendation_id, value);

CREATE TABLE IF NOT EXISTS guest_recommendation_votes (
  guest_hash TEXT NOT NULL,
  recommendation_id TEXT NOT NULL REFERENCES recommendations(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (guest_hash, recommendation_id)
);

CREATE INDEX IF NOT EXISTS idx_guest_recommendation_votes_rec ON guest_recommendation_votes(recommendation_id, value);

CREATE TABLE IF NOT EXISTS legacy_shop_votes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, shop_id)
);

CREATE INDEX IF NOT EXISTS idx_legacy_shop_votes_shop ON legacy_shop_votes(shop_id);
CREATE INDEX IF NOT EXISTS idx_legacy_shop_votes_shop_value ON legacy_shop_votes(shop_id, value);

CREATE TABLE IF NOT EXISTS shop_checkins (
  actor_key TEXT NOT NULL,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (actor_key, shop_id),
  CHECK ((user_id IS NOT NULL AND actor_key = 'user:' || user_id)
      OR (user_id IS NULL AND SUBSTR(actor_key, 1, 6) = 'guest:' AND LENGTH(actor_key) > 6))
);

CREATE INDEX IF NOT EXISTS idx_shop_checkins_shop ON shop_checkins(shop_id);
CREATE INDEX IF NOT EXISTS idx_shop_checkins_user ON shop_checkins(user_id);

CREATE TABLE IF NOT EXISTS shop_reviews (
  id TEXT PRIMARY KEY,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content TEXT NOT NULL CHECK (length(trim(content)) BETWEEN 1 AND 1000),
  status TEXT NOT NULL DEFAULT 'visible' CHECK (status IN ('visible', 'hidden')),
  hidden_at TEXT,
  hidden_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, shop_id)
);

CREATE INDEX IF NOT EXISTS idx_shop_reviews_shop ON shop_reviews(shop_id, status, updated_at);
CREATE INDEX IF NOT EXISTS idx_shop_reviews_user ON shop_reviews(user_id);

CREATE TABLE IF NOT EXISTS source_commenter_accounts (
  normalized_name TEXT PRIMARY KEY,
  author_name TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_source_commenter_accounts_user ON source_commenter_accounts(user_id);

CREATE TABLE IF NOT EXISTS source_reviews (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  recommendation_id TEXT REFERENCES recommendations(id) ON DELETE SET NULL,
  author_name TEXT NOT NULL,
  content TEXT NOT NULL,
  source_tab TEXT,
  source_row INTEGER,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_source_reviews_shop ON source_reviews(shop_id);
CREATE INDEX IF NOT EXISTS idx_source_reviews_recommendation ON source_reviews(recommendation_id);
CREATE INDEX IF NOT EXISTS idx_source_reviews_user ON source_reviews(user_id);

CREATE TABLE IF NOT EXISTS moderation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT,
  submission_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_moderation_actor ON moderation_log(actor_user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_moderation_target ON moderation_log(target_type, target_id);

-- ---------------------------------------------------------------------------
-- Source content that does not change shape yet
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS tips (
  id TEXT PRIMARY KEY,
  source_row INTEGER NOT NULL,
  method TEXT,
  name TEXT NOT NULL,
  icon TEXT,
  example TEXT,
  description TEXT,
  raw TEXT NOT NULL DEFAULT 'null'
);

CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  action TEXT NOT NULL,
  district TEXT,
  source_row INTEGER NOT NULL,
  matched_place_id TEXT,
  raw TEXT NOT NULL DEFAULT 'null'
);

CREATE INDEX IF NOT EXISTS idx_actions_matched_place ON actions(matched_place_id);

CREATE TABLE IF NOT EXISTS likes_entries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  district TEXT,
  likes INTEGER NOT NULL DEFAULT 0,
  source_row INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_likes_entries_normalized_name ON likes_entries(normalized_name);

CREATE TABLE IF NOT EXISTS about_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  position INTEGER NOT NULL,
  payload TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_about_notes_kind ON about_notes(kind, position);

-- ---------------------------------------------------------------------------
-- Read models
-- ---------------------------------------------------------------------------

CREATE VIEW IF NOT EXISTS shop_stats AS
SELECT
  s.id AS shop_id,
  s.name,
  s.district,
  s.category,
  s.status,
  s.origin,
  s.scope,
  s.sort_order,
  (SELECT COUNT(*) FROM recommendations r
    WHERE r.shop_id = s.id AND r.status = 'published') AS recommendation_count,
  (SELECT COUNT(*) FROM reports rp
    WHERE rp.shop_id = s.id AND rp.status = 'published') AS report_count,
  (SELECT COUNT(*) FROM recommendation_votes rv
    JOIN recommendations r ON r.id = rv.recommendation_id
    WHERE r.shop_id = s.id AND r.status = 'published' AND rv.value = 1)
  + (SELECT COUNT(*) FROM guest_recommendation_votes grv
    JOIN recommendations r ON r.id = grv.recommendation_id
    WHERE r.shop_id = s.id AND r.status = 'published' AND grv.value = 1)
  + (SELECT COUNT(*) FROM legacy_shop_votes lv
    WHERE lv.shop_id = s.id AND lv.value = 1) AS site_like_count,
  (SELECT COUNT(*) FROM recommendation_votes rv
    JOIN recommendations r ON r.id = rv.recommendation_id
    WHERE r.shop_id = s.id AND r.status = 'published' AND rv.value = -1)
  + (SELECT COUNT(*) FROM guest_recommendation_votes grv
    JOIN recommendations r ON r.id = grv.recommendation_id
    WHERE r.shop_id = s.id AND r.status = 'published' AND grv.value = -1)
  + (SELECT COUNT(*) FROM legacy_shop_votes lv
    WHERE lv.shop_id = s.id AND lv.value = -1) AS site_dislike_count,
  (SELECT COUNT(*) FROM legacy_shop_votes lv
    WHERE lv.shop_id = s.id AND lv.value = 1) AS legacy_like_count,
  (SELECT COUNT(*) FROM legacy_shop_votes lv
    WHERE lv.shop_id = s.id AND lv.value = -1) AS legacy_dislike_count,
  (SELECT COUNT(*) FROM shop_checkins sc
    WHERE sc.shop_id = s.id) AS site_checkin_count,
  (SELECT COALESCE(SUM(r.source_likes_sheet + r.source_likes_log), 0)
    FROM recommendations r
    WHERE r.shop_id = s.id AND r.status = 'published') AS source_like_count,
  (SELECT COALESCE(SUM(r.source_praise), 0)
    FROM recommendations r
    WHERE r.shop_id = s.id AND r.status = 'published') AS praise_count,
  (SELECT COALESCE(SUM(r.source_criticism), 0)
    FROM recommendations r
    WHERE r.shop_id = s.id AND r.status = 'published') AS criticism_count,
  (SELECT COALESCE(SUM(r.source_feedback_count), 0)
    FROM recommendations r
    WHERE r.shop_id = s.id AND r.status = 'published') AS feedback_count,
  (SELECT COALESCE(SUM(r.source_checkins), 0)
    FROM recommendations r
    WHERE r.shop_id = s.id AND r.status = 'published') AS checkin_count
FROM shops s;

CREATE VIEW IF NOT EXISTS user_contribution_stats AS
SELECT
  u.id AS user_id,
  u.display_name,
  u.role,
  u.status,
  (SELECT COUNT(*) FROM submissions s
    WHERE s.submitter_user_id = u.id AND s.status = 'approved') AS approved_submissions,
  (SELECT COUNT(*) FROM submissions s
    WHERE s.submitter_user_id = u.id AND s.status = 'rejected') AS rejected_submissions,
  (SELECT COUNT(*) FROM recommendations r
    WHERE r.user_id = u.id AND r.status = 'published') AS published_recommendations,
  (SELECT COUNT(*) FROM reports r
    WHERE r.reporter_user_id = u.id AND r.status = 'published') AS published_reports
FROM users u;
