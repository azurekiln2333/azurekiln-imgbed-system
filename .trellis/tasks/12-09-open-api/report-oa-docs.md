# Open API 文档交付报告（oa-docs）

- 任务：`.trellis/tasks/12-09-open-api`
- 角色：`mc-pipe = oa-docs`
- 分支：`feat/media-compression-live`
- 状态：完成

## 修改文件

- `docs/api.md`：中文第三方 API 手册，覆盖 Bearer JWT/API token、`upload/read/write` 作用域、会话与令牌权限边界、错误码、所有令牌可调用路由、上传 multipart 字段和 `meta.client_processed`、`api_upload_policy`、Android/Samsung Live、thumb/archive/live variant、大小限制、curl/fetch/Python 示例、分页图库、统计、备份、`PUBLIC_BASE_URL` 和管理接口边界。
- `docs/openapi.yaml`：OpenAPI 3.1，包含 bearerAuth、上传表单、上传响应、`Links`、图片列表行、压缩策略、错误响应、公开媒体、图库/统计/备份/挂载点/策略查询和登录注册接口。
- `docs/clients/sharex.sxcu`：ShareX custom uploader；POST multipart，文件字段 `image`，Authorization Bearer，读取 `links.url`、`links.thumb` 和 `error`。
- `docs/clients/picgo.md`：PicGo Web Uploader 配置，`paramName=image`、`jsonPath=links.url`、自定义 Authorization，并补充 uPic/Flameshot 与安全排障说明。
- `README.md`：新增 API 章节，链接 API 中文手册、OpenAPI、ShareX 和 PicGo 文档，并提示生产设置 `PUBLIC_BASE_URL`。
- `.trellis/tasks/12-09-open-api/report-oa-docs.md`：本报告。

## 校对的最终实现契约

其他实现者完成后，已逐个读取并按最终代码修正文档：

- `server/middleware/auth.js`、`server/middleware/scope.js`：JWT 自动拥有三种作用域；API token 只使用存储的白名单作用域；旧表仅在实际 `ER_BAD_FIELD_ERROR` 时按全作用域兼容；`requireScope` 使用 OR 语义；`denyToken` 返回 `token_not_allowed`；管理员权限必须是 JWT admin session，管理员 API token 仍是用户所有权范围。
- `server/routes/tokens.js`：创建 token 默认仅 `upload`；作用域数组去重并排序后存 CSV；明文只在创建响应出现一次；token 管理仍是 JWT session-only。
- `server/routes/upload.js`：实际路由为 `POST /api/upload`；必需 `image`，可选 `thumb/original/live_video/meta/mount_key/is_private`；响应保留旧相对 `url`/`variants`，新增绝对 `links`，`direct_url` 等于 `links.url`，不暴露 AList host；上传作用域为 `upload`。
- `server/routes/images.js`：实际 PATCH 为 `PATCH /api/images/{image_key}`，删除仍为 `DELETE /api/images/{id}`；列表、stats、backups、patch、delete、manual backup 分别按最终 scope/owner 规则记录；manual backup 复制展示对象及已登记 variants，并使用 `CONFIG.defaultAlist`。
- `server/utils/publicUrl.js`：`PUBLIC_BASE_URL` 优先；否则按受信 loopback proxy 的协议/Host 推导；`links.thumb` 始终生成，因为 thumb 缺失时图片路由回退展示图；archive/live 只有实际存在时生成；markdown/html/bbcode 字段已写入示例。
- `server/app.js`、`deploy/nginx.conf`、`web/nginx.conf`、`.env.example`、`docker-compose.yaml`：`PUBLIC_BASE_URL`、`trust proxy=loopback` 和 forwarded host/proto 传递均已与部署文档一致。

## 提交

1. `7eb5864 docs(api): add third-party client API reference`
2. `b5d7ec0 fix(docs): align OpenAPI paths and ShareX headers`
3. 报告文件提交：本次报告提交（与本文件同一批，使用 `docs(api): report documentation delivery`）

所有提交均只按文件名显式 `git add`，未使用 `git add .` / `git add -A`；没有 rebase、amend、force push、切换分支，也没有本地运行测试、构建、dev server、浏览器、Docker 或数据库迁移。

## CI 验证

在最终实现集成阶段观察到的最近绿色运行：

- <https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48315512217>
- `test`：success；服务端所有测试通过（包含 token scope、public URL、上传、权限/所有权和变体备份回归）。
- `web`：success；构建、媒体单测及真实 AVIF/WebP/HEIC Chromium smoke 通过。
- `image`：branch push 下按既有 workflow 预期 skipped。

文档校对提交后会再次使用 `gh run list --branch feat/media-compression-live --limit 5`、`gh run watch <id> --exit-status`；若 CI 失败，只修本文档负责的文件，并在本报告补充原因。文档本身未引入运行时依赖，CI 重点是仓库全量回归和文档所在提交不破坏构建/服务端测试。

## 遗留问题

- 未执行本地 OpenAPI linter、YAML parser 或 Markdown renderer，遵守任务的 CI-only 规则；`openapi.yaml` 已按 OpenAPI 3.1 结构静态校对。
- OpenAPI 文档覆盖本任务要求的公开/令牌调用接口；控制台管理类 provider/user/token 写接口在中文文档中明确为 JWT session-only，但未把所有管理 CRUD 扩展成第三方 OpenAPI 操作，因为 API token 不可调用这些接口。
- 公开 `GET /api/direct/{image_key}` 的历史实现仍负责向 AList 解析存储直链；上传响应的 `direct_url` 已由最终上传实现改为公开 `links.url`，文档没有把 AList 管理 URL 当作第三方上传返回值。
- 真实设备、外部代理拓扑和物理 Android Live 样本仍属于集成部署验证，不是文档任务可在本地补做的验证项。
