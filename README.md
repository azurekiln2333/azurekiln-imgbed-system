# Azurekiln ImgBed System

[![Build and release](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/workflows/build-and-release.yml/badge.svg)](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/workflows/build-and-release.yml)

数字馆长图床系统。`web/` 是 Vue 3 + Vite 前端，`server/` 是 Node.js + Express API。前端构建产物是静态文件，运行时不需要 PHP。

## 本地开发

1. 安装 Node.js 20.19+，准备 MySQL 和 AList。
2. 在 MySQL 中执行 `server/database.sql`。已有旧版数据库时，按实际版本执行 `server/migrate-*.sql`，先备份数据。
3. 复制根目录 `.env.example` 为 `server/.env`（Docker 部署用部署目录 `.env`），填写数据库、随机 JWT 和 AList 配置；普通 Node 生产部署还需设置 `NODE_ENV=production`。`.env` 不会提交到 Git。SQL 脚本使用 `image_azurekiln_cn`，务必使脚本 `USE` 与 `DB_NAME` 一致。
4. 运行后端：`cd server && npm ci && npm start`。默认监听 `127.0.0.1:4000`。
5. 运行前端：`cd web && npm ci && npm run dev`。打开 Vite 输出的地址。

Vite 将 `/api` 和 `/img` 代理到后端，默认目标为 `http://127.0.0.1:4000`。若后端端口不同，启动 Vite 前设置 `API_TARGET`。

## 部署

上线前必须完成[生产安全清单](docs/security.md)：随机 JWT 密钥、关闭公开注册、管理员引导、固定公开域名、HTTPS、配额/备份与数据库迁移。`is_private=1` 仅表示用户存储目录，图片、存档和动态视频链接仍是公开的；请勿上传敏感内容。

在 `web/` 执行 `npm ci && npm run build`，将 `web/nginx.conf` 中的域名与 `root` 改为实际值后启用。Nginx 服务 Vue 页面，并将 `/api/`、`/img/` 转发到后端。前端使用同源路径，不需要把 API 地址或密钥写入构建产物。

### Docker 部署

CI 在推送 `v*` tag 时构建 all-in-one 镜像（容器内 nginx 服务前端并代理本机 Node API）并发布到 GHCR。服务器上：

1. 把 `docker-compose.yaml`、`.env.example` 复制到部署目录，`.env.example` 复制为 `.env` 并填写 JWT、数据库和 AList。宿主机 Nginx 将站点反代到 `127.0.0.1:8080`；需要直接访问时把 `IMGBED_BIND_HOST` 改为 `0.0.0.0`。
2. 宿主机 MySQL 仅允许 Docker 网桥/必要来源访问；通过 `host.docker.internal`（compose 已配置 `host-gateway`）访问宿主机，无需 host 网络模式。若调整 MySQL 监听地址，必须同时收紧防火墙与数据库账号来源，禁止公开 3306；不要给应用全局 root 权限。
3. 按[安全清单](docs/security.md)初始化数据库和首个管理员后，启动：`docker compose pull && docker compose up -d`。镜像以 UID/GID 1000 运行，内部 nginx 使用 8080；`uploads` 是有界临时盘，持久对象在 AList，请备份数据库及全部存储对象。
4. Watchtower 默认按 `WATCHTOWER_POLL_INTERVAL`（10 分钟）检查匹配标签的容器并自动更新。Docker socket 等价宿主机 root 权限；需要审核发布/维护窗口时，禁用该服务并固定 `IMGBED_IMAGE` 的已审核版本或 digest。
5. 首次发布后 GHCR 包默认私有：在 GitHub 的 Packages 页面把它改为 Public，或在服务器上 `docker login ghcr.io` 后再 pull。

公开注册默认关闭，仅 `ALLOW_REGISTER=true` 时开放；前端通过 `GET /api/auth/config` 读取状态。首个管理员由空库启动时的 `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` 安全引导，完成后移除这两个变量，绝无默认密码。登录调用 `POST /api/auth/login`。生产固定设置 `PUBLIC_BASE_URL=https://你的域名`，否则须配置精确的 `PUBLIC_HOSTS` 白名单；图片直链统一为 `/img/<image_key>`。完整部署、两个增量迁移脚本、限流、Cloudflare/R2 成本控制和更新流程见[安全清单](docs/security.md)。

## API

第三方网站、脚本、PicGo 和 ShareX 可使用 API 令牌调用上传、图库读取、图片修改与备份接口。令牌作用域、客户端自行压缩字段、动态照片与缩略图/存档/live 变体说明见 [中文 API 文档](docs/api.md)；完整机器可读接口见 [OpenAPI 3.1](docs/openapi.yaml)。可直接导入的 [ShareX 配置](docs/clients/sharex.sxcu) 和 [PicGo 配置说明](docs/clients/picgo.md) 也已提供。生产部署建议设置 `PUBLIC_BASE_URL`，让上传响应中的 `links.url` 等绝对链接稳定指向公开站点。

## 仓库约定

根目录是唯一用于此系统的 Git 仓库。`web/` 和 `server/` 的旧 Git 元数据保存在当前机器的 `.git-archives/`，该目录不会推送；旧历史也可从各自原远端获取。提交消息使用 Conventional Commits，例如 `feat(web): migrate dashboard to Vue`、`fix(server): preserve provider credentials on edit`。
