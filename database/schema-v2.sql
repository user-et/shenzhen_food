-- szms v2 data model (Phase A read path, Phase B invite/submission/review and Phase C site likes are live; trust badges are not yet)
--
-- One operational SQLite database holds both source-derived content and
-- community/account data. The immutable source snapshot stays in
-- database/source/sheet-data.json; importing it must never drop this database.
-- Logical areas:
--   content   : categories, districts, source_tabs, tips, about_notes,
--               shops, recommendations, reports, actions, likes_entries
--   community : users, invite_codes, sessions, submissions, votes, moderation_log
--
-- Visibility rule used by the API (not enforced by a CHECK):
--   * normal recommendation/search lists: shop_stats.recommendation_count > 0
--   * blacklist only: shops with shop_stats.report_count > 0 (including those
--     with no recommendations at all)
--   * brand/area advisories live in reports with target_kind <> 'shop' and are
--     shown only on the blacklist, never as a searchable shop.

PRAGMA foreign_keys = ON;

CREATE TABLE app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE categories (
  key TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL
);

CREATE TABLE districts (
  name TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'district'
);

CREATE TABLE source_tabs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'unknown',
  cells INTEGER NOT NULL DEFAULT 0,
  rows INTEGER NOT NULL DEFAULT 0
);

-- ---------------------------------------------------------------------------
-- Community: identity, sessions, submissions and audit
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member'
    CHECK (role IN ('member', 'reviewer', 'admin')),
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Invite codes are login credentials in this first phase. One person gets one
-- independently revocable code; do not issue a shared reviewer code.
CREATE TABLE invite_codes (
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

CREATE INDEX idx_invite_codes_user ON invite_codes(user_id);
CREATE UNIQUE INDEX ux_invite_codes_active_user
  ON invite_codes(user_id) WHERE revoked_at IS NULL;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked_at TEXT
);

CREATE INDEX idx_sessions_user ON sessions(user_id);
CREATE INDEX idx_sessions_expiry ON sessions(expires_at);

-- Can be new_shop (optionally carrying a first recommendation), recommendation
-- or report. User content lives here until a reviewer publishes it.
CREATE TABLE submissions (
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

CREATE INDEX idx_submissions_status ON submissions(status, created_at);
CREATE INDEX idx_submissions_submitter ON submissions(submitter_user_id, created_at);

-- ---------------------------------------------------------------------------
-- Content: shops and contribution records
-- ---------------------------------------------------------------------------

CREATE TABLE shops (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL DEFAULT '',
  district TEXT,
  address TEXT,
  category TEXT
    CHECK (category IS NULL OR category IN ('food', 'drink', 'snack', 'entertainment')),
  -- branch = a specific store/branch; brand = brand-level aggregation used when
  -- address/branch is unavailable (for example drinks/snacks with no address).
  scope TEXT NOT NULL DEFAULT 'branch' CHECK (scope IN ('branch', 'brand')),
  -- Optional canonical brand hint for future use; not required.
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

CREATE INDEX idx_shops_name ON shops(name);
CREATE INDEX idx_shops_normalized_name ON shops(normalized_name);
CREATE INDEX idx_shops_district ON shops(district);
CREATE INDEX idx_shops_category ON shops(category);
CREATE INDEX idx_shops_status ON shops(status);

-- A row is a recommendation (source row or an approved user submission).
-- Source-only numbers are kept separately from future site likes; they must
-- not be treated as equivalent anonymous votes.
CREATE TABLE recommendations (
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

CREATE INDEX idx_recommendations_shop ON recommendations(shop_id, status);
CREATE INDEX idx_recommendations_user ON recommendations(user_id);
CREATE UNIQUE INDEX ux_recommendations_sheet_row
  ON recommendations(source_tab, source_row) WHERE origin = 'sheet';

-- Negative/avoidance reports. A report targets a concrete shop (shop_id), a
-- brand, or an area-wide advisory. Brand/area reports are blacklist-only and
-- never become searchable shops.
CREATE TABLE reports (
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

CREATE INDEX idx_reports_shop ON reports(shop_id, status);
CREATE INDEX idx_reports_target ON reports(target_kind, target_normalized);
CREATE INDEX idx_reports_reporter ON reports(reporter_user_id);
CREATE UNIQUE INDEX ux_reports_sheet_row
  ON reports(source_tab, source_row) WHERE origin = 'sheet';

-- One live evaluation per logged-in user per shop: 1 = 夯, -1 = 拉.
-- A blacklist-only shop has no recommendation card to evaluate; it is
-- reachable through the blacklist view.
CREATE TABLE votes (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shop_id TEXT NOT NULL REFERENCES shops(id) ON DELETE CASCADE,
  value INTEGER NOT NULL DEFAULT 1 CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (user_id, shop_id)
);

CREATE INDEX idx_votes_shop ON votes(shop_id);

CREATE TABLE moderation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_user_id TEXT NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_id TEXT,
  submission_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(detail)),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX idx_moderation_actor ON moderation_log(actor_user_id, created_at);
CREATE INDEX idx_moderation_target ON moderation_log(target_type, target_id);

-- ---------------------------------------------------------------------------
-- Source content that does not change shape yet
-- ---------------------------------------------------------------------------

CREATE TABLE tips (
  id TEXT PRIMARY KEY,
  source_row INTEGER NOT NULL,
  method TEXT,
  name TEXT NOT NULL,
  icon TEXT,
  example TEXT,
  description TEXT,
  raw TEXT NOT NULL DEFAULT 'null'
);

CREATE TABLE actions (
  id TEXT PRIMARY KEY,
  store TEXT NOT NULL,
  action TEXT NOT NULL,
  district TEXT,
  source_row INTEGER NOT NULL,
  matched_place_id TEXT,
  raw TEXT NOT NULL DEFAULT 'null'
);

CREATE INDEX idx_actions_matched_place ON actions(matched_place_id);

CREATE TABLE likes_entries (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  district TEXT,
  likes INTEGER NOT NULL DEFAULT 0,
  source_row INTEGER NOT NULL
);

CREATE INDEX idx_likes_entries_normalized_name ON likes_entries(normalized_name);

CREATE TABLE about_notes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  position INTEGER NOT NULL,
  payload TEXT NOT NULL
);

CREATE INDEX idx_about_notes_kind ON about_notes(kind, position);

-- ---------------------------------------------------------------------------
-- Read models
-- ---------------------------------------------------------------------------

-- Store-level counts. Source likes and site likes stay distinguishable; the
-- UI can show a total and still explain where it came from.
CREATE VIEW shop_stats AS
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
  (SELECT COUNT(*) FROM votes v
    WHERE v.shop_id = s.id AND v.value = 1) AS site_like_count,
  (SELECT COUNT(*) FROM votes v
    WHERE v.shop_id = s.id AND v.value = -1) AS site_dislike_count,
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

-- Per-user accepted output, for a future transparent "verified contributor"
-- badge. Invite/login alone is not reliability; badge criteria are a product
-- decision.
CREATE VIEW user_contribution_stats AS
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
