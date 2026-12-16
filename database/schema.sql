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

CREATE TABLE places (
  id TEXT PRIMARY KEY,
  source_tab TEXT NOT NULL,
  source_row INTEGER NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('food', 'drink', 'snack', 'entertainment')),
  district TEXT,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL DEFAULT '',
  item TEXT,
  address TEXT,
  dishes TEXT,
  price TEXT,
  recommender TEXT,
  notes TEXT NOT NULL DEFAULT '[]',
  good_notes TEXT NOT NULL DEFAULT '[]',
  bad_notes TEXT NOT NULL DEFAULT '[]',
  extra_notes TEXT NOT NULL DEFAULT '[]',
  feedback_count INTEGER NOT NULL DEFAULT 0,
  praise INTEGER NOT NULL DEFAULT 0,
  criticism INTEGER NOT NULL DEFAULT 0,
  likes_sheet INTEGER NOT NULL DEFAULT 0,
  likes_log INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  checkins INTEGER NOT NULL DEFAULT 0,
  warned INTEGER NOT NULL DEFAULT 0,
  warning_count INTEGER NOT NULL DEFAULT 0,
  search_text TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  raw TEXT NOT NULL DEFAULT 'null'
);

CREATE INDEX idx_places_category ON places(category);
CREATE INDEX idx_places_district ON places(district);
CREATE INDEX idx_places_sort_order ON places(sort_order);
CREATE INDEX idx_places_likes ON places(likes DESC);
CREATE INDEX idx_places_praise ON places(praise DESC);
CREATE INDEX idx_places_name ON places(name);
CREATE INDEX idx_places_normalized_name ON places(normalized_name);

CREATE TABLE warnings (
  id TEXT PRIMARY KEY,
  source_row INTEGER NOT NULL,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  address TEXT,
  avoid_dishes TEXT,
  reporter TEXT,
  image TEXT,
  feedback TEXT,
  extra TEXT,
  raw TEXT NOT NULL DEFAULT 'null'
);

CREATE INDEX idx_warnings_normalized_name ON warnings(normalized_name);
CREATE INDEX idx_warnings_name ON warnings(name);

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
