# Open API 使用说明

本说明适用于本项目的第三方客户端、PicGo、ShareX、脚本和其他自建前端。除图片公开读取接口外，API 根路径为 `https://你的域名/api`。部署在子路径时，按实际反向代理路径调整。

- OpenAPI 3.1 描述：[`openapi.yaml`](./openapi.yaml)
- ShareX 配置：[`clients/sharex.sxcu`](./clients/sharex.sxcu)
- PicGo 配置：[`clients/picgo.md`](./clients/picgo.md)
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

受保护的接口使用 Bearer 认证。JWT 登录会话可以通过 `POST /api/auth/login` 获取；也可在控制台为第三方客户端单独创建 API 令牌。不要把登录密码当成 API 令牌使用。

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

`POST/PUT/DELETE /api/providers*`、`POST/PUT/DELETE /api/mounts*`、`/api/users*`、`PUT /api/settings/compression` 和 `/api/tokens*` 是控制台登录会话功能；API 令牌不可调用。普通 JWT 用户能否写入这些管理资源仍由各接口的角色规则限制。

## 错误响应

JSON 错误一般使用以下结构；部分历史路由只返回 `error`，不会包含 `code`。

```json
{ "error": "权限不足", "code": "insufficient_scope" }
```

| HTTP | 含义 | 处理建议 |
|---:|---|---|
| `400` | 参数、字段、上传数据或图片格式无效 | 按 `error` 检查请求体和 multipart 字段 |
| `401` | Bearer 缺失、无效、过期，或账户不可用 | 登录取得新 JWT，或在控制台轮换令牌 |
| `403` | 作用域不足（`insufficient_scope`）、API 令牌调用受限（`token_not_allowed`）或会话角色不足 | 仅请求确有需要的最小权限；管理接口改用适当的 JWT 会话 |
| `404` | 图片、令牌或变体不存在，或图片对当前身份不可见 | 检查 key/id；跨用户资源按不存在处理 |
| `413` | 网关、反向代理或 HTTP 层拒绝超限请求 | 检查各文件及总请求大小限制。具体响应体可能由代理产生 |
| `500` | 数据库、存储或其他服务端错误 | 稍后重试；不要在日志中记录令牌 |

服务端会校验实际文件内容，不信任 multipart 的文件名或客户端 MIME。成功接收请求也不代表后台 AList/备份上传已经完成；备份状态请用 `GET /api/images/{image_key}/backups` 查询。

## 上传图片

`POST /api/upload` 使用 `multipart/form-data`。每种文件字段最多一个；可同时上传展示图、缩略图、原图存档和动态视频。字段名须保持准确，尤其 `image` 是必填展示文件，PicGo/ShareX 应把所选文件映射到它。

| 字段 | 类型 | 必需 | 说明与限制 |
|---|---|:---:|---|
| `image` | 文件 | 是 | 展示图片。支持 JPEG、PNG、GIF、WebP、AVIF、HEIC、JXL、SVG、BMP 等服务端识别格式；最多 50 MiB |
| `mount_key` | 字符串 | 否 | 目标挂载点 key；省略时使用账户可用的默认挂载点 |
| `is_private` | 字符串 | 否 | `1` 存入用户目录；其他值按公共目录处理。默认并非私有，需谨慎选择 |
| `thumb` | 文件 | 否 | WebP 展示缩略图，最多 2 MiB；浏览器可压缩客户端自行生成 |
| `original` | 文件 | 否 | 希望额外保存的原图存档；最多 50 MiB。是否保留受全局 `archive.mode` 管理 |
| `live_video` | 文件 | 否 | 与动态照片关联的 MP4/MOV 视频，最多 50 MiB；仅在全局 `live.mode=keep` 时保留 |
| `meta` | JSON 字符串 | 否 | 客户端处理标记、原文件元数据、尺寸、动态照片与警告等，见下文 |

总请求体大小应不超过 **160 MiB**（反向代理和服务器可能在此之前拒绝）。`image`、`original`、`live_video` 每项最高 50 MiB，`thumb` 最高 2 MiB。不要把多个文件拼成一个字段；一个字段只接受一个文件。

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

已知的 `live_source` 值为 `android_xmp`、`samsung_sef` 或 `null`。浏览器会在编码时剥离 EXIF 等源元数据；服务端仍负责重新识别文件、计算 image key 并执行策略。不要把 `client_processed: true` 用于没有真正处理的文件，也不要依赖客户端提供的 MIME/hash 作为校验。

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

`process_mode` is `client` when the browser reports successful client processing, `server` when the API server transformed the image, and `none` when it stores without transcoding. `warnings` may include `avif_failed_fallback_webp`, `encode_failed_passthrough`, `kept_original_smaller`, `downscaled_for_memory`, `thumb_failed`, `thumb_too_large`, `archive_stored_original`, `archive_disabled` or `compression_schema_unavailable` depending on processing and deployment schema.

## 动态照片与变体

服务端可识别 JPEG 中 Android XMP（Google/Xiaomi/OPPO/vivo 等）和 Samsung SEF 动态照片。默认全局 `live.mode=strip`：上传仅保留静态图；设为 `keep` 时视频以独立 `live` 变体存储。iPhone HEIC+MOV 配对不是此接口的自动识别范围；客户端需要通过受支持的 multipart 字段单独提供兼容内容。

对外读取 URL：

- 展示图：`GET /img/{image_key}`（公开，无需令牌）
- 直链 JSON：`GET /api/direct/{image_key}`（公开，无需令牌）
- 缩略图：`GET /img/{image_key}?variant=thumb`
- 存档：`GET /img/{image_key}?variant=archive`
- 动态视频：`GET /img/{image_key}?variant=live`

旧图片没有 `thumb` 记录时，缩略图请求回退到展示图。缺失的 `archive`/`live` 返回 `404`；不支持的 `variant` 返回 `400`。上传响应的 `links.thumb` 始终可用，归档和动态链接仅在实际存有相应变体时给出。使用 variant 时注意返回内容类型可以是图片或视频。

若部署在反向代理之后，推荐设置 `PUBLIC_BASE_URL=https://img.example.com`，确保上传和图库响应返回正确的绝对 URL。未设置时，后端根据当前请求协议与 Host 推导公开根地址；反代部署需正确传递 `Host`、`X-Forwarded-Proto` 和 `X-Forwarded-Host`。绝不要把 `ALIST_URL` 当公开站点地址传给客户端。

## 图库与统计

### `GET /api/images`（`read`）

查询参数：`page` 从 1 开始（默认 1）、`limit` 每页条数（默认 20）、`q` 按图片 key/原文件名搜索。普通账号/API 令牌只获得本人记录；管理员 JWT 默认可管理全站，可使用 `mine=1` 限制为自己的记录。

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
- `POST /api/images/{image_key}/backup`（`write`）：重新执行手动备份，包括展示对象及所有已登记的 thumb/archive/live 变体。成功返回 `{ "success": true, "results": [...] }`；没有可用备份挂载点时返回错误。后台自动备份状态是异步更新的，必要时再次查询状态。

### 图片变更

- `PATCH /api/images/{image_key}`（`write`），JSON `{ "description": "说明文字" }`；设为 `null` 或空值可清空说明。仅操作自己的图片。成功 `{ "success": true }`。
- `DELETE /api/images/{id}`（`write`）：`id` 使用图库记录数值 ID，不是 `image_key`。采用软删除；成功 `{ "success": true }`。其他用户的图片返回 `404`，避免泄露资源是否存在。

## 策略和挂载点查询

- `GET /api/mounts`（`upload` 或 `read`）：获取当前账号可用的挂载点。用于设置 `mount_key`；客户端只应传回响应中本人可见且启用的 key。
- `GET /api/settings/compression`（`upload` 或 `read`）：返回 `{ "data": policy }`。主要字段：`enabled`、`display`（`format/quality/effort/max_edge`）、`fallback_format`、`thumb`、`archive`、`allow_user_override`、`strip_metadata`、`live`、`api_upload_policy`。此接口仅读取全局策略；API 令牌不能调用 `PUT` 修改策略。

## Base URL 与代理配置

上传响应的 `links` 由 `PUBLIC_BASE_URL` 优先决定；该环境变量为空时使用经过受信代理处理的请求 Host 与协议。推荐在单一公开域名/部署配置中固定设置 `PUBLIC_BASE_URL`，不要信任任意客户端可控的 forwarded header。安全边界还依赖代理的来源限制和 `trust proxy` 配置。`PUBLIC_BASE_URL` 示例：`https://img.example.com`（末尾斜杠会去除）。

## 相关管理接口

控制台 JWT 可管理自己的令牌：`GET/POST /api/tokens`、`PUT/DELETE /api/tokens/{id}`。创建令牌 `POST` JSON 如 `{ "name": "ShareX", "scopes": ["upload"] }`；省略 `scopes` 默认仅 `upload`。响应中的 `token` 只出现一次。管理令牌、写入存储节点/挂载点/用户及 `PUT /api/settings/compression` 不接受 API 令牌。登录与注册分别为 `POST /api/auth/login` 和 `POST /api/auth/register`，不要求 Bearer；注册是否开放取决于部署配置/产品策略。
