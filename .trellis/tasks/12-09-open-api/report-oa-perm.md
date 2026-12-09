# Open API permissions and ownership report

- Task: `.trellis/tasks/12-09-open-api`
- Role: `oa-perm` / `mc-serve`
- Branch: `feat/media-compression-live`
- Result: implementation and CI verification complete.

## Owned files changed

| File | Changes |
| --- | --- |
| `server/routes/images.js` | Added `read` / `write` scope enforcement; image row/count/search/stat/backup aggregates are owner-filtered unless the request is an admin JWT session; admin `mine=1` filters the image list; non-owner and deleted image mutation/backup requests return indistinguishable 404s; list rows include canonical public `links`; manual backup downloads and uploads display + every registered variant, uses `CONFIG.defaultAlist`, aggregates per-object failures, retries already-successful backup rows, and keeps private files in the image uploader's directory. |
| `server/routes/providers.js` | Reject API tokens on all provider endpoints and mount mutations; gate mount reads on `upload` or `read`; global mount visibility now requires an admin JWT session, not merely an admin role on an API token. |
| `server/routes/users.js` | Reject API tokens on every user endpoint before touching the users table. |
| `server/routes/settings.js` | Gate compression-policy reads on `upload` or `read`; reject token writes with `token_not_allowed`, then preserve the admin JWT session check. |
| `server/test/images.test.js` | Updated test auth to model JWT-session identity and asserted absolute public links in regular and legacy-schema list responses. |
| `server/test/settings.test.js` | Added `upload`/`read`/`write`/empty token scope checks, old-schema token compatibility and the API-token settings-write denial contract. |
| `server/test/providers.test.js` | Updated existing route fixtures to identify JWT sessions; added token denial, mount-read scopes, mount visibility and non-admin JWT mutation regression coverage. |
| `server/test/ownership.test.js` | New integration-style route tests for image list/search/stats ownership, admin JWT and admin token distinction, `mine=1`, all mutation/backup ownership cases, scopes, public links, legacy-schema fallbacks, users route denial, and manual backups of display + thumb/archive/live across mounts with failure accounting. |

Other parallel owners' files were not included in these commits.

## Commits pushed

1. `6e84e18 feat(api): enforce token scopes on settings and management routes`
2. `05008b3 feat(images): enforce ownership and back up all media variants`

Both commits were pushed to `origin/feat/media-compression-live` and contain only files owned by this role. No rebase, amend, force push, branch switch, local test, local build, dev server, or Docker command was used.

## GitHub Actions verification

- Run: [Build and release #48314327294](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48314327294)
- Tested commit: `05008b3516a3ab54a4e58816586a0787beb60c07` (contains both commits above and integrated work from the other Open API implementers).
- Overall result: **success**.
- `test`: **success**, 167 tests passed, 0 failed. This includes all server test files and the new ownership/scope regressions.
- `web`: **success**; console build passed, browser media unit tests passed (32/32), and real WASM/HEIC Chromium smoke checks passed in dev, production and production-isolated modes.
- `image`: skipped on the non-version-tag push, as configured.
- Verification was performed with `gh run list`, `gh run watch --exit-status`, and CI run/log inspection only.

## Contract notes and follow-up

- Admin-only global access is determined by `req.authType === 'jwt' && req.user.role === 'admin'`; an admin-owned API token always remains owner-scoped.
- Legacy compression-column/variant-table fallbacks preserve the same ownership predicates. `image_variants` absence yields display-only manual backup, while actual query failures still return 500.
- Manual backup stores one `image_backups` row per image/mount, but status now reflects every copied object. A prior `status=2` is deliberately not skipped: newly added variants must be copied on retry.
- No unresolved issue in this role's acceptance criteria was observed in the final integration CI run.
- Final cross-layer spec capture remains with the parent session: document that admin privilege is session-bound (not role-only), and that a manual backup success status represents all recorded variants, not only the display object.
