# 宿主机 Caddy 反向代理

这个项目的 Compose 栈只启动 Node 应用，**不包含 Caddy**。域名、TLS 和 80/443 端口由宿主机上已有的 Caddy 负责，再把请求反代到 Compose 发布到宿主机回环地址的 `127.0.0.1:43118`。

## 拓扑

```text
浏览器
  │ HTTPS  https://szms.agentloom.cn
  ▼
宿主机 Caddy（TLS 终止 + 按 host 路由；独立于 Compose 运行）
  │ HTTP   127.0.0.1:43118
  ▼
Docker Compose 发布端口（仅宿主机 loopback）
  ▼
Node 容器（backend/src/server.mjs）
  ▼
SQLite（宿主机挂载的 database/data）
```

Caddy 不负责静态文件；所有 HTML/JS/CSS 和 `/api/*` 都由 Node 容器提供。项目服务只处理 HTTP，不负责证书，也不依赖域名 Host 头。

## 启动

前提：宿主机已有 Docker Compose 和正在运行的 Caddy，DNS 已解析到宿主机。

```bash
# 1. 宿主机项目目录下启动应用
docker compose up -d
docker compose ps
curl -sS http://127.0.0.1:43118/api/health

# 2. 核对 Caddy 站点块：上游必须是 127.0.0.1:43118
#    deploy/Caddyfile 是可用的站点块示例
caddy reload --config /etc/caddy/Caddyfile

# 3. 验证公网
curl -sS https://szms.agentloom.cn/api/health
```

`docker-compose.yml` 绑定的是 `127.0.0.1:43118:43118`，所以没有 Caddy 时只能从宿主机本机访问，不能从公网或同机其他容器直接访问。Caddy 必须能在宿主机网络命名空间中访问这个 loopback 端口。

首次从旧的临时 Node 后台进程切换时，先停掉旧 Node，确认 43118 只由 Compose 使用，再 reload Caddy；不要同时运行两个应用实例写同一个 SQLite。

## 本地路由验证（不需要改 DNS）

`deploy/Caddyfile.local-test` 监听 43119，不申请证书，只按 Host 头验证代理路由：

```bash
# 终端 A：启动 Compose
docker compose up -d

# 终端 B：启动本地测试 Caddy
caddy run --config deploy/Caddyfile.local-test --adapter caddyfile

# 终端 C：Host 为 szms 时应代理到 Compose 应用
curl -sS -H 'Host: szms.agentloom.cn' http://127.0.0.1:43119/api/health
# {"ok":true,...}
```

## 排障

- **TLS 握手 `internal error`**：通常发生在 Caddy 到 Node 之前，先查 DNS 是否已指向宿主机、80/443 是否可达，以及 Caddy 的 ACME 日志。
- **证书正常但返回 502**：说明 Caddy 正常，但 upstream 连不上。检查 `docker compose ps`、`docker compose logs szms`，以及 `deploy/Caddyfile` 是否使用 `127.0.0.1:43118`。
- **502 且端口没有监听**：检查 Compose 是否启动、`43118` 是否被旧的 Node 进程占用，或数据目录权限是否导致容器退出。
- **Caddy 写到 `127.0.0.1:43118` 却访问不到**：确认 Caddy 在宿主机运行（不是在另一个隔离网络的 Compose 服务里）；如果 Caddy 也在 Compose 中，应改用服务名和 Compose 内部网络，而不是 loopback。
- **容器日志显示数据库不可写**：容器以 UID 1000 运行；检查 `database/data` 和 `database/backups` 的属主与权限。
- **改了 `docker-compose.yml` 的端口**：同步修改 Caddy 的 `reverse_proxy` 上游。
