# database/

数据链：

```text
腾讯文档快照 JSON（https://docs.qq.com/sheet/DR1h3c3drWVZIUkN3）
   → build-db.mjs（v1 归一化 staging，legacy，含 TIP_NAME_CORRECTIONS）
   → build-v2.mjs（店铺归并 + BRAND_ALIASES 合并存根 + 推荐/报告拆分）
   → 本地运行库：data/szms.sqlite（Node + node:sqlite）
   → 云端数据层：export-d1.mjs → Cloudflare D1（schema：d1/0001_init.sql）+ Cloudflare R2（25 表 JSON 逻辑备份）
```

后端只读/写 SQLite 或 Cloudflare D1；页面运行时不会访问腾讯文档。

## 入口

```bash
# 1. 抓取最新腾讯文档快照（写入被 .gitignore 忽略的 database/source/sheet-data.json）
node database/scripts/fetch-sheet.mjs

# 2. 本地 SQLite：全新空库生成 v2 运行库
pnpm build:db
# 已有用户/社区/游客数据：增量同步源快照（保留社区与游客数据，默认先备份，支持 --if-changed / --force）
pnpm sync:db
# 手动在线备份（VACUUM INTO）
pnpm backup:db
# 旧本地运行库一键幂等升级（微信身份 + 文字评价 + 原表追评 + 推荐级投票 + 游客评价/打卡 + shop_stats）
node database/scripts/migrate-all.mjs
# 也可单独运行各迁移与追评批准脚本
pnpm migrate:votes
pnpm migrate:reviews
pnpm migrate:wechat
pnpm migrate:source-reviews
pnpm approve:commenters 昵称1 昵称2

# 3. Cloudflare D1 + R2 数据管线
# 生成幂等 D1 初始化/增量同步 SQL（无 BEGIN/COMMIT/PRAGMA，支持 --if-changed / --hash-file）
node database/scripts/export-d1.mjs --out database/data/d1-sync.sql
# 生成 D1 管理员引导 SQL（仅含 SHA-256 哈希；明文邀请码只向 stderr 打印一次）
node database/scripts/d1-create-user.mjs --name 管理员 --role admin --out database/data/d1-admin.sql
# 生成旧 D1 库升级 SQL（from=pre-d038e1e 或 upstream-d038e1e，保留既有用户与数据）
node database/scripts/d1-upgrade-sql.mjs --from pre-d038e1e --out database/data/d1-upgrade.sql
# R2 逻辑 JSON 备份导出 / 校验 / 转 D1 恢复 SQL / 本地恢复（全 25 表 + SHA-256）
node database/scripts/d1-backup.mjs export --db database/data/szms.sqlite --out database/data/backup.json
node database/scripts/d1-backup.mjs verify --in database/data/backup.json
node database/scripts/d1-backup.mjs to-sql --in database/data/backup.json --out database/data/d1-restore.sql
```

## 文件说明

- `schema.sql`：v1 legacy 表（仅供 staging 和旧测试）。
- `d1/0001_init.sql`：本地 SQLite 与 Cloudflare D1 共用的唯一 v2 schema 事实源（25 张表 + 2 个视图，零 `PRAGMA`/`BEGIN`/`COMMIT`，全 `IF NOT EXISTS`；Node 侧由 JS 先执行 `PRAGMA foreign_keys = ON`）。`database/d1/` 目录仅放编号迁移 `.sql`。
- `lib/backup-format.mjs`：零 `node:*` 依赖的纯 Web Standard 25 表逻辑备份格式与 SHA-256 校验模块。
- `lib/sheet-codec-web.mjs`：零 `node:*` 依赖的纯 Web Standard 腾讯文档解码器（`DecompressionStream('deflate')` + 安全 BigInt varint + 多块解析）。
- `lib/sheet-fetch-web.mjs`：零 `node:*` 依赖的纯 Web Standard 腾讯文档抓取器（强校验每表 `padSub`，任一子表失败即中止）。
- `lib/sheet-normalize.mjs`：零 `node:*` 依赖的纯 JS 归一化与 v2 投影单一真相源（同时提供同步/异步入口供 Node 脚本与 Workers 共用，含 `TIP_NAME_CORRECTIONS`、`BRAND_ALIASES` 合并存根、`PLACE_TABS` 缺失保护、跨 locale 稳定的码点 SHA-256 `contentHash`、`SOURCE_APP_META_KEYS` 及统一 `formatUserRecommendationSearchText`）。
- `lib/sql-format.mjs` / `lib/cli-args.mjs`：D1 安全 SQL 字面量/80KB 上限检查与严格 CLI 参数解析。
- `scripts/_sqlite.mjs`：Node 脚本共用的 SQLite 写入、DDL 提取（直接读取 `d1/0001_init.sql`）、`catalog_version` 递增与迁移执行辅助。
- `scripts/build-v2.mjs`：直接基于 `sheet-normalize.mjs` 与 `d1/0001_init.sql` 生成 v2 运行库，写入 `app_meta.source_content_hash`；检测到任意社区/认证/评价/投票/游客表或用户内容（或锁/IO 异常）时 fail-closed 拒绝覆盖。
- `scripts/import-source.mjs`：内存直接投影并增量同步源快照；重现源店自动从 `hidden` 复活为 `active`（仅保留 `merged` 不可覆盖）、清理源表已删的 `SOURCE_APP_META_KEYS`、支持大面积隐藏阈值保护（超阈值需 `--force`）、重提 `source_reviews`、支持 `--if-changed` 并原子递增 `catalog_version`。
- `scripts/export-d1.mjs`：生成 D1 幂等初始化与增量同步 SQL（先插非 `merged` 店铺再插别名存根、自动复活重现源店、清理已删源 `app_meta` 键、原子递增远端 `catalog_version`、支持 `--if-changed`/`--hash-file`）。
- `scripts/migrate-all.mjs` / `migrate-votes.mjs` / `migrate-reviews.mjs` / `migrate-wechat.mjs` / `migrate-source-reviews.mjs`：本地运行库幂等迁移脚本（全部带 `busy_timeout`、备份与 `--db`/`SZMS_DB_PATH`/`--no-backup`）。
- `scripts/d1-upgrade-sql.mjs` / `d1-create-user.mjs` / `d1-backup.mjs`：D1 升级、管理员引导与 R2 备份恢复离线工具。
- `scripts/source-reviews.mjs` / `approve-source-commenters.mjs`：批准原表追评昵称并提取 `source_reviews`。
- `test/fixtures/minimal-sheet.json`：无隐私 20 子表合成测试夹具（含 `1点点→一点点`、`x→美团外卖宝藏券`、追评样例）。

## v2 表（共 25 张表 + 2 个视图）

- **内容表（11）**：`app_meta`、`categories`、`districts`、`source_tabs`、`tips`、`actions`、`likes_entries`、`about_notes`、`shops`、`recommendations`、`reports`。
- **社区、认证与评价表（12）**：`users`、`invite_codes`、`auth_identities`、`oauth_states`、`sessions`、`submissions`、`recommendation_votes`、`legacy_shop_votes`、`shop_reviews`、`source_commenter_accounts`、`source_reviews`、`moderation_log`。
- **游客互动与打卡表（2）**：`guest_recommendation_votes`（匿名访客签名 Cookie 哈希按推荐投夯/拉）、`shop_checkins`（登录用户与匿名访客独立整店打卡）。
- **读模型视图（2）**：`shop_stats`（合并 `recommendation_votes + guest_recommendation_votes + legacy_shop_votes` 为 `site_like_count`/`site_dislike_count`，保留 `legacy_like_count`/`legacy_dislike_count`，并统计 `shop_checkins` 为 `site_checkin_count`）、`user_contribution_stats`。
