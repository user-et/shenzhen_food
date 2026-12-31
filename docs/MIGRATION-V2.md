# v2 数据模型与迁移方案

> 状态：**阶段 A、B、C 核心已实施；源数据增量同步/WAL/备份已补齐；阶段 D 未开始。**  
> 配套 schema：[database/d1/0001_init.sql](../database/d1/0001_init.sql)。  
> 已确认的产品决定：浏览匿名；早期一人一邀请码（可重复登录、可吊销），绑定角色的码可审核；邀请用户和原表贡献者分开看；新店、推荐、避雷先审核；夯/拉评价即时；黑榜店铺只在黑榜可查；黑榜包含品牌/范围级提醒；`reviewer` 和 `admin` 都可以审核自己的投稿；没有地址的饮品/零食推荐按品牌级店铺合并（`shops.scope = 'brand'`）。

## 1. 为什么不能直接往 `places` 加字段

当前 `places` 的 276 行本质上是 **276 条推荐记录**，不是 276 家店：

- “一点点”和“1点点”合计 6 条、“瑞幸咖啡”和“瑞星咖啡”合计 5 条，可能是同一品牌或不同分店；`normalized_name` 不能直接当做唯一店铺键。
- 82 个推荐人姓名只是原表里的文本，不是账号；其中 40 位只贡献过 1 条。
- 27 条 `warnings` 中有“深圳所有歌志轩拉面”“地铁站所有的新疆烧烤”这类品牌/范围提醒，并不是一家具体门店。
- 当前 `places.warned` / `warning_count` 都是 0，`warnings` 按 `normalized_name` 没有匹配到任何 `places`。即使以后强行关联，连锁品牌也会误连。

因此先建立规范 `shops`，再让推荐和避雷都指向店铺，是这次重构的核心。

## 2. 数据库落地方式

推荐 **一个运行时 SQLite 库 + 独立原始快照**：

- 原始输入仍是 `database/source/sheet-data.json`，它保持可重建。
- 运行时库建议叫 `database/data/szms.sqlite`，里面同时放内容表和社区表。
- 源数据同步现由 `import-source.mjs`（`pnpm sync:db`）完成：先把新快照构造成源-only 影子库，再在一个事务里按稳定 id upsert 源店铺/推荐/报告；被移除的源行标记为 `hidden`，不物理删除，社区表与用户内容不触碰。导入前默认生成在线备份。
- `build-v2.mjs` 仍保留为全新空库的整库构建器，并继续拒绝覆盖已有社区数据的库；不要把它用于线上运行库的日常更新。
- 逻辑上仍分两块，便于权限和导入规则：
  - **内容区**：`shops`、`recommendations`、`reports`、`tips`、`categories`、`districts`、`source_tabs`、`about_notes`、`actions`、`likes_entries`、`app_meta`。
  - **社区区**：`users`、`invite_codes`、`sessions`、`submissions`、`recommendation_votes`、`legacy_shop_votes`、`shop_reviews`、`source_reviews`、`source_commenter_accounts`、`moderation_log`。

上一版草案写的是“内容库 + 社区库两个 SQLite 文件”。细化到外键和投票后，确认**物理上一个库、逻辑上分区**：`recommendation_votes.user_id/recommendation_id`、`legacy_shop_votes.user_id/shop_id`、`source_reviews.user_id/recommendation_id`、`submissions.result_*`、推荐人账号等都要跨表引用，物理拆库会让稳定 ID、事务和查询都变复杂。原始快照独立保存，已经能保证源数据可重建；阶段 A 先用带社区数据保护的整库构建；现在已接入增量导入，物理上仍是一个运行时库。

## 3. 实体关系

```text
users 1─N submissions 1─1 审核后生成 recommendations / reports / shops
users 1─N recommendation_votes
users 1─N legacy_shop_votes
users 1─N source_commenter_accounts / source_reviews
users 1─N invite_codes / sessions
shops  1─N recommendations          （好评/推荐）
       1─N reports                  （差评/避雷，target_kind = shop）
       1─N legacy_shop_votes        （旧整店票，只计入整店）
       1─N source_reviews           （已批准账号的原表追评）
recommendations 1─N recommendation_votes （网站评价：夯 1 / 拉 -1）
recommendations 1─N source_reviews       （追评保留所属推荐）
reports 也可以 target_kind = brand / area，此时没有 shop_id
```

- **推荐的“好评”** 存在 `recommendations`，原表的推荐记录和网站用户推荐都进入这里。
- **差评/避雷** 存在 `reports`，原表 `warnings` 迁入。两者指向同一家 `shops` 时，店铺页分别显示推荐和避雷，不互相污染字段。
- **评价** 存在 `recommendation_votes`，以推荐（一道菜/饮品）为单位：`value = 1` 为夯、`value = -1` 为拉，主键 `(user_id, recommendation_id)`，同一用户可以对同店多道推荐分别投票。和原表的 `likes_sheet/likes_log` 分开存储；`shop_stats` 把各条推荐的网站票相加，给出 `site_like_count` 和 `site_dislike_count`，页面展示时再合并。旧整店票在 `legacy_shop_votes`，只计入整店汇总，不再新增。
- **计数统一在店铺层**：`shop_stats.recommendation_count`、`report_count`、`site_like_count`、`site_dislike_count` 等由视图计算；不要把网站评价数写进每条 `recommendations`，也不要只维护一个手工计数。单条推荐的网站夯/拉由 API 从 `recommendation_votes` 按推荐聚合。
- **原表追评**：来源表里“备注”列是推荐正文，“反馈/夯/孬”列才是追评。只有管理员通过 `approve:commenters` 批准昵称、且该昵称映射到网站账号时，命名追评才进入 `source_reviews` 并从 `recommendations` 的备注数组移除；源昵称和账号不同名时用 `--alias 原表昵称=账号显示名`。无名追评、未批准昵称和推荐正文继续留在推荐卡。`source_reviews` 每次源同步按批准映射重建，`source_commenter_accounts` 是保留的社区映射。

## 4. 黑榜与可见性

已确认“黑榜店铺只在黑榜可查”：

- 普通首页、`/explore`、普通搜索：只返回 `shop_stats.recommendation_count > 0` 的店铺。饮品/零食的品牌级店铺会聚合多条推荐。
- 黑榜页/黑榜搜索：返回 `shop_stats.report_count > 0` 的店铺，哪怕 `recommendation_count = 0`。
- 黑榜还包含 `reports.target_kind = 'brand' | 'area'` 的提醒，它们不是 `shops`，只在黑榜出现。
- 黑榜-only 店铺的详情页可以通过黑榜进入，显示“暂无推荐 / 有避雷记录”；不接受从全局搜索落到它。
- 黑榜-only 店铺没有可评价的推荐卡片，因此网站夯/拉评价只对已进入推荐列表的店铺开放。若以后需要给避雷报告做“有用”投票，另建 `report_votes`，不要复用 `recommendation_votes`。
- 如果某家黑榜-only 店铺后来被用户推荐，继续使用原来的 `shops` 记录，不做第二家店；它会同时出现在普通推荐和黑榜，并在普通卡片上显示避雷提示。

## 5. 邀请码、登录与审核角色

### 邀请码怎么创建

第一阶段没有公开注册入口，因此邀请码由 **管理员创建**：

1. **首次引导**：系统还没有任何账号时，由有容器/宿主机 shell 权限的人运行一次性 CLI，创建第一个 `admin` 用户并生成邀请码。CLI 只把明文码打印一次，数据库只保存哈希。
2. **后续管理**：admin 登录后在用户管理页创建成员/审核员（填写显示名、角色、备注），系统生成该用户的邀请码；界面只显示一次，之后只能重发/吊销，不能查看旧码。
3. **发放**：一个用户一个有效邀请码。管理员把码发给本人；该码可登录、失效或吊销后可重新生成。不要把审核码发给多人共用。
4. **数据**：`users.role` 决定权限；`invite_codes` 存哈希、标签、创建人、过期/吊销时间；`sessions` 存登录会话。码是登录凭证，等同于密码，不能写入日志。

首批 admin 的显示名和邀请码需要在阶段 B 开始时确定；之前不会自动创建账号。

- 浏览永远不需要登录。
- 邀请码按**一人一码**发放，不共用一个审核码。`invite_codes.user_id` 绑定一个用户；角色存放在 `users.role`。
- 角色先支持 `member`、`reviewer`、`admin`；这就是“后续配置角色”的基础，管理界面以后再加。
- 邀请码第一阶段充当登录凭证：随机长码、数据库只存哈希，登录后发放 HttpOnly session cookie；可以吊销和轮换。它实际上等同密码，不能写进日志或客户端资源。
- `reviewer` 和 `admin` 都可以审核自己的投稿。审核通过/拒绝都写 `moderation_log`。
- 现有原表贡献者姓名不转换成账号，也不给“认证”徽章；等他们领取/被邀请后，才有 `user_id`。
- 需要审稿的入口：新店、推荐（最初阶段）、避雷/差评。夯/拉评价即时生效，但要求登录且一人一道推荐一票。

## 6. 防垃圾数据

邀请制降低门槛，但不能代替审核。建议默认规则：

1. 所有新店、推荐、避雷先写 `submissions`，状态为 `pending`，不会直接进入公开表。
2. 审核员在队列里可以：通过、拒绝并填写理由、合并到已有店铺、要求补充信息。
3. 新店去重使用 `规范店名 + 区 + 地址/分店`；审核界面展示相似候选，人工决定合并或新建，不能只按店名去重。
4. 邀请码一人一码；登录失败限速；登录会话有有效期；可以吊销用户或码。
5. 写接口做同源/CSRF 校验，要求登录，限制请求体和频率；夯/拉评价一人一道推荐一票，可改选/取消；同一个用户限制每天投稿数量（例如首批 5 条，数值可配置）。
6. 新店要求填写名称、区、地址/分店、推荐理由；网址、广告联系方式、明显无内容信息拒绝。
7. 审核日志记下所有动作；被拒绝的投稿保留在 `submissions`，便于分析刷量模式。
8. 对“品牌/范围”类避雷不要求 `shop_id`，避免把范围提醒强行变成假门店。
9. 无地址的饮品/零食推荐按品牌级店铺归并（`shops.scope='brand'`）；有地址的门店按分店处理。品牌别名需要人工确认后写入 `build-v2.mjs` 的 `BRAND_ALIASES`；当前已确认 `1点点` → `一点点`、`瑞星咖啡` → `瑞幸咖啡`，其他写法不自动合并。

## 7. 旧数据迁移

迁移规则：

| 旧表 | 新表 | 处理 |
| --- | --- | --- |
| `places` 276 行 | `shops` + `recommendations` | 每行先迁成推荐记录；按归一化名称 + 区 + 地址/分店归并出店铺。`recommendations.id` 尽量保留旧 ID，用于旧链接重定向。 |
| `places.recommender` | `recommendations.recommender_name` | 原表贡献者先当历史文本，不建账号；`user_id` 留空。 |
| `places.likes` / `praise` / `criticism` 等 | `recommendations.source_*` | 保留来源；不混进网站 `recommendation_votes`。`shop_stats` 汇总。 |
| `warnings` 27 行 | `reports` | 具体门店建 `target_kind='shop'` 并关联 `shops`；品牌/范围类建 `target_kind='brand'/'area'`。 |
| `actions` / `likes_entries` | 原样保留 | 作为源表历史记录；不直接等于网站互动。 |
| `tips` / `about_notes` / `categories` / `districts` / `source_tabs` / `app_meta` | 原样保留 | 继续使用；`app_meta` 增加 `schema_version`。 |

迁移必须先做一次人工核对：

- 276 条推荐归并店铺时存在真/假重复（品牌连锁、无地址的饮品/零食）；不能自动按名字合并。
- 27 条避雷当前至少 2 条明确不是单店；其余需要人工确认。
- 27 条避雷里 11 条没有 `avoid_dishes`，2 条没有地址；黑榜-only 店铺的区/分类可能为空。
- 饮品/零食没有地址的推荐按品牌级店铺合并；品牌写法差异需要别名核对（已确认 `1点点` 与 `一点点`、`瑞星咖啡` 与 `瑞幸咖啡` 合并）。其他类别缺地址的推荐仍需人工判断。
- 旧详情链接 `/place/:id` 需要解析到对应推荐/店铺后重定向到新的店铺 URL，避免上线后 404。
- 原表的 `warnings` 与 `places` 目前匹配数为 0；迁移后能按 `shops` 明确关联，不需要依赖模糊店名匹配。

## 8. 分阶段实施

**阶段 A：迁移只读内容 + v2 schema（已实施）**

1. 备份当前数据库和快照。
2. 创建 v2 库，迁移分类/区域/攻略/说明/来源元数据。
3. 生成首版店铺归并表，人工确认重复与品牌/范围避雷。
4. 迁移 276 条推荐和 27 条报告；对旧链接做兼容。
5. 更新读取 API/页面，落实“黑榜-only 不进入普通搜索”的规则；补充 API 与迁移检查。
6. 站点继续只读、可匿名浏览；评价、投稿、审核入口先不开放。

**阶段 B：邀请码登录 + 审核队列（核心已实施）**

1. 建 `users` / `invite_codes` / `sessions`；创建首批 admin/reviewer 账号和邀请码。
2. 新店、推荐、避雷投稿 API 和审核队列；审核通过后写入公开表。
3. 审核权限（`reviewer` 和 `admin` 都可自审）、审计日志。

**阶段 C：网站评价（夯 / 拉，已实施）**

1. 登录用户一人一道推荐一票，可投夯或拉，可改选或取消；同一家店的多道推荐可以分别投票。`recommendation_votes.value` 保存 1 / -1，`shop_stats` 按推荐汇总出 `site_like_count` / `site_dislike_count`。
2. 详情页在每条推荐卡片上提供夯/拉评价按钮；黑榜-only 店铺没有推荐，不显示评价入口。

**阶段 D：推荐人可信标识（后续）**

- 先保留“原表贡献者”和“邀请用户”的原样身份标签。
- 以后根据 `user_contribution_stats` 里“审核通过的贡献数、被拒绝次数、是否被暂停”等做可信贡献者徽章，**不要只用点赞数或夯/拉数**。
- 现有 82 个名字没有账号身份，不能被自动标记为受认可。

## 9. 实施与验证

- `pnpm build:db` 现在执行 `build-v2.mjs`：276 条推荐 → 262 家可检索店铺 + 24 家黑榜-only 店铺（286 家活跃，另有 2 条合并跳转旧店铺）；41 家饮品/零食品牌级店铺；27 条避雷保留为 27 条报告。品牌别名在 `build-v2.mjs` 的 `BRAND_ALIASES` 中维护；`1点点` 的 2 条推荐并入 `一点点`，`瑞星咖啡` 的 2 条推荐并入 `瑞幸咖啡`，旧店铺保留 `status='merged'`、`merged_into`，详情接口会把旧店铺链接解析到合并店铺。
- 生成文件：`database/data/szms.sqlite`；`database/data/shenzhen-food.sqlite` 保留为 v1 legacy。
- 后端默认读取 v2；`/api/items`、详情、避雷、搜索联想和统计已切换。旧推荐 ID 仍可解析到所属店铺。
- 普通检索/联想排除黑榜-only 店铺；黑榜仍能查到全部 27 条报告。
- 阶段 C 最终实现：`POST /api/recommendations/:id/vote` 的 body 为 `{ value: 1 | -1 }`，同一用户对同一条推荐再次投同一项会取消，投另一项会改选；`recommendation_votes.value` 保存 1 / -1。店铺统计由 `shop_stats` 把该店所有已发布推荐的网站票相加；黑榜-only 店铺没有推荐，不提供评价入口。页面展示时：夯 = 原表点赞 + 原表夯 + 网站夯，拉 = 原表拉 + 网站拉，打卡 = 夯 + 拉。2026-12-17 的旧库迁移见 `pnpm migrate:votes`（幂等、默认先备份）。
- 旧整店票迁移：旧 `votes` 表删除前，带 `recommendation_id` 的票保留到对应推荐；只有一条已发布推荐的店，整店票落到那条推荐；多条推荐店无法归属的整店票进入 `legacy_shop_votes`，只计入整店汇总，不摊到某道菜。新界面不再提供整店投票按钮，整店数字 = 各条推荐 + 旧整店票。
- 持久化补齐：运行库使用 WAL；`backup-db.mjs` 用 `VACUUM INTO` 做在线备份并清理过期备份；服务进程默认每 24 小时自动备份；`import-source.mjs` 可重复执行且保留社区数据。当前线上已成功执行一次增量同步并留下导入前备份。
- 现有检查：`pnpm test` → 75 pass（含 v1 导入、v2 归并、品牌别名合并与旧店铺跳转、旧整店 votes 迁移到推荐级/legacy（含缺列旧表）、今天吃什么随机筛选/排除上一家、原表追评分类/抽取与源同步重建、昵称别名映射已有账号、源数据增量同步与社区保护、WAL/备份/自动备份、v2 API 与多条推荐搜索、社区/邀请码/审核、微信双通道登录/绑定/角色调整/备用登录码与管理员重置登录码、按推荐夯/拉与同店多道分别投票、游客评价/打卡、用户文字评价与管理员隐藏、前端纯函数、区域分布、首屏 JS 预算/路由按需加载、D1/Cloudflare 双运行时与自动同步、静态 ETag/304 和读缓存数据版本失效）；临时 DOM 烟测覆盖匿名与管理员工作台、按推荐夯/拉切换与取消、多条推荐的列表/详情展示、今天吃什么弹层、区域分布页、原表追评展示、管理员重置登录码、反馈展示、路由遍历、滚动位置恢复和地图入口。
- 用户文字评价已实现：`shop_reviews` 一人一店一条，提交后立即公开，作者可编辑/撤回；管理员可在工作台隐藏/恢复，操作写入 `moderation_log`；旧库迁移见 `pnpm migrate:reviews`。
- 原表追评已实现：`source_reviews` 存放从反馈列抽出的、映射到批准账号的命名追评；详情页把网站评价和追评合并成分页的「全部评价」列表（每页 3 条），输入区在顶部，页面不显示来源标签或推荐链接，`source_reviews` 仍保留来源与所属推荐。无名追评、未批准昵称和推荐正文留在推荐卡。批准昵称用 `pnpm approve:commenters ...`，昵称和现有账号不同名时用 `--alias 原表昵称=账号名`，表迁移用 `pnpm migrate:source-reviews`。
- 阶段 B 核心已实现：`users / invite_codes / sessions / submissions` 使用；`create-user.mjs` 初始化管理员；工作台支持邀请码登录、成员/审核员/管理员角色、新店/推荐/避雷投稿、待审队列和审核审计；审核员和管理员都允许自审。
- 当前运行库已有真实管理员 `管理员`（密码学邀请码只显示一次，不在文档中保存明文）；`backend/test/community.test.mjs` 覆盖登录、邀请码、权限与审核流程。
- 微信登录：`auth_identities` 存微信身份，`oauth_states` 存一次性 OAuth 状态；登录页支持服务号网页授权和网站应用扫码登录，首次微信登录自动注册 `member`，填邀请码可认领预建角色账号，登录后可在工作台绑定微信或按需生成/轮换备用登录码；管理员可在用户列表修改角色，也可为其他用户生成或重置登录码（旧码立即失效，新码只显示一次并写入审计日志）。旧库迁移见 `pnpm migrate:wechat`。
- 尚未实现：差评的完整生命周期、可信贡献者标识；微信登录真实 AppID/AppSecret 尚未配置，宿主常驻进程/Caddy 上游稳定化仍需单独部署确认。

## 10. 已确认事项

1. 已确认：一人一码；按草案作为登录凭证（可重复登录、可吊销；第一阶段不接邮箱/手机号）；审核码单独发放，不共用。
2. 已确认：黑榜-only 店铺只在黑榜可查；详情页只从黑榜进入，且没有评价入口。
3. 已确认：物理上一个运行时库（内容/社区逻辑分区），原始快照仍独立。
4. 已确认：饮品/零食的无地址记录合并成品牌级店铺（`scope='brand'`）；`1点点` 与 `一点点`、`瑞星咖啡` 与 `瑞幸咖啡` 是同一家，已合并；其他品牌别名仍需人工核对。
5. 已确认：`reviewer` 和 `admin` 都可以审核自己的投稿，并记录审计日志。

首个 `admin` 的显示名已确认为 **管理员**；首批审核员不预置，由管理员在工作台自行创建并生成各自的邀请码。
