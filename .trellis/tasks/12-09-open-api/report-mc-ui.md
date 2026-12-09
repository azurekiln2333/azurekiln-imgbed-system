# oa-token delivery report (mc-ui)

Task: `.trellis/tasks/12-09-open-api`  
Agent: `mc-ui` / role `oa-token`  
Branch: `feat/media-compression-live`  
Result: scoped implementation complete; code-bearing GitHub Actions verification passed.

## Owned files changed

| File | Delivered behavior |
| --- | --- |
| `server/middleware/scope.js` | Shared `requireScope(...anyOf)`, `denyToken` and `isAdminSession`. JWT sessions pass scope checks; tokens require at least one requested scope. Missing/malformed token scope context fails closed. Errors carry `insufficient_scope` or `token_not_allowed`. Admin-owned API tokens receive no admin-session bypass. This dependency was committed and pushed first. |
| `server/middleware/auth.js` | JWT sessions receive all three scopes. Token authentication selects and parses stored scopes into a Set; valid scopes are whitelisted and duplicates removed. Only `ER_BAD_FIELD_ERROR` retries the old SELECT and grants legacy full scopes. Missing/invalid scopes on a successful new-schema query grant no permissions; connectivity/missing-table errors never grant compatibility access. Existing hashing, account/token status checks and last-used updates remain. Exports shared scope parsing/constants for the token router. |
| `server/routes/tokens.js` | Existing JWT-only owner-scoped CRUD retained. Create accepts optional nonempty scope subsets, defaulting to upload only; storage is unique alphabetically sorted CSV. GET/create view rows return scope arrays, never hashes or plaintext except the once-only creation `token` field. PUT accepts status, scopes, or both and keeps status-only backward compatibility. Lists retry old SELECTs on missing scope columns; legacy status/delete operations still work. Creating or changing scopes without migration returns 503 `migration_required`, never silently mints a full-scope token. |
| `server/migrate-token-scopes.sql` | One-time additive scope column migration with full-scope default for pre-existing tokens; uses the repository database target and documents fresh-vs-existing installation usage. |
| `server/database.sql` | Appends the identical scope DDL for fresh installation. |
| `server/test/tokens.test.js` | Fourteen tests cover upload-only default, plaintext/hash handling, sorted/deduplicated subsets, invalid input, owner-bound mutations, scope-only/status-only/combined PUT, real token scope enforcement, JWT bypass, disabled/missing users/tokens, admin-token management denial, legacy SELECT retries and status/delete, safe migration-required writes, non-schema failures, and migration/schema DDL parity. |
| `server/test/scope.test.js` | Six direct middleware tests cover any-of semantics, independent upload/read/write permissions, fail-closed scope context, shared error payloads, admin-token denial and JWT-only admin recognition. |
| `web/src/components/TokensView.vue` | Upload-only create defaults with three accessible scope checkboxes; per-token scope badges and inline scope editing; validation and server error handling; collapsible Chinese usage card with origin-based curl upload URL, `image` multipart field, `links.url`/`links.thumb` response paths and repo documentation paths. Existing token-name id, plaintext-token aria-label, create/copy/toggle/delete affordances remain. Uses existing tokens, at-most-0.5rem radii and one h2. |

No files owned by oa-perm, oa-links or oa-docs were edited/staged. No `web/tests/**` selectors needed changing, so those files were left untouched as required by the ownership table. The explicitly requested `report-mc-ui.md` is the only task-artifact addition.

## Commits pushed

1. `60de51a` — `feat(auth): add shared token scope middleware` (first dependency delivery).
2. `4b9c949` — `feat(tokens): persist scoped tokens with legacy authentication fallback`.
3. `75123d4` — `feat(web): manage API token scopes and show upload examples`.

Every block explicitly staged its own paths and was pushed to `origin/feat/media-compression-live`. Path-scoped commits prevented unrelated staged parallel work from being included. No rebase, amend, force push or branch switch was used.

## CI verification

Latest code-bearing run verified before this report:

- [Build and release #48310470630](https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48310470630)
- Commit: `75123d4d2a179916809884ca97175e50e7d6c080` (includes all three commits above).
- Overall result: **success**.
- `test`: **success**, **139 server tests passed, 0 failed**. The two owned suites contribute 20 tests.
- `web`: **success**, production build and **32 media-module unit tests** passed; real-codec Chromium smoke passed for development, production and isolated production.
- `image`: skipped as expected for a non-tag branch push.

Verification used only `gh run list --branch feat/media-compression-live --limit 5`, `gh run watch <id> --exit-status` and remote run/log inspection. Static diff/source/radius/heading/import review was performed locally. No local test, build, dev server, browser, Docker or database migration was run. No failing run in this worker's changes was observed at this checkpoint.

## Compatibility and remaining validation

- Existing installations must run `server/migrate-token-scopes.sql` **once**. Fresh installations use `server/database.sql`; do not additionally apply the same migration. The additive ALTER is intentionally not rerunnable.
- Existing tokens retain full scopes through the migration default or the explicit missing-column authentication fallback. New tokens default to upload only after migration. On an old schema, existing token authentication/listing/disable/delete continue, but new scoped tokens and scope edits return 503 with a migration message. This prevents claiming a limited token was created while the old database can only enforce full access.
- Scope grants do not imply other scopes: write does not grant read or upload. API tokens cannot manage tokens even when owned by an admin and holding all scopes.
- The current Actions workflow does **not** run `web/tests/*.spec.js`; its Chromium step verifies codecs rather than Vue token-management interactions. Production compilation passed, existing ids/aria-labels/selectors were preserved and markup was reviewed, but token-page checkbox/copy/edit browser interactions are not claimed as E2E-verified. An Actions-only UI suite invocation remains a parent/workflow-owner validation step.
- Migration SQL was checked statically and through DDL-parity assertions, not executed against a real MySQL server. Database/AList route tests use mocks.
- At the cited CI checkpoint, the other agents' route-permission/public-response/documentation work was still being edited in the shared tree. Their later integration runs should be reviewed by the parent; this report does not claim those then-uncommitted changes were included in the cited run. Their files were left untouched.
- No unresolved defect within the oa-token implementation was identified. Remaining full-feature acceptance and final spec/task lifecycle are owned by the parent integration session.

## Executable spec handoff

The ownership table excludes `.trellis/spec/**`; the parent should record these concrete contracts there:

1. `requireScope(...anyOf)` must follow authentication. JWT passes; token checks a Set of scopes using OR semantics. Insufficient permissions return `403 { error: '令牌缺少 <scope> 权限', code: 'insufficient_scope' }`; denied session-only endpoints return `403 { error: '该接口仅限登录会话调用', code: 'token_not_allowed' }`. `isAdminSession` requires both JWT authentication and admin role.
2. Scope parsing and validation share the supported names `upload`, `read`, `write`. Stored CSV is deduplicated and sorted; API views are arrays. The migration default `upload,read,write` preserves legacy capabilities; API POST omission means only `['upload']`.
3. Only an actual `ER_BAD_FIELD_ERROR` from the scope SELECT triggers legacy full-scope fallback. **Wrong:** missing `row.scopes` means legacy/full access. **Correct:** successful new SELECT with missing/malformed scopes yields an empty permission Set; retry the old SELECT only after the database reports the missing column.
4. Do not retry token INSERT/permission UPDATE without scopes. That could issue unrestricted credentials after a caller requested limited access. Return `503 { code: 'migration_required', error: ... }`; status-only updates and deletion stay available to revoke old tokens.
5. Required cases: upload-only token can upload but not read/write; any-of upload/read accepts either; write-only token has no implicit read; full-scope admin token is still not a login session; old-schema SELECT retries exactly once; connectivity failures do not fall back; create/plaintext never appears in subsequent lists; all token mutations include owner id.
6. Token UI controls default to least privilege, show current scopes explicitly and post scope arrays. Preserve existing token ids/labels and keep usage examples anchored to `window.location.origin`, not an internal storage host or a live secret.
