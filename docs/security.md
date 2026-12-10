# Production security checklist

Use this checklist **before exposing the service to the Internet**, and again after every upgrade. The API is a bearer-token image host, not private document storage. See [API contracts](api.md) and [OpenAPI](openapi.yaml).

## 1. Secrets, registration and the first administrator

- [ ] Set `NODE_ENV=production` for a plain Node deployment (the container already does this).
- [ ] Generate a unique, cryptographically random `JWT_SECRET` for each deployment, with **at least 32 random bytes**. For example, on a trusted administrator workstation:

  ```sh
  openssl rand -hex 48
  ```

  Store the result in the server environment/secret manager, never source control or a browser build. Production startup rejects missing, short, low-diversity or known-placeholder secrets. `JWT_EXPIRES` defaults to `7d` and must be between one second and 30 days; prefer a shorter interval for administrator sessions. An absent development secret is ephemeral and invalidates sessions on restart; it is not suitable for production.
- [ ] If a previous deployment used the old known JWT fallback or a committed secret, **rotate it before upgrading** and treat all previously issued JWTs as compromised. If the historical `migrate-user-provider.sql` was ever executed, rotate/delete its old default admin account immediately; removing a seed from Git does not change existing database credentials. Rotation invalidates all JWTs; it does not revoke independent API tokens. Ban compromised users and delete/recreate their tokens too.
- [ ] Keep `ALLOW_REGISTER=false` (the default). Only the literal value `true` enables public self-registration. `GET /api/auth/config` is public and returns `{ "allow_register": false }`; the console hides registration while config is loading, unavailable or closed. This UI is not a security boundary: the server rejects registration with `403 registration_closed`.
- [ ] Initialize the database schema before first startup. To bootstrap the **first** administrator on an empty `users` table, temporarily supply `BOOTSTRAP_ADMIN_USERNAME` and `BOOTSTRAP_ADMIN_PASSWORD`. Username: 3–20 letters/numbers/`.`/`_`/`-`; password: at least 12 characters, at most **72 UTF-8 bytes**, no NUL. Startup uses a database advisory lock to avoid a first-user race. Public registration always creates an ordinary user, never an administrator.
- [ ] After initialization, remove **both** bootstrap variables from the environment/secret manager and restart. They do not reset an existing account or create an admin when users already exist. For legacy databases, explicitly review/promote a verified existing account through an operator-controlled migration; never empty the users table to retrigger bootstrap. There is no shipped default account/password.
- [ ] Use a unique strong administrator password, limit who can reach the console, and create minimum-scope API tokens per integration. API token plaintext is shown once; the database stores only its SHA-256 hash. Do not put API tokens in query strings, public web apps, shell transcripts or screenshots.

The console retains the JWT in `localStorage` for compatibility, and caches only display-profile fields. Logout and authenticated JSON/XHR `401` responses clear both entries; a rejected upload stops the remaining queue. **Any same-origin XSS can still steal the JWT**: storage choice is not an XSS defense. Keep the CSP and SVG protections below; restrict untrusted extensions and shared browser profiles. Logout is local cleanup, not server-side JWT revocation. To invalidate a stolen session immediately, disable the account or rotate the JWT secret; current account status/role is checked server-side on every authenticated request.

## 2. Public URL, proxy trust and CORS

- [ ] Set a fixed `PUBLIC_BASE_URL=https://img.example.com`. It must be HTTP(S), with no username/password, query, fragment, backslash or control characters. A path prefix is accepted by link construction, but you must arrange matching proxy/frontend routing yourself; the bundled console uses root `/api` and `/img` paths.
- [ ] If a fixed base truly cannot be used, set `PUBLIC_HOSTS` to a comma-separated **exact authority** allowlist, including any non-default port: `img.example.com,images.example.com:8443`. Without a fixed base or allowlist, only loopback development hosts work. An unlisted Host fails closed; it must not be reflected into returned links. `trust proxy=loopback` does not make a client's Host trustworthy.
- [ ] Reject unknown hostnames at the public proxy. Strip client-supplied forwarding headers and reconstruct them from trusted connection data. Node listens on `127.0.0.1:4000` and trusts only loopback proxies; do not expose it directly or widen proxy trust to arbitrary clients.
- [ ] Configure the **entire** proxy chain. In the all-in-one container, nginx replaces `X-Forwarded-For` with its peer address, so an outer host proxy/CDN may collapse users into one IP bucket unless its trusted real-IP configuration is explicitly installed. Never enable blanket `real_ip` trust or pass through arbitrary client IP headers just to bypass this limit. Test that two real clients have the intended budgets, and apply edge/WAF limits as well. Prefer a fixed HTTPS `PUBLIC_BASE_URL` when outer TLS is terminated before the container, which otherwise observes internal HTTP.
- [ ] Set `CORS_ORIGINS` to comma-separated complete browser origins when only selected web clients need access, e.g. `https://img.example.com,https://app.example.com`. No path or trailing slash. The default `*` intentionally supports third-party **bearer-only, non-credentialed** clients; this is not cookie authentication. CORS neither authorizes a request nor prevents scripts/curl with a stolen token. Non-browser clients do not send an Origin and still require valid credentials/scopes.

## 3. HTTPS, headers and public media

- [ ] Terminate TLS using a valid certificate and redirect HTTP to HTTPS at the public edge. With Cloudflare, use **Full (strict)** and origin certificates/normal certificates; do not use Flexible mode.
- [ ] On the **outer HTTPS listener**, enable HSTS only after verifying HTTPS for every affected hostname:

  ```nginx
  add_header Strict-Transport-Security "max-age=31536000" always;
  ```

  Do not add `includeSubDomains`/`preload` unless all subdomains are ready and you accept their long-lived operational impact. Internal HTTP nginx intentionally does not emit HSTS.
- [ ] Preserve `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, the referrer policy and CSP. The console CSP needs same-origin scripts, **`'wasm-unsafe-eval'`** (not general `'unsafe-eval'`), module workers and `blob:` workers/images, `data:` images, and the configured font hosts. If removing Google Fonts, self-host fonts and tighten style/font origins together. Do not broadly allow arbitrary scripts to make a codec work.
- [ ] Preserve the **separate media CSP**: `default-src 'none'; style-src 'unsafe-inline'; sandbox`. Media Content-Type is selected from stored allowlisted types, never copied from arbitrary upstream headers; SVG and archives are attachments. Do not override this route-specific policy with the SPA policy or allow HTML to execute on the console origin.
- [ ] Treat **every** `/img/<key>` and `/api/direct/<key>` link as public, including `thumb`, `archive` and `live`. `is_private=1` only chooses a user storage directory: it is **not authenticated/private access**. Anyone knowing a key may read it. Keys are content hashes, not strong access-control secrets; known content can be guessed. Do not upload confidential material, private originals, location metadata or sensitive Live video.
- [ ] Unknown/deleted keys return 404 with no AList-path fallback. Soft deletion blocks future application reads, but does not erase AList objects, prior downloads, browser/CDN caches, backups or previously issued upstream direct links. For removal obligations, purge caches and delete storage/backup objects and signed links through the relevant provider; retain an audit record without exposing credentials.
- [ ] Never render returned snippets as trusted HTML. The console escapes copied HTML/Markdown and validates URL schemes; downstream clients must still use safe rendering and their own HTML sanitization. Raw SVG remains untrusted even when served as an image.

Browser decoders enforce file/header/pixel limits: native sources over 120 MP or a 32768-pixel edge are refused; RGBA/HEIF allocations over 60 MP are refused; supported bounded bitmap decodes above 60 MP are downscaled. If safe decoding fails, upload may fall back to the original with `encode_failed_passthrough`. Original upload previews are deferred until a bounded generated thumbnail exists. These are resource guards, **not antivirus or proof of safe file contents**. `strip_metadata` is best effort: passthrough originals, archives and retained videos may still contain EXIF/GPS or other personal data.

## 4. Abuse prevention, quotas and Cloudflare

### Application budgets

The following are **per-process memory** budgets, count attempts (including failures), and reset on process restart. Multiple replicas need a shared edge limiter; do not multiply quotas unintentionally.

| Operation | Default limit | Rejection |
|---|---|---|
| All Node API/public-media requests (including preflight, invalid auth and parser failures) | 300 requests/IP/minute before route-specific budgets | `429 rate_limited` + `Retry-After` |
| Login | 30 attempts/IP/15 min and 10/IP + normalized username/15 min | `429 rate_limited` + `Retry-After` |
| Registration | 5 attempts/IP/hour | `429 rate_limited` + `Retry-After` |
| Token creation | 30 attempts/user/hour | `429 rate_limited` + `Retry-After` |
| Manual backup | 5 attempts/user/15 min; at most 2 active globally, 1/user | `429 rate_limited` + `Retry-After`; busy is generic `503` |
| Upload | 60 attempts/user/minute; 120/IP/minute | `429 upload_rate_limited` + `Retry-After` |
| Active upload processing, including background transfers | 4 globally, 2/user | `503 upload_busy`, `Retry-After: 5` |

Upload budgets are configurable with `UPLOAD_RATE_LIMIT`, `UPLOAD_IP_RATE_LIMIT`, `UPLOAD_RATE_WINDOW_MS`; invalid/out-of-range values fall back to safe defaults rather than disabling limiting. Multipart allows one each of four file fields, up to eight text fields/twelve parts; each file is at most 50 MiB, `thumb` 2 MiB, total request 160 MiB, `meta`/text field 16 KiB. JSON bodies are capped at 64 KiB. A proxy may impose a lower limit or return a non-JSON error. The service does **not** implement a persistent per-user storage quota or a billing hard stop.

### Cloudflare / edge checklist

- [ ] Enable managed WAF rules, bot protections and per-source rate limits for `/api/auth/login`, `/api/auth/register`, `/api/upload`, manual backups and public `/img/*` downloads. Keep API-compatible rules: a browser-only JavaScript challenge can break PicGo/ShareX and server clients. Monitor false positives and use narrowly scoped exceptions, never a blanket API bypass.
- [ ] Restrict the origin firewall to trusted edge IP ranges or authenticated origin pulls/tunnel as appropriate; keep those ranges updated. Otherwise attackers can bypass WAF by connecting to the origin IP.
- [ ] For hotlink control, restrict `/img/*` by an explicit permitted Referer hostname list if desired. Decide how to handle **empty Referer** (direct links, apps and privacy browsers often omit it). Referer is spoofable and not authorization; hotlink rules are cost controls only. Do not accidentally block the console or needed third-party integrations. Paid/tier-specific WAF features may differ.
- [ ] Respect edge body-size/time limits: they can be lower than the app's 160 MiB. Do not cache `/api/**`, auth/token/config responses, or private console content. Public media is currently `no-store` to honor deletions; any cache override needs a purge/deletion policy and must not cache errors or strip media security headers.

### R2 / AList costs

- [ ] Use a dedicated private bucket/prefix and least-privilege R2/AList credentials; do not give the app account account-wide administration. Disable independent public bucket/custom-domain access unless intentionally needed, since it bypasses app deletion and headers.
- [ ] Set Cloudflare billing/budget notifications for storage and Class A/B operations, monitor daily usage and request spikes, and alert on unusual origin egress/AList traffic. **Budget alerts are not hard spending caps**; R2 does not provide an application-enforced stop here. Add an external enforced quota/kill switch (disable registration/uploads, revoke write credentials or block at WAF), test it, and assign an on-call owner. Even free-egress storage can incur operation/storage charges.
- [ ] Account for all objects: display + thumb + archive + Live video, replicated backups and retained/deleted objects. Review lifecycle/retention rules, abandoned multipart cleanup and backup retention. Do not enable archive/live retention without a capacity/cost plan.

## 5. Database, storage, migrations and backups

- [ ] Keep MySQL/AList off the public Internet. Restrict port 3306 and storage management ports to required hosts/container networks; use a dedicated database user limited to the app schema. Restrict account source hosts (not `%` where avoidable); use encrypted connections on untrusted networks. Migration credentials can be separate from lower-privilege runtime credentials.
- [ ] Use verified MySQL authentication rather than enabling unauthenticated server-key retrieval: set `DB_SSL=true` for TLS 1.2+ with certificate-chain **and hostname identity** verification; if needed set `DB_SSL_CA_FILE` to a trusted CA PEM mounted read-only at a path readable by UID 1000. Alternatively pin the authentic server RSA public key through `DB_SERVER_PUBLIC_KEY_FILE` on a trusted network, or use `DB_SOCKET_PATH` for a protected local Unix socket. An RSA pin protects password exchange, **not all query/data traffic**, so use verified TLS on untrusted networks. `allowPublicKeyRetrieval` stays disabled; never solve a MySQL 8 `caching_sha2_password` login failure by accepting an arbitrary network key or disabling certificate verification. Keep `DB_HOST` matching the server certificate identity and account source restrictions consistent with the actual connection path.
- [ ] Match `DB_NAME` to the schema actually initialized. SQL scripts currently contain `USE image_azurekiln_cn;`; the environment example historically used `imagehost`. **Review/change that USE statement in an operator-controlled copy before execution** if deploying under another database name. Do not accidentally migrate another database.
- [ ] Fresh installation: create the intended database and run `server/database.sql` once. It includes compression/variants and token scopes; **do not also apply the two incremental migrations** to a fresh schema.
- [ ] Existing installation: take an encrypted backup, inspect the current schema and apply **once**, in a maintenance window:
  1. `server/migrate-compression.sql` — `image_settings`, `image_variants`, original size/Live/process/dimension columns.
  2. `server/migrate-token-scopes.sql` — scoped API tokens. Existing tokens retain `upload,read,write`; review and reduce them afterward. New tokens default to `upload`.

  These scripts contain non-idempotent `ALTER TABLE ... ADD COLUMN`; repeated execution will fail. Record applied migrations and verify columns/table existence first. Old-schema compatibility is a temporary degraded path: compression may save only the display object; legacy tokens may retain all scopes; new scoped-token writes return `503 migration_required`. It is not a reason to skip migrations.
- [ ] Older pre-mount/token deployments may additionally need historical `migrate-*.sql` scripts based on their actual schema. They are **not** a universal ordered batch. In particular `migrate-user-provider.sql` converts existing users in place with no seeded admin; verify old numeric IDs still match image ownership and explicitly review admin role assignment. If a past script created `users_backup` with credential hashes/tokens, protect and remove it after a verified migration/retention period. Never publish migration output with provider secrets.
- [ ] Back up the MySQL data **and** AList/R2 display/variant/backup objects consistently, plus encrypted configuration/secrets and migration records. Database-only backups cannot recover image bytes; storage-only backups lose ownership and policy. Test restore in an isolated environment; set an RPO/RTO and retention schedule. Restrict backup readers and regularly rotate backup credentials.
- [ ] Container runtime uses UID/GID **1000**, a read-only root filesystem, dropped Linux capabilities, bounded `/tmp` and `/app/server/uploads` tmpfs, and internal nginx port **8080**. `uploads` is temporary staging, **not durable image storage**; durable bytes live in AList. Do not mount old host uploads as the only backup. Tune memory/tmpfs limits together and monitor disk/memory pressure.
- [ ] The bundled healthcheck proves Node/nginx respond, not that every stored image/backup is durable or readable. Monitor DB, AList, upload failures and backup status independently. Protect/rotate logs and never log passwords, JWTs, token plaintext, provider responses or presigned URLs.

## 6. Updates, verification and incident recovery

1. Review release notes and schema/env changes. Pin a reviewed image tag/digest in `IMGBED_IMAGE`; take and verify backups before changing application or schema. Stage on a separate database/bucket first.
2. Require green **Build and release** (API tests, audited dependencies, media units/WASM, console security/workflow tests and container smoke) and **CodeQL** for the exact revision being released. Use GitHub Actions for this task's verification, not local builds/tests. Merge security workflows/Dependabot config to the default branch to activate scheduled scanning; review its target branch and enable repository security updates/push protection.
3. Apply necessary migrations once with separate credentials, then deploy the reviewed image/config. For operators, a manual deployment is `docker compose pull && docker compose up -d`; do not run this in an audit session prohibited from local Docker. The built-in Watchtower updates labeled containers automatically when a tracked tag changes: a Docker socket is effectively **host-root access**. Disable the Watchtower service/automatic updates unless that trust and unreviewed restart risk are acceptable; scope labels do not reduce socket privilege.
4. Verify HTTPS/certificate/HSTS, expected public Host rejection, closed `/api/auth/config`, admin/non-admin access, scoped API upload, SVG/download headers, all variants and backup status using a non-sensitive fixture. Do not send real tokens to an unexpected redirect or diagnostic site. Clear the fixture and purge any intentional cache.
5. Keep the previous image digest and configuration for rollback. Additive migrations can usually remain for older code, but verify compatibility first; never drop the new tables/columns while variants/scopes are live. Restore a consistent database + object snapshot if data was altered; do not restore only one side.
6. If compromise is suspected: close registration/uploads at the edge, preserve sanitized evidence, rotate JWT/API/AList/R2/DB credentials as applicable, disable affected accounts, revoke API tokens, purge exposed objects/caches and review all administrator/provider/mount changes. Update dependencies and restore only from a verified clean point. Do not claim rotating a JWT secret also revokes leaked provider credentials or old direct URLs.

## Developer regression contracts

- `buildImageSnippets(url, name)` in `web/src/lib/links.js` accepts absolute HTTP(S) URLs without credentials; active/malformed schemes produce empty snippets. It escapes HTML attributes separately from Markdown labels and encodes URL delimiters for Markdown/BBCode. Use canonical `imageUrl(key, variant)` inputs, not API-provided HTML.
- `clearSession()` / `expireSession()` in `web/src/api.js` remove **both** `auth_token` and `user_info`; use the same path for JSON and XHR 401. Only public auth/config calls use `auth: false`. JSON calls are `no-store` and never follow redirects carrying credentials.
- Good: `buildImageSnippets(imageUrl(key), name).html`; bad: `` `<img alt="${name}">` ``. Good: strictly test `config.allow_register === true`; bad: treat string `"false"` as truthy. Ordinary filenames must still produce ordinary links, not disappear.
- `web/tests/security.spec.js` asserts closed/failed/loading registration with working login, both 401 transports, queue stop, logout/Back guards, dangerous name/URL escaping and copied snippet parity, no unsafe original previews, non-admin read-only settings, OpenAPI YAML parsing/local refs/security-path invariants, and SQL freedom from credential seeds/secret dumps. Keep these in the Actions UI test gate.
