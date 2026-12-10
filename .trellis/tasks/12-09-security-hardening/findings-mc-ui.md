# mc-ui security audit

## Scope and completion

Owner: **mc-ui** — frontend except `web/src/lib/media/**`, `web/index.html`, browser UI tests, database SQL and docs. Read the security PRD/design/ownership plan, every existing finding, Open API/media contracts, all owned files in full and the inherited diff. There were no inherited dirty files in this owner's area. No local tests, builds, servers, Docker, sub-agents, branch changes, rebase, amend or force pushes. Only explicit owned paths are staged; all work commits were pushed immediately to `feat/media-compression-live`.

## Confirmed findings and fixes

Locations identify the vulnerable baseline `eb2005b` unless explicitly marked current.

- **High — `web/src/components/UploadView.vue:94-96`, `web/src/components/GalleryView.vue:205,240`**: filenames were interpolated into copied HTML attributes/Markdown syntax, and upload trusted response `direct_url`. A copied snippet could inject markup or a new destination into another site. Fix `4773e3d`: one `buildImageSnippets` context-aware builder, canonical same-origin encoded media URLs, escaped Markdown labels/HTML attributes/BBCode destinations, HTTP(S)-only scheme/credential validation. Upload/gallery copy parity and hostile names/URL tests assert no extra tags/attributes or active destinations. No `v-html`/raw markup rendering remains.
- **Medium — `web/src/components/UploadView.vue:179-184`**: upload XHR bypassed JSON-wrapper 401 cleanup and continued the queue after expired/revoked authentication. Fix `4773e3d`: shared `clearSession`/`expireSession`, JSON + XHR both remove `auth_token` and `user_info`, reject/stop subsequent queue entries, no redirect-following JSON calls, no credentialed cookies, no-store. Login caches display-profile fields only; logout/browser Back cannot reopen the console. Real browser tests cover non-JSON 401, XHR 401, queue stop, logout/history and extra credential fields not being persisted.
- **Medium — `web/src/components/AuthView.vue:77,80-122`**: registration was unconditionally shown despite default-closed server policy. Fix `4773e3d`: public `/api/auth/config`, strict `allow_register === true`, hidden while pending/failed/closed, direct-register-route protection with login retained; registration validation reflects the 12-character/72-byte password policy. Server closure during signup also removes the form. `43da7e9` corrects only duplicate test titles for boolean/string false; all assertions retained.
- **Medium — `web/src/components/UploadView.vue:128,218-220`**: original `<img>` previews decoded arbitrary files before media pixel/header checks and retried passthrough originals after decoder refusal. Fix `4773e3d`: no original-preview object URL at all; defer preview until a bounded generated pipeline thumbnail exists. Browser regression asserts no object-URL/native `<img>` preview for an oversized-header source, including disabled/passthrough mode.
- **High — `server/migrate-user-provider.sql:12-31,46-49`**: historical migration dropped all users and seeded a publicly known administrator credential. Fix `4773e3d`: in-place ID/role conversion preserves identities/hashes/status/token references, no account/password seed; explicit operator-reviewed admin promotion and secure startup bootstrap documented. `database.sql` itself has no credentials. SQL regression scans **all** initialization/migration files for bcrypt seeds, user insertion and user-table destruction. Operators who executed the old script must rotate/delete the old seeded account; removing SQL does not rotate an existing DB password.
- **Medium — `server/migrate-mount-table.sql:110`**: migration verification printed provider passwords/tokens through `SELECT *`. Fix `4773e3d`: explicit non-secret columns; regression forbids the dump. No schema migration requested by another owner, so no new DDL migration is introduced.
- **Low — `web/src/components/TokensView.vue:136-141`**: failed legacy clipboard copy could leave token plaintext in a hidden textarea and report success. Fix `4773e3d`: check return value and remove the temporary field in `finally`; one-click hide for newly issued plaintext. Tokens remain component-local, never persisted/logged.
- **Medium (integration) — `web/src/components/SettingsView.vue:52,99`**: SQL status strings were sent back as strings to newly strict admin writes, making existing provider/mount edits fail (and risking accidental operator workarounds). Fix `62e7c8f`: normalize status with `Number`, preserve existing credentials by omission, hide all mutation forms/buttons for non-admins and guard handlers. Real browser regression edits a disabled provider/mount with string status and asserts numeric 0 plus no blank credential overwrite.
- **Medium (contract correctness) — `docs/openapi.yaml:223-230,355-360` (baseline layout)**: backup POST was incorrectly under `/backups`, image key/id path templates collided, bearer HTTP security used OAuth-style nonempty scopes, an unquoted `Authorization: Bearer` string invalidated YAML, and video MIME flow scalar split at a comma. Fix `62e7c8f`: correct `/backup`, one method-dependent `idOrKey` template, bearer HTTP arrays empty with independent scopes documented, valid scalars; add config/token/settings endpoints and security errors/limits. Actions now parse YAML with duplicate-key detection, resolve every local ref, assert endpoint/error/MIME/security invariants and forbid obsolete `detail`.

## Documentation delivered

- `3ad64e0`: `docs/security.md` + README production link/bootstrap and corrected deployment instructions. Checklist covers random JWT generation/rotation, default-closed registration, PUBLIC_BASE_URL/PUBLIC_HOSTS, CORS, TLS/HSTS/CSP, Cloudflare WAF/hotlink/origin bypass, R2 alerts **versus** actual spending caps, user/storage limits, consistent backups, fresh-versus-incremental migrations, two one-time compression/scopes migrations, non-root temp storage, Watchtower socket risks, reviewed updates/rollback and incident response.
- `62e7c8f`: docs synchronized **after** mc-upload and mc-serve pushes against final route/config files: config endpoint; registration/admin/last-admin errors; API-wide 300/IP/minute, auth/token/backup/upload budgets; upload 409/429/503 and Retry-After; metadata limits; one/user/two-global manual backup 503; missing schema 503; no-store, SVG attachments/allowlisted MIME, unknown/deleted/legacy-null-path 404 without fallback; PUBLIC_HOSTS; verified MySQL TLS/identity/CA/RSA/socket envs; public `is_private` and old signed-link limitations. PicGo troubleshooting updated.

## Cross-owner review

- **Medium — mc-upload / `deploy/nginx.conf:32-36,45-49`, `web/nginx.conf:28-32`**: container nginx replaces forwarding chains with its peer, which is the outer host proxy/bridge gateway in a common Cloudflare → host nginx → container deployment. All users then share the IP limiter bucket; one user may exhaust login/API/upload budgets for everyone. Forwarding arbitrary inbound chains would be unsafe. Recommended deployment-specific trusted real-IP CIDRs + edge/origin restrictions, then overwrite to the validated client address. This safe-but-coarse behavior and required operator verification are explicitly documented in `docs/security.md`; no universally trusted proxy range can be shipped safely.
- **High, resolved — mc-serve / `server/routes/images.js:160,427-431`**: initial manual backups had only attempt-rate limiting but cached full display + all variants per concurrent request; multiple accounts could exceed memory. Owner added one/user/two-global active admission in `c6e6820`, with held-work/release and concurrency regressions in `067b40c`. Reviewed the final guard and documented limits; no out-of-owner edits.
- **CI, resolved — mc-pipe / `.github/workflows/build-and-release.yml:67-73`**: baseline UI suite was not run in Actions. `220c5aa` added actual Edge security/layout/workflow verification and a non-publishing hardened container job. UI 27/27 passed in `48507210724`; final 29/29 includes settings/OpenAPI regressions.
- **CI, resolved — mc-serve / `server/test/ownership.test.js:342-345`, `server/routes/auth.js:41`**: old forwarded-host fixture lacked explicit PUBLIC_HOSTS; initial container smoke could not find the then-uncommitted config endpoint. Fixed/pushed in `c6e6820` (fixture follow-up `77c1d4d`); final API/container gates pass without loosening production validation.
- **Spec handoff — `.trellis/spec/frontend/{hook-guidelines,state-management,quality-guidelines}.md`, `.trellis/spec/deploy/release-pipeline.md`**: current specs still say auth:false is only login/register, show direct localStorage access and call browser tests local-only. Strict ownership forbids editing spec/workflow files in this task. Coordinator should promote the executable contract below; do not reintroduce raw filename snippets, unsafe preview decoding or a local-only gate.

## Full-branch read-only cross-audit

Reviewed `git diff main...HEAD` through `62e7c8f` by layer/file alongside complete current sources and regression tests: server auth/admin/scopes/ownership/serving, uploads/native processes/AList/public URL, browser pipeline/Worker boundaries and UI, SQL, docs, dependencies/locks, CI actions/permissions and deployment. All eight task leads are represented in owner fixes/tests. Further notes retained rather than silently changing another owner's files:

- API/token scopes and fallback migrations remain per Open API contract; old database compatibility retains old full scopes only after a specific missing-column error. Migrations must be applied/reviewed, not skipped indefinitely.
- Admin UI is **not** authorization. Verified final routes require current admin JWT for provider/mount writes, users and compression updates; tokens have no admin bypass and image mutation reads/writes include ownership/status predicates. Banned users/changed roles are rechecked in DB.
- No `v-html`, `innerHTML`, eval, untrusted stylesheet or arbitrary response-href sinks in the audited UI; `<img>/<video>` URLs come from current origin + encoded key, previews only from bounded thumbnails, all new-window links use noopener/noreferrer. CSP intentionally permits WASM/Workers, not arbitrary external scripts.
- Public content-hash keys are guessable capabilities, not confidentiality. `is_private` is a directory choice; no-store/404 prevents future app reads but cannot revoke bytes already downloaded or signed upstream/CDN links. Documented in UI/API/security guide, not falsely advertised as fixed privacy.
- Memory/file/parser/Worker guards are resource controls, not proof that uploaded media is safe. Passthrough/archive/video may retain GPS/EXIF. Browser upload preparation stays sequential; server admission/encoder queues are bounded. Distributed/IP-rotation attacks still need edge quotas.
- Watchtower/root Docker socket, optional HTTP LAN storage, no persistent tenant quota, and lifecycle/cache purge obligations remain operator risks with explicit deployment guidance. No claim that npm audit zero or a successful CodeQL job proves zero security issues; owner reports contain static alert triage.

## Executable maintenance contract (spec-sync handoff)

### 1. Scope / trigger

Copied markup and session/config UI cross API → browser → clipboard → downstream renderer boundaries. Authentication policy and SQL initialization must not be undermined by presentation or operator docs.

### 2. Signatures

- `buildImageSnippets(url, name) -> { url, markdown, html, bbcode }` (`web/src/lib/links.js`).
- `getAuthToken()`, `saveSession(token,user)`, `clearSession()`, `expireSession()` (`web/src/api.js`).
- Public `GET /api/auth/config -> { allow_register: boolean }`; no DB/bootstrap metadata.

### 3. Contracts

Canonical image links use `imageUrl(encoded key, variant)` on current origin. Snippets accept only absolute HTTP(S) without credentials; label escaping differs by context. localStorage contains only JWT and id/username/role, not returned provider/API secrets. Original previews are forbidden; use generated bounded thumbnail. New SQL never seeds credentials or drops users.

### 4. Validation / error matrix

| Input / event | Required outcome |
|---|---|
| config pending/error/false/string `"true"`/string `"false"` | registration hidden; login still usable |
| config boolean true | register available; server remains authority |
| authenticated JSON or XHR 401 | remove token **and** profile, stop queue, login |
| malicious filename / newline / HTML entity / Markdown brackets | single escaped label/alt; no markup breakout |
| javascript/data/vbscript/credential URL | empty copied snippets, no executable destination |
| oversized or undecodable original | no original `<img>` retry/preview URL |
| ordinary provider DB status `"0"` | numeric 0 sent; omitted credentials stay unchanged |

### 5. Good / base / bad cases

Good: an ordinary photo produces an ordinary HTTP(S) link + escaped single image tag. Base: config service fails, only login remains. Bad: raw filename in HTML, truthy-string register gating, or 401 cleanup only on JSON transport — prohibited.

### 6. Tests required

Keep `web/tests/security.spec.js` in the real Actions Edge gate with registration/failure/loading, JSON+XHR 401/queue, logout/history, extra credential cache exclusion, malicious snippet + UI copy parity, no original previews, non-admin controls, numeric status writes, SQL seed/secret scans, YAML refs/path/security invariants. Existing layout/media/workflow tests retain titles/selectors/accessibility contracts. No local test execution in this task.

### 7. Wrong vs correct

Wrong: `` `<img alt="${name}">` `` / `` `![${name}](${url})` ``. Correct: `buildImageSnippets(imageUrl(key), name)`.

Wrong: `if (config.allow_register)` or `new Image().src = URL.createObjectURL(file)` before preflight. Correct: strict boolean true and only a prepared bounded thumbnail.

Wrong: XHR error leaves auth_token/profile until next page load. Correct: shared `expireSession()` for both transports, queue stop, Back guard.

## Validation evidence

Exact implementation revision `62e7c8f`:

- Build and release [48516337175](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48516337175): **success**, watched with `gh run watch --exit-status`.
- API: **242/242** server tests; browser media: **55/55** unit tests; actual Edge console security/layout/workflow/docs: **29/29**. Real AVIF/WebP/resize/HEIF/CSP smoke passed; hardened non-root/read-only nginx/MySQL/API/closed-registration healthcheck passed.
- npm audit in both CI jobs: **0 vulnerabilities**. CodeQL [48516337125](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48516337125): **success**.
- `git diff --check` passed for owned edits; no tests/builds/dev server/container executed locally.
- Report commit `ce319b5` pushed successfully; final Build and release [48517130548](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48517130548) and CodeQL [48517130606](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48517130606) both **success**, watched to completion. Working tree was clean and remote branch matched the pushed revision.
