# backend/

Node 24 内置 `node:http` + `node:sqlite`，无运行时依赖。

- `src/server.mjs`：HTTP 服务、`/api/*` 路由、静态文件、SPA 回退、基础安全头；CLI 入口会监听 `SZMS_HOST:SZMS_PORT`。
- `src/repository.mjs`：v2 只读查询（店铺、推荐记录、避雷报告）、搜索参数化与转义、避雷归组、看板统计。
- `test/api.test.mjs`：用真实构建的 SQLite 启动服务并请求接口。

```bash
pnpm build:db
node backend/src/server.mjs
# 默认 http://127.0.0.1:43118
```

环境变量：`SZMS_PORT`（默认 43118）、`SZMS_HOST`（默认 127.0.0.1）、`SZMS_DB_PATH`、`SZMS_FRONTEND_DIR`。不要用容器的 `PORT=8080`，那是 DSH 的外层 Caddy 端口。

完整接口表与行为见 [docs/DESIGN.md](../docs/DESIGN.md#5-api)。
