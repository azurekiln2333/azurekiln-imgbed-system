# PicGo 配置

本服务使用 PicGo 的 Web Uploader 插件把图片字段发送为 `image`，并从 `links.url` 读取公开绝对 URL。先在控制台创建只有 `upload` 作用域的 API 令牌，再把下面的占位符替换为实际部署地址和令牌。

## `picgo-plugin-web-uploader`

安装插件：

```sh
picgo install web-uploader
```

在 PicGo 配置文件的 `picBed.current` 设为 `web-uploader`，配置可参考：

```json
{
  "picBed": {
    "current": "web-uploader",
    "web-uploader": {
      "url": "https://your-domain.example/api/upload",
      "paramName": "image",
      "jsonPath": "links.url",
      "customHeader": {
        "Authorization": "Bearer REPLACE_WITH_API_TOKEN"
      }
    }
  }
}
```

不同版本插件的设置界面名称可能略有不同，字段含义保持一致：

| 插件字段 | 值 |
|---|---|
| URL | `https://your-domain.example/api/upload` |
| 参数名 / `paramName` | `image` |
| JSON 路径 / `jsonPath` | `links.url` |
| 自定义请求头 / `customHeader` | `{"Authorization":"Bearer REPLACE_WITH_API_TOKEN"}` |

如果插件版本要求把自定义头填为 JSON 字符串，请保留双引号并将令牌替换为实际值；不要把完整 JSON 放进 `image` 参数。服务器会返回旧的相对 `url` 字段，但 PicGo 应使用 `links.url`，这样复制结果不依赖当前请求是否经过代理。

## 安全与故障排查

- 令牌只授予 `upload`；PicGo 不需要 `read` 或 `write`。
- 令牌创建成功后明文只返回一次。泄露时在控制台停用/删除旧令牌并新建一个。
- `403 insufficient_scope`：确认令牌有 `upload` 作用域。
- `429 upload_rate_limited` / `rate_limited`：遵守响应 `Retry-After` 秒数后退避重试，不要并发重发。
- `503 upload_busy`：正在处理的上传/后台存储已满，至少等待 `Retry-After` 后重试。
- `409 image_conflict`：相同内容 key 已被其他用户/路径、已删除记录或共享变体摘要占用，服务器不会覆盖；不要改变文件名绕过冲突。
- `401`：检查 `Bearer` 前缀、域名和令牌是否完整，注意不要带多余引号。
- `400`：确认字段名为 `image`，且选择的是受支持的图片文件。
- 固定 `PUBLIC_BASE_URL=https://your-domain.example` 让链接指向正确公开域名；未设置时必须配置精确的 `PUBLIC_HOSTS` 白名单，不能信任任意请求 Host。
- `is_private=1` 只选择用户目录，图片/原图存档/Live 视频链接仍公开；请勿上传敏感内容。

## uPic / Flameshot

其他支持自定义 HTTP multipart 上传的客户端使用同一组设置：POST 到 `/api/upload`、文件字段 `image`、请求头 `Authorization: Bearer <token>`，成功 JSON 路径使用 `links.url`。若客户端只支持一个 URL 模板，可直接使用响应中 `links.url`；不要把 AList 管理地址作为客户端直链模板。

完整字段、客户端压缩、动态照片与变体说明见 [`docs/api.md`](../api.md)，机器可读接口见 [`docs/openapi.yaml`](../openapi.yaml)。
