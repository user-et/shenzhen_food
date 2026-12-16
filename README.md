# 🍜 深圳焚诀

**深圳本地美食检索 · 群友共创**

把一张包含 20 个子表的腾讯文档，变成可以搜索、筛选、避雷和共创的网页。

[![在线站点：szms.agentloom.cn](https://img.shields.io/badge/online-szms.agentloom.cn-d6532b?style=flat-square)](https://szms.agentloom.cn) ![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white) ![SQLite WAL](https://img.shields.io/badge/SQLite-WAL-003B57?style=flat-square&logo=sqlite&logoColor=white) ![运行时依赖 0](https://img.shields.io/badge/runtime%20deps-0-2f7a5b?style=flat-square) ![测试 37 通过](https://img.shields.io/badge/tests-37%20passing-2f7a5b?style=flat-square)

---

## 在线体验

**线上站点：** [szms.agentloom.cn](https://szms.agentloom.cn) · **工作台：** [登录 / 投稿 / 审核](https://szms.agentloom.cn/workspace)

首页、检索页另有只读静态快照：[首页快照](docs/preview-home.html)、[检索页快照](docs/preview-explore.html)。

## 亮点

- **276 → 264**：276 条推荐归并为 264 家可检索店铺，保留同店的多条推荐。
- **黑榜独立**：24 家黑榜-only 店铺只在避雷榜出现，不进入普通搜索和反馈展示入口。
- **原表保真**：推荐人的原文昵称、备注、夯/拉反馈、来源子表和行号都保留。
- **群友共创**：邀请码登录后可投稿新店、补充推荐、提交避雷；审核通过后才会公开。
- **网页评价**：登录用户可在店铺详情评价“夯”或“拉”，一人一店一票，可改选或取消。
- **反馈口径统一**：夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉；打卡 = 夯 + 拉。
- **地图定位**：地图按钮先解析百度首条搜索结果坐标，再居中到店铺附近；解析失败时退回城市中心。
- **数据安全**：运行库、备份和 `.env` 等本地数据不进入 Git；源快照可增量同步，不会清空社区数据。

## 数据口径

| 指标 | 数值 |
| --- | ---: |
| 来源子表 | 20 |
| 推荐记录 | 276 |
| 可检索店铺 | 264（美食 219 / 饮品 19 / 零食 24 / 休闲娱乐 2） |
| 黑榜-only 店铺 | 24 |
| 品牌级店铺 | 43（饮品/零食无地址的记录） |
| 避雷报告 | 27 条，26 组；其中 2 条为品牌/范围级提醒 |
| 原表点赞 / 原表夯 | 15（子表 6 + 登记 9）/ 16 |
| 页面夯（合并展示） | 31 |
| 页面拉 | 4 |
| 页面打卡（夯 + 拉） | 35 |
| 推荐人 | 82 位（原表文本，不自动视为网站账号） |
| 省钱攻略 | 7 条 |

数据来自群友共创的腾讯文档 [「深圳焚诀」](https://docs.qq.com/sheet/DR1h3c3drWVZIUkN3)。这些名字和记录先以原表形态保留；原表贡献人与后来用邀请码登录的网站用户是两种身份。

页面反馈展示口径：**夯 = 原表点赞 + 原表夯 + 网站夯；拉 = 原表拉 + 网站拉；打卡 = 夯 + 拉**。原表独立的打卡字段不参与页面打卡计算。网页评价按钮在店铺详情页，未登录时点击会引导登录；后台接口为 `POST /api/shops/:id/vote`。

## 架构

```text
浏览器（原生 ES Modules）
        │ HTTPS
        ▼
Caddy（TLS / 反向代理）
        │
        ▼
Node.js 24 · node:http
├─ 静态前端（frontend/）
├─ /api/*（读取、登录、投稿、审核、评价 API）
├─ /go/map/:id（解析百度首条结果并跳转地图）
└─ SQLite（WAL）
        ▲
        │ pnpm build:db / pnpm sync:db
        │
Tencent Docs 快照 → 归一化 → v2 运行库
```

**技术栈：** Node.js 24、`node:http`、`node:sqlite`、原生 ES Modules。**运行时零第三方依赖**，没有打包步骤。

## 快速开始

要求：Node.js 24+、pnpm。

```bash
# 0. 拉取公开原表快照（原始快照不随仓库提交）
pnpm fetch:sheet

# 1. 首次生成 v2 运行库
pnpm build:db

# 2. 创建第一个管理员（邀请码明文只显示一次）
node database/scripts/create-user.mjs --name 管理员 --role admin --label 初始管理员

# 3. 启动服务，默认 http://127.0.0.1:43118
pnpm dev
```

打开页面后点击右上角「登录 / 工作台」，输入管理员邀请码。之后管理员可以在工作台里为成员、审核员生成各自的邀请码；**每个用户一个码，服务只保存哈希**。

> `pnpm dev` 不会自动重建运行库，避免覆盖已有账号和投稿。完整重建仅用于全新空库。

## 部署（Docker Compose + 宿主机 Caddy）

> **必须先有宿主机 Caddy。** `docker-compose.yml` 只启动 Node 应用，不包含 Caddy，也不负责域名和 TLS 证书。它把容器端口只发布到宿主机 `127.0.0.1:43118`；如果没有宿主机 Caddy（或等价反向代理），服务无法通过公网域名访问。

宿主机 Caddy 的站点块见 [deploy/Caddyfile](deploy/Caddyfile)，核心是：

```caddy
szms.agentloom.cn {
    encode zstd gzip
    reverse_proxy 127.0.0.1:43118
}
```

### 已有数据库

如果项目已经有 `database/data/szms.sqlite`，直接启动：

```bash
docker compose up -d
docker compose ps
docker compose logs -f szms
curl -sS http://127.0.0.1:43118/api/health
```

### 首次空库

先在 Compose 的数据卷里生成数据库和管理员，再启动：

```bash
docker compose run --rm szms node database/scripts/build-v2.mjs
docker compose run --rm szms node database/scripts/create-user.mjs --name 管理员 --role admin --label 初始管理员
docker compose up -d
```

首次从旧的临时 Node 进程切换时：

1. 先停掉旧 Node，确认 `43118` 不再被其他进程监听；
2. 启动 Compose；
3. 把宿主机 Caddy 的上游指向 `127.0.0.1:43118` 并 reload；
4. 检查 `https://szms.agentloom.cn/api/health`。

如果宿主机没有 Node/pnpm，也可以用 Compose 运行数据维护脚本：

```bash
docker compose run --rm szms node database/scripts/fetch-sheet.mjs
docker compose run --rm szms node database/scripts/import-source.mjs
docker compose run --rm szms node database/scripts/backup-db.mjs
```

**地图定位说明：** 首次打开某家店的地图时，容器需要能访问 `map.baidu.com` 以解析首条搜索结果；解析失败会自动退回城市中心链接，站点其他功能不依赖这次请求。

**不要同时启动两个应用实例写同一个 SQLite。** 容器以 UID `1000` 运行，`database/data` 和 `database/backups` 需要可写；如果宿主机目录属主不是 1000，调整 `docker-compose.yml` 的 `user` 或目录属主。Compose 不包含 Caddy；如果你之后想把 Caddy 也容器化，需要另加 Caddy 服务并改用内部网络，不要把两者混在这个“宿主机反代”配置里。

## 数据更新与备份

已有用户/社区数据后，更新源表要用增量同步；旧版 `votes` 表升级到夯/拉结构：

```bash
# 旧库只需执行一次；幂等，默认先备份
pnpm migrate:votes
```

```bash
# 抓取公开腾讯文档快照
node database/scripts/fetch-sheet.mjs

# 增量同步到运行库：更新源行，移除的源行标记 hidden；默认先备份
pnpm sync:db

# 手动在线备份（服务进程内也会按间隔自动备份）
pnpm backup:db

# 运行测试
pnpm test
```

- `pnpm build:db` 只用于**全新空库**；检测到真实用户/社区数据会拒绝覆盖。
- 运行库使用 WAL；备份文件默认放在 `database/backups/`，服务内默认每 24 小时自动备份。
- 备份、运行库和源数据快照的取舍见 [.gitignore](.gitignore)；线上部署时建议把运行数据目录移到代码目录之外，并用 `SZMS_DB_PATH` 指定。
- `pnpm sync:db` 会保留 `users`、`invite_codes`、`sessions`、`submissions`、`votes`、`moderation_log` 以及用户自己投稿的店铺、推荐和避雷。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SZMS_PORT` | `43118` | 监听端口 |
| `SZMS_HOST` | `127.0.0.1` | 监听地址；对外时改为 `0.0.0.0` 或交给反向代理 |
| `SZMS_DB_PATH` | `database/data/szms.sqlite` | v2 运行库路径 |
| `SZMS_FRONTEND_DIR` | `frontend/` | 前端静态目录 |
| `SZMS_BACKUP_DIR` | `database/backups/` | 在线备份目录 |
| `SZMS_BACKUP_INTERVAL_HOURS` | `24` | 服务内自动备份间隔；`0` 关闭 |
| `SZMS_BACKUP_KEEP_DAYS` | `30` | 备份保留天数 |

## 测试

```bash
pnpm test
# 37 tests, 37 pass
```

覆盖范围包括：

- v1 源表归一化与 20 个子表的字段提取、点赞合并和避雷归组；
- v2 店铺归并、推荐/避雷迁移、黑榜-only 隔离与旧推荐 ID 兼容；
- 源数据增量同步、WAL、在线备份、自动备份和社区数据保护；
- 邀请码登录/退出、角色权限、审核员禁止自审、管理员可自审、投稿审核入库及审计日志；
- 登录用户的夯/拉评价 API：一人一店一票、可改选/取消、黑榜-only 禁止评价；
- 前端反馈口径（原表与网站评价合并，打卡 = 夯 + 拉）、地图链接与地图首条结果解析、分页窗口、高亮和 Explore URL 状态。

另有临时 `happy-dom` 烟测覆盖首页、检索、详情、避雷、看板、省钱、数据说明、工作台和 404；`happy-dom` 只用于临时验证，不是项目依赖。详见 [docs/DESIGN.md](docs/DESIGN.md#8-验证)。

## 安全与隐私

- **不要把运行库提交到 GitHub。** `database/data/` 含真实用户、邀请码哈希、会话、投稿和评价；`database/backups/` 含其副本。两者已加入 `.gitignore`。
- 邀请码是登录凭证，只在创建时显示一次明文，数据库只存 SHA-256 哈希；会话使用 HttpOnly Cookie，写接口检查同源 CSRF 标记和 Origin。
- 管理员可见所有投稿并生成邀请码；普通审核员不能审核自己的投稿，管理员自审会记录在 `moderation_log`。
- 原表贡献人昵称、地址和反馈来自公开腾讯文档。原始快照包含个人备注和联系方式，仓库默认通过 `.gitignore` 排除；首次构建前用 `pnpm fetch:sheet` 重新拉取。
- `deploy/` 和 `docs/DEPLOY.md` 只保留公开域名、`127.0.0.1` 上游和通用路径，不包含真实主机 IP、容器 IP 或证书；`.env`、证书和运行时数据仍必须保持本地。

## 项目结构

```text
.
├── frontend/                 # 原生 ES Modules SPA
│   ├── index.html
│   ├── assets/favicon.svg
│   └── src/
│       ├── main.js / router.js / api.js / session.js
│       ├── components/       # 导航、搜索联想、卡片、分页、骨架屏等
│       ├── pages/            # home / explore / place / warnings / tips / dashboard / about / workspace
│       ├── lib/              # 分页、高亮、地图、URL 状态、格式化、图标等
│       └── styles/           # tokens / base / layout / components / pages / workspace
├── backend/
│   ├── src/server.mjs        # node:http 服务与 /api/* 路由
│   ├── src/repository.mjs    # 读取、统计与搜索
│   ├── src/community.mjs     # 邀请码、会话、投稿、审核、投票和审计
│   └── test/                 # API 与社区流程集成测试
├── database/
│   ├── schema-v2.sql         # v2 运行库 schema
│   ├── schema.sql            # v1 legacy staging schema
│   ├── scripts/              # fetch / normalize / build / sync / backup / create-user
│   ├── source/sheet-data.json # 当前数据快照（构建输入）
│   ├── data/                 # 运行库（gitignore）
│   ├── backups/              # 备份（gitignore）
│   └── test/
├── deploy/                   # Caddy / systemd 示例
├── docs/                     # 设计、迁移、部署与静态预览
├── docker-compose.yml        # 应用 Compose（宿主机 Caddy 反代）
├── AGENTS.md                 # 项目规则与规则↔检查
└── package.json
```

## 路线图

- [ ] 邀请码轮换/吊销入口、修改既有用户角色
- [ ] 差评/避雷的编辑、撤回和完整生命周期
- [ ] 可信贡献者标识（基于审核通过记录，不只看夯/拉数）
- [ ] 宿主机常驻服务与独立备份定时器
- [ ] 多个服务实例或高并发时评估 PostgreSQL；当前单实例 SQLite 足够

## 文档

- [设计说明](docs/DESIGN.md) — 产品、数据模型、API、界面与验证
- [v2 迁移记录](docs/MIGRATION-V2.md) — 店铺/推荐/避雷的迁移决定与阶段状态
- [部署说明](docs/DEPLOY.md) — Docker Compose、宿主机 Caddy、数据持久化和备份
- [数据库说明](database/README.md) — 数据管线、表结构和更新命令
