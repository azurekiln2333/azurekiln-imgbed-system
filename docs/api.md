# Open API 使用说明

本说明适用于本项目的第三方客户端、PicGo、ShareX、脚本和其他自建前端。除图片公开读取接口外，API 根路径为 `https://你的域名/api`。部署在子路径时，按实际反向代理路径调整。

- OpenAPI 3.1 描述：[`openapi.yaml`](./openapi.yaml)
- ShareX 配置：[`clients/sharex.sxcu`](./clients/sharex.sxcu)
- PicGo 配置：[`clients/picgo.md`](./clients/picgo.md)
- 生产部署与升级安全清单：[`security.md`](./security.md)
- 图片公开 URL 使用 `/img/<image_key>`；代理应将它转发到后端 `/api/img/<image_key>`。

## 快速开始

1. 在控制台的「API 令牌」中创建一个令牌。仅上传时选择 `upload`；上传后还需从 API 查看图库时增加 `read`；删除、改描述或手动备份时增加 `write`。只授予客户端所需权限。
2. 将令牌保存在密码管理器或部署环境变量中，不要放入网页源码、公开仓库或客户端截图。
3. 请求中传入 `Authorization: Bearer <令牌>`。令牌只在创建成功时以明文显示一次，服务端仅存储 SHA-256 哈希。

```sh
export IMGBED_BASE_URL='https://img.example.com'
export IMGBED_API_TOKEN='替换为控制台新建时显示的令牌'
```

基础上传（`upload` 权限）：

```sh
curl --fail-with-body -X POST "$IMGBED_BASE_URL/api/upload" \
  -H "Authorization: Bearer $IMGBED_API_TOKEN" \
  -F 'image=@./photo.jpg;type=image/jpeg'
```

成功响应中的 `links.url` 是绝对公开图片地址；旧字段 `url` 继续返回相对地址。

## 认证、身份与令牌权限

受保护的接口使用 Bearer 认证。JWT 登录会话可以通过 `POST /api/auth/login` 获取；也可在控制台为第三方客户端单独创建 API 令牌。不要把登录密码当成 API 令牌使用。JWT 固定 HS256 并有有效期，服务端每次请求重新检查账号当前状态和角色；被禁用/删除的用户不能继续使用旧 JWT 或 API 令牌。前端缓存的角色不是授权依据。

### 公开认证接口

- `GET /api/auth/config`：无需令牌，返回 `{ "allow_register": false }`。只有服务端 `ALLOW_REGISTER=true` 时为 `true`；不暴露用户数、引导状态或密钥。客户端读取失败时应默认隐藏注册，但保留登录。
- `POST /api/auth/login`：JSON `{ "username": "your-user", "password": "your-password" }`，成功返回 `{ "token": "<JWT>", "user": { "id": "uid_...", "username": "your-user", "role": "user" } }`。错误凭据/禁用账号统一返回 `401`；无效格式返回 `400`。现有短密码账号仍可登录，但密码不能超过 72 个 UTF-8 字节。
- `POST /api/auth/register`：同样的 JSON；用户名须为 3–20 位字母、数字、点、下划线或连字符，密码至少 12 个字符、不超过 72 个 UTF-8 字节且无 NUL。仅开放注册时可用，否则 `403 { "error": "公开注册已关闭，请联系管理员", "code": "registration_closed" }`。成功与登录响应相同，但角色始终为 `user`。客户端不得提交/依赖 `role`、`status` 等提升权限字段。
- 首个管理员仅通过空库启动时的 `BOOTSTRAP_ADMIN_USERNAME` / `BOOTSTRAP_ADMIN_PASSWORD` 创建，完成后移除这两个变量；不存在“第一个公开注册者自动成为管理员”的入口，详见[生产安全清单](security.md)。

认证响应禁止缓存。不要跟随不可信重定向发送密码/令牌。浏览器控制台为兼容性将 JWT 保存在 localStorage，退出或受保护 JSON/XHR 返回 `401` 时清理会话；它不能替代 CSP/XSS 防护。退出登录不会撤销已泄露的 JWT；需禁用账号或轮换 JWT 密钥。API 令牌需单独停用/删除。

API 令牌作用域如下：

| 作用域 | 能力 | 适用场景 |
|---|---|---|
| `upload` | 上传图片；读取挂载点与压缩策略（用于客户端准备上传） | 上传器、桌面客户端 |
| `read` | 列出本人图片、查看本人统计与备份状态；读取挂载点与压缩策略 | 图库、状态查询脚本 |
| `write` | 删除/修改本人图片、发起本人图片的手动备份 | 管理脚本 |

接口路由实际要求见下方接口目录。需要多个作用域时，为令牌同时分配所需权限；`GET /api/mounts` 和 `GET /api/settings/compression` 任一 `upload` 或 `read` 即可。`POST /api/upload` 必须有 `upload`，图片变更与备份必须有 `write`，读接口必须有 `read`。

权限范围是路由能力，不会扩大图片所有权：普通用户及 API 令牌只可查看、操作自己的图片。只有通过 JWT 登录的管理员会话可以读取/管理全部图片；即使管理员本人创建的 API 令牌也不能代替管理员登录会话查看全站数据。

令牌不能调用管理写接口，包括存储节点、挂载点、用户、令牌管理和修改压缩策略。令牌也不能管理其他令牌。公开图片读取不需要 Bearer 凭据。

**已有令牌**：完成 `server/migrate-token-scopes.sql` 后，迁移字段默认值为 `upload,read,write`，因此既有令牌保留原有能力。尚未执行迁移时，服务端兼容旧表，并将旧令牌视为全作用域；新建令牌需要先完成迁移。不要因兼容行为长期跳过数据库迁移。

### 接口权限速查

| 方法与路径 | 认证 | 令牌权限 / 可见范围 |
|---|---|---|
| `GET /api/auth/config`、`POST /api/auth/login`、`POST /api/auth/register` | 无 | 配置/登录公开；注册受 `ALLOW_REGISTER` 限制 |
| `POST /api/upload` | Bearer | `upload`；上传到当前用户有权使用的挂载点 |
| `GET /api/mounts` | Bearer | `upload` 或 `read`；仅返回可见挂载点 |
| `GET /api/settings/compression` | Bearer | `upload` 或 `read` |
| `GET /api/images` | Bearer | `read`；令牌/普通用户只看本人图片，管理员 JWT 可看全站 |
| `GET /api/stats` | Bearer | `read`；图片统计受图片所有权限制 |
| `GET /api/images/{image_key}/backups` | Bearer | `read`；仅限本人图片 |
| `PATCH /api/images/{image_key}` | Bearer | `write`；仅限本人图片 |
| `DELETE /api/images/{id}` | Bearer | `write`；仅限本人图片 |
| `POST /api/images/{image_key}/backup` | Bearer | `write`；仅限本人图片 |
| `GET /api/img/{image_key}`、`GET /api/direct/{image_key}` | 无 | 公开图片，不需令牌 |

`GET /api/providers`、`/api/tokens*` 和全部管理写接口均只接受 JWT。节点/挂载点写操作、`/api/users*`、`PUT /api/settings/compression` 额外要求当前管理员角色，服务端强制检查；普通 JWT 只能管理自己的令牌/图片或读取被允许的配置列表。非管理员列表不会包含节点 API 地址、AList 用户名或存储凭据。

## 错误响应

JSON 错误一般使用以下结构；部分历史路由只返回 `error`，不会包含 `code`。

```json
{ "error": "权限不足", "code": "insufficient_scope" }
```

| HTTP | 含义 | 处理建议 |
|---:|---|---|
| `400` | 参数、字段、上传数据或图片格式无效 | 按 `error` 检查请求体和 multipart 字段 |
| `401` | Bearer 缺失、无效、过期，或账户不可用 | 登录取得新 JWT，或在控制台轮换令牌 |
| `403` | 作用域不足（`insufficient_scope`）、API 令牌调用受限（`token_not_allowed`）、注册关闭（`registration_closed`）、管理员会话不足（`admin_required`）或其他会话角色不足 | 检查配置/权限；不要尝试用管理员 API 令牌绕过登录会话限制 |
| `404` | 图片、令牌或变体不存在/已删除，或图片对当前身份不可见 | 检查 key/id；跨用户资源按不存在处理，无默认存储路径回退 |
| `409` | `image_conflict`：全局内容 key 与不可覆盖的记录/路径冲突；`last_admin`：试图禁用或删除最后一个有效管理员 | 不要自动重试覆盖、改变所有权或探测外部用户；管理员变更需保留至少一个有效管理员 |
| `413` | 网关、JSON/HTTP 层拒绝超限请求 | JSON 最大 64 KiB；multipart 限制见下文。部分历史单文件超限仍返回 400，代理响应可能不是 JSON |
| `429` | `rate_limited` 或上传的 `upload_rate_limited` | 遵守 `Retry-After` 秒数，指数退避加抖动，不要并发重试 |
| `500` | 数据库、存储或其他服务端错误 | 稍后重试；响应不含内部 `detail`、堆栈或上游秘密 |
| `503` | `upload_busy`、`migration_required` 或认证/配置服务暂不可用 | `upload_busy` 返回 `Retry-After: 5`；迁移缺失须先由管理员升级数据库 |

服务端会校验实际文件内容，不信任 multipart 的文件名或客户端 MIME。成功接收请求也不代表后台 AList/备份上传已经完成；备份状态请用 `GET /api/images/{image_key}/backups` 查询。

## 限流与容量

所有内置限流均为单进程内存预算，统计失败请求并在重启后重置；多实例部署必须同时在 WAF/可信边缘实施限流。认证前使用可信客户端 IP，上传同时按用户/IP 分别计数。不要伪造 forwarding headers；反代链配置见 [security.md](security.md)。

| 操作 | 默认预算 | 错误码 |
|---|---|---|
| 所有 Node API/公开媒体请求（含无效认证/预检） | 每 IP 300 次/分钟，先于路由预算计数 | `429 rate_limited` |
| 登录 | 每 IP 30 次/15 分钟，且每 IP+规范化用户名 10 次/15 分钟 | `429 rate_limited` |
| 注册 | 每 IP 5 次/小时 | `429 rate_limited` |
| 创建 API 令牌 | 每用户 30 次/小时 | `429 rate_limited` |
| 手动备份 | 每用户 5 次/15 分钟；全局最多 2 个活跃/每用户 1 个 | `429 rate_limited`；并发繁忙返回通用 `503` |
| 上传 | 每用户 60 次/分钟，每 IP 120 次/分钟 | `429 upload_rate_limited` |
| 活跃上传（含后台存储/备份） | 全局 4 个，每用户 2 个 | `503 upload_busy` |

429 均带 `Retry-After`（秒）；上传繁忙带 `Retry-After: 5`。上传速率可用 `UPLOAD_RATE_LIMIT`、`UPLOAD_IP_RATE_LIMIT`、`UPLOAD_RATE_WINDOW_MS` 调整；客户端不能假设每个部署额度相同。Cloudflare/代理可能施加更严格限制且返回非 JSON；浏览器跨域读取重试头需要代理相应暴露 header，非浏览器客户端可直接读取。

没有持久化用户容量/账单硬上限；`stored_size` 统计本次展示图及新增变体，并非全账户配额。请限制注册、采用最小权限、监控存储/操作费用。

## 上传图片

`POST /api/upload` 使用 `multipart/form-data`。每种文件字段最多一个；可同时上传展示图、缩略图、原图存档和动态视频。字段名须保持准确，尤其 `image` 是必填展示文件，PicGo/ShareX 应把所选文件映射到它。

| 字段 | 类型 | 必需 | 说明与限制 |
|---|---|:---:|---|
| `image` | 文件 | 是 | 展示图片。支持 JPEG、PNG、GIF、WebP、AVIF、HEIC、JXL、SVG、BMP 等服务端识别格式；最多 50 MiB |
| `mount_key` | 字符串 | 否 | 目标挂载点 key；省略时使用账户可用的默认挂载点 |
| `is_private` | 字符串 | 否 | 仅接受 `0` 或 `1`；`1` 存入用户目录，`0`/省略存入公共目录。**两者的图片/变体链接均公开，不是访问权限开关** |
| `thumb` | 文件 | 否 | WebP 展示缩略图，最多 2 MiB；浏览器可压缩客户端自行生成 |
| `original` | 文件 | 否 | 希望额外保存的原图存档；最多 50 MiB。是否保留受全局 `archive.mode` 管理 |
| `live_video` | 文件 | 否 | 与动态照片关联的 MP4/MOV 视频，最多 50 MiB；仅在全局 `live.mode=keep` 时保留 |
| `meta` | JSON 字符串 | 否 | 最大 16 KiB；客户端处理标记、原文件元数据、尺寸、动态照片与警告等，见下文 |

总请求体大小应不超过 **160 MiB**（反向代理和服务器可能在此之前拒绝）。`image`、`original`、`live_video` 每项最高 50 MiB，`thumb` 最高 2 MiB。最多四个文件、八个文本字段、十二个 multipart 部分，每个文本字段最大 16 KiB；不允许嵌套字段、未知字段或同名多文件。`mount_key` 为 1–32 位字母/数字/下划线/连字符；只使用接口返回且有权访问的挂载点。

全局 image key 基于展示字节的内容 hash。同一账号在相同挂载点/目录下的有效重复记录可复用；其他用户、已删除记录、不同挂载点/目录或共享变体摘要的冲突均返回通用 `409 image_conflict`，不会修改现有行/变体或后台覆盖存储。不要通过改变文件扩展名、目录或伪造 key 尝试覆盖资源。

### 客户端压缩与 `meta`

Web 浏览器上传管线可以先在客户端把 `image` 编码为 AVIF/WebP，并可额外发送 WebP `thumb`、存档 `original`、动态视频 `live_video`。所有扩展字段均为可选，传统客户端只发 `image` 仍可工作。

若客户端确实已经处理展示图，发送 `meta.client_processed: true`，让服务端按收到的字节存储；否则省略 `meta` 或令其为 `false`，服务端将按管理员策略 `api_upload_policy` 处理非浏览器/API 上传：`keep` 保持原图（同时执行动态照片策略）；`server_transcode` 尝试服务器转码并生成缩略图。

`meta` 应作为一个 multipart 文本字段，其内容是 JSON：

```json
{
  "client_processed": true,
  "original_name": "IMG_20261209.jpg",
  "original_size": 10485760,
  "original_mime": "image/jpeg",
  "display_format": "avif",
  "width": 4032,
  "height": 3024,
  "is_live": true,
  "live_source": "android_xmp",
  "archive_requested": false,
  "warnings": []
}
```

`meta` 的 `client_processed`、`is_live`、`archive_requested` 仅接受布尔值；`original_size` 是 0–52428800 的安全整数；`width`/`height` 可为 `null` 或 0–4294967295 的安全整数。`original_name`、`original_mime`、`display_format` 为至多 255 字的无控制字符字符串，格式/MIME 还受白名单约束。`warnings` 最多 32 项，每项为 1–100 个小写字母、数字或下划线。已知的 `live_source` 值为 `android_xmp`、`samsung_sef` 或 `null`，未知 metadata key 会被丢弃，不会直接写入数据库。原文件名会移除路径分隔符/控制字符并限制长度。

重新编码通常会剥离 EXIF/GPS，但原图透传、编码失败回退、存档和视频仍可能含敏感元数据；`strip_metadata` 不是强制内容净化保证。服务端重新识别文件、计算 image key 并执行策略，但魔数识别不是完整解码或病毒检测。不要把 `client_processed: true` 用于没有真正处理的文件，也不要依赖客户端提供的 MIME/hash 作为安全校验。

### 上传示例：curl

```sh
curl --fail-with-body -X POST "$IMGBED_BASE_URL/api/upload" \
  -H "Authorization: Bearer $IMGBED_API_TOKEN" \
  -F 'image=@./display.avif;type=image/avif' \
  -F 'thumb=@./thumb.webp;type=image/webp' \
  -F 'mount_key=mount_1234' \
  -F 'is_private=1' \
  -F 'meta={"client_processed":true,"original_name":"photo.jpg","original_size":7340032,"original_mime":"image/jpeg","display_format":"avif","width":2400,"height":1600,"is_live":false,"live_source":null,"archive_requested":false,"warnings":[]}'
```

### 上传示例：JavaScript `fetch`

浏览器 `FormData` 会自动生成 multipart boundary，不要手工设置 `Content-Type`。

```js
const form = new FormData()
form.append('image', file, file.name)
form.append('is_private', '1')
form.append('meta', JSON.stringify({
  client_processed: false,
  original_name: file.name,
  original_size: file.size,
  original_mime: file.type,
  is_live: false,
  live_source: null,
  archive_requested: false,
  warnings: []
}))

const response = await fetch(`${baseUrl}/api/upload`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiToken}` },
  body: form
})
const result = await response.json()
if (!response.ok) throw new Error(result.error || `HTTP ${response.status}`)
console.log(result.links.url, result.links.markdown)
```

### 上传示例：Python `requests`

```python
import os
import requests

base = os.environ["IMGBED_BASE_URL"].rstrip("/")
headers = {"Authorization": f"Bearer {os.environ['IMGBED_API_TOKEN']}"}
with open("photo.jpg", "rb") as image:
    response = requests.post(
        f"{base}/api/upload",
        headers=headers,
        files={"image": ("photo.jpg", image, "image/jpeg")},
        data={"is_private": "1"},
        timeout=60,
    )
response.raise_for_status()
result = response.json()
print(result["links"]["url"])
```

### 上传成功响应

新客户端优先使用 `links` 中的公开绝对 URL。为兼容既有程序，`image_key`、`url`、`direct_url`、`upload_path`、`backup_count`、`variants`、`original_size`、`stored_size`、`process_mode` 和 `warnings` 等旧字段仍保留；`url`/`variants` 旧字段为相对 URL，`direct_url` 应是公开图片 URL，不应暴露 AList 管理地址。

```json
{
  "success": true,
  "image_key": "c54e...e1.avif",
  "url": "/img/c54e...e1.avif",
  "direct_url": "https://img.example.com/img/c54e...e1.avif",
  "upload_path": "/images/users/uid_abcd/c54e...e1.avif",
  "backup_count": 1,
  "variants": {
    "thumb": "/img/c54e...e1.avif?variant=thumb",
    "archive": null,
    "live": null
  },
  "original_size": 10485760,
  "stored_size": 734003,
  "process_mode": "client",
  "warnings": [],
  "links": {
    "url": "https://img.example.com/img/c54e...e1.avif",
    "thumb": "https://img.example.com/img/c54e...e1.avif?variant=thumb",
    "archive": null,
    "live": null,
    "markdown": "![photo.jpg](https://img.example.com/img/c54e...e1.avif)",
    "html": "<img src=\"https://img.example.com/img/c54e...e1.avif\" alt=\"photo.jpg\">",
    "bbcode": "[img]https://img.example.com/img/c54e...e1.avif[/img]"
  }
}
```

`process_mode` 为 `client`（客户端报告处理完成）、`server`（服务端处理）或 `none`（未转码保留文件）。`warnings` 可能含 `avif_failed_fallback_webp`、`encode_failed_passthrough`、`kept_original_smaller`、`downscaled_for_memory`、`thumb_failed`、`thumb_too_large`、`archive_stored_original`、`archive_disabled`、`live_video_invalid`、`server_transcode_failed`、`server_transcode_busy`、`compression_schema_unavailable`。客户端应把未知警告当普通文本而非 HTML，且不要因有 warning 就视为整个上传失败。

## 动态照片与变体

服务端可识别 JPEG 中 Android XMP（Google/Xiaomi/OPPO/vivo 等）和 Samsung SEF 动态照片。默认全局 `live.mode=strip`：上传仅保留静态图；设为 `keep` 时视频以独立 `live` 变体存储。iPhone HEIC+MOV 配对不是此接口的自动识别范围；客户端需要通过受支持的 multipart 字段单独提供兼容内容。

对外读取 URL：

- 展示图：`GET /img/{image_key}`（公开，无需令牌）
- 直链 JSON：`GET /api/direct/{image_key}`（公开，无需令牌）
- 缩略图：`GET /img/{image_key}?variant=thumb`
- 存档：`GET /img/{image_key}?variant=archive`
- 动态视频：`GET /img/{image_key}?variant=live`

旧图片没有 `thumb` 记录时，缩略图请求回退到展示图。缺失/已删除/未知 key、缺失的 `archive`/`live` 返回 `404`，不会用传入 key 拼接默认存储路径；不支持的 `variant` 返回 `400`。`links.thumb` 始终给出地址，存档和动态链接仅在实际登记相应变体时给出（后台对象尚未上传完成时可能暂不可读）。Content-Type 从数据库白名单选择并设置 `nosniff`，SVG/存档按附件下载并带隔离 CSP；下游仍须把文件视为不可信内容。

`is_private` 不改变公开读取权限：展示图、存档原件、Live 视频均可被持有 key 的人访问。软删除不能回收旧下载、CDN 缓存、备份或已签发的上游 direct URL；严格清除需求见 [security.md](security.md)。

若部署在反向代理之后，生产应固定 `PUBLIC_BASE_URL=https://img.example.com`。未设置时，仅接受 `PUBLIC_HOSTS` 精确 Host 白名单（含非默认端口）内的请求；两者都没有时只允许 loopback 开发主机。错误/任意 forwarded Host 不会反射到永久外链。反代应正确传递可信 `Host`/协议并重建客户端 IP，绝不要把 `ALIST_URL` 当站点公开根地址。

`links.url`、`direct_url` 和变体外链指向本服务 `/img/`；历史 `GET /api/direct/{image_key}` 返回的是验证后的上游原始/下载 URL，可能是短期签名地址，**不要公开日志记录或作为长期稳定外链**；优先使用 `/img/`。

## 图库与统计

### `GET /api/images`（`read`）

查询参数：`page` 从 1 开始（默认 1，上限 1000000）、`limit` 每页条数（默认 20，限制 1–100）、`q` 按图片 key/原文件名搜索（最多 255 字）。普通账号/API 令牌只获得本人记录；管理员 JWT 默认可管理全站，可使用 `mine=1` 限制为自己的记录。

```json
{
  "data": [{
    "id": 12,
    "image_key": "c54e...e1.avif",
    "original_name": "photo.jpg",
    "description": null,
    "file_size": 734003,
    "mime_type": "image/avif",
    "variants": ["thumb", "archive"],
    "is_live": 0,
    "original_size": 10485760,
    "process_mode": "client",
    "width": 2400,
    "height": 1600,
    "links": {
      "url": "https://img.example.com/img/c54e...e1.avif",
      "thumb": "https://img.example.com/img/c54e...e1.avif?variant=thumb",
      "archive": "https://img.example.com/img/c54e...e1.avif?variant=archive",
      "live": null,
      "markdown": "![photo.jpg](https://img.example.com/img/c54e...e1.avif)",
      "html": "<img src=\"https://img.example.com/img/c54e...e1.avif\" alt=\"photo.jpg\">",
      "bbcode": "[img]https://img.example.com/img/c54e...e1.avif[/img]"
    }
  }],
  "total": 1,
  "page": 1,
  "limit": 20,
  "pages": 1
}
```

### `GET /api/stats`（`read`）

返回 `total_images`、`total_size`（展示文件字节数）、`total_original_size`（存在原始大小时使用原始大小，否则回退展示文件大小）、`today_uploads` 和备份状态计数。普通用户/令牌仅统计本人图片；用户数、挂载点数、服务商数等管理统计仅对管理员 JWT 返回（普通用户字段可能省略或为零）。

### 备份

- `GET /api/images/{image_key}/backups`（`read`）：列出本人图片对应的备份挂载点和状态。
- `POST /api/images/{image_key}/backup`（`write`）：重新执行手动备份，包括展示对象及所有已登记的 thumb/archive/live 变体。每用户 5 次/15 分钟；最多全局 2 个、每用户 1 个活跃任务，超限分别为 `429 rate_limited` 和通用 `503`。成功返回 `{ "success": true, "results": [...] }`；没有可用备份挂载点时返回错误。后台自动备份状态是异步更新的，必要时再次查询状态。

### 图片变更

- `PATCH /api/images/{image_key}`（`write`），JSON `{ "description": "说明文字" }`；设为 `null` 或空值可清空说明。仅操作自己的图片。成功 `{ "success": true }`。
- `DELETE /api/images/{id}`（`write`）：`id` 使用图库记录数值 ID，不是 `image_key`。采用软删除；成功 `{ "success": true }`。其他用户的图片返回 `404`，避免泄露资源是否存在。

## 策略和挂载点查询

- `GET /api/mounts`（`upload` 或 `read`）：获取当前账号可用的挂载点。用于设置 `mount_key`；客户端只应传回响应中本人可见且启用的 key。
- `GET /api/settings/compression`（`upload` 或 `read`）：返回 `{ "data": policy }`。主要字段：`enabled`、`display`（`format/quality/effort/max_edge`）、`fallback_format`、`thumb`、`archive`、`allow_user_override`、`strip_metadata`、`live`、`api_upload_policy`。此接口仅读取全局策略；API 令牌不能调用 `PUT` 修改策略。

## Base URL 与代理配置

上传响应的 `links` 优先使用固定 `PUBLIC_BASE_URL`；为空时，只允许 `PUBLIC_HOSTS` 的精确 authority，不能因为请求经过 loopback 代理就信任任意客户端 Host。`PUBLIC_HOSTS=img.example.com,images.example.com:8443`。完整可信代理、HTTPS/HSTS、Cloudflare WAF、防盗链和 R2 容量/费用清单见 [security.md](security.md)。

## 相关管理接口

控制台 JWT 可管理自己的令牌：`GET/POST /api/tokens`、`PUT/DELETE /api/tokens/{id}`。创建令牌 `POST` JSON 如 `{ "name": "ShareX", "scopes": ["upload"] }`；省略 `scopes` 默认仅 `upload`。更新 JSON 可含 `status: 0|1` 和/或非空 `scopes` 数组；令牌名称最多 50 字且不得含控制字符。新建响应中的 `token` 只出现一次。令牌表 scopes 未迁移时，新建/改权限返回 `503 migration_required`，不会悄悄签发全权限令牌。

节点/挂载点写入、`/api/users*`、`PUT /api/settings/compression` 都要求**管理员 JWT**；API 令牌即便属于管理员也不允许。`GET /api/providers` 仅 JWT；普通用户看不到节点地址/用户名。禁止禁用或删除最后一个有效管理员（`409 last_admin`）。注册/登录和默认关闭策略见上方公开认证接口。
