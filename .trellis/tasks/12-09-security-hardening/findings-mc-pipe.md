# mc-pipe security audit

## Ownership and verification

Only dependency manifests/locks, `.github/workflows/**`, `.github/dependabot.yml`, `web/vite.config.js`, `web/src/lib/media/**`, and this report are edited. No local test/build/server/container commands are run. Existing dirty files from other owners are excluded from commits. Implementation and own-scope Actions verification are complete; final branch acceptance tracks other-owner fixes below.

## Reviewed unchanged areas

- `web/vite.config.js` retains module Workers and excludes WASM codecs from dependency prebundling per contract. `API_TARGET` is an operator-only development proxy setting, not a browser message/HTTP input; no confirmed change needed.
- `index.js` only creates multipart FormData from the internal prepared result (no HTML/code rendering); field names and filename contract retained. Existing form tests run in CI.
- All owned source/tests and both manifests/lockfiles were read in full. Existing dependency repairs `090c765`, `b2b83a9`, `eb2005b` were already pushed by the interrupted session; no unrelated dependency churn added.

## Confirmed findings / fixes

- **High — `server/package.json:18` (baseline `eb2005b`)**: Multer 1.4.5-lts.2 is deprecated and affected by multipart DoS advisories (including GHSA-wc9g-mqfw-jrwm, GHSA-535w-7cp7-47q4, GHSA-72gw-mp4g-v24j and earlier stream-cleanup advisories). The npm audit endpoint returned **zero** even for that vulnerable version; independently checking GitHub advisories found the gap. Upgraded to **2.5.0** with lockfile. Fix: `4bca5c8`.
- **Medium — `.github/workflows/build-and-release.yml:19,20,34,35,67,84,85,91` (baseline `eb2005b`)**: mutable action tags and persisted checkout credentials increased supply-chain/token exposure. Every action now uses a verified full commit SHA with version comment; credentials are not persisted; workflow defaults deny permissions and every job declares the minimum it needs. Added bounded job timeouts and audited release-tag output handling. Fix: `4bca5c8`.
- **Medium — `.github/workflows/` / `.github/dependabot.yml` (missing at baseline)**: no ongoing dependency/action updates or static security analysis. Added weekly npm updates for `/server` and `/web` plus GitHub Actions updates, and SHA-pinned CodeQL JavaScript security-extended analysis on pushes, PRs and weekly schedule. Build jobs now run npm audit and fail even on low advisories. Fix: `4bca5c8`.

- **High — `web/src/lib/media/formats.js:51` (baseline `eb2005b`)**: the nested XML/comment prefix regex admits exponential backtracking on attacker-controlled SVG-like input, confirmed by CodeQL alert 34. Replaced it with a bounded forward scanner; adversarial comment tests exercise both positive and negative paths. Fix: `82fbcfc`.
- **Medium — `web/src/lib/media/encode.worker.js:6-16`, `web/src/lib/media/workerClient.js:34-76` (baseline `eb2005b`)**: unchecked request geometry/options and pixel views could trigger huge RGBA allocations/WASM copies; responses only checked positive dimensions, not requested output or byte bounds. Fix `82fbcfc`: a single pure protocol module validates both endpoints before any allocator/clone, requires exact owned RGBA ArrayBuffer layout, bounded dimensions/quality/effort/resize, matching output geometry and ≤50 MiB output, bounded error text and queue; malformed Worker instances are terminated. Dedicated Worker origin is checked when supplied, not confused with Window postMessage trust.
- **Medium — `web/src/lib/media/decode.js:34-85`, `web/src/lib/media/geometry.js:13-15`, `web/src/lib/media/prepare.js:20-25` (baseline `eb2005b`)**: only a late >60 MP resize existed, after native/HEIF allocations; an 8192² canvas was itself >60 MP; public prepare had no file bound. Fix `82fbcfc`: 50 MiB nonempty Blob check before reads, bounded header-only dimension preflight before native decode, ≤120 MP/32768-edge source, ≤60 MP RGBA/Worker/canvas, area+edge-limited bitmap resizing, no unbounded <img> retry for large files, HEIF metadata check before ImageData/display, native decode timeout/late-bitmap cleanup. Existing original-passthrough warnings remain the failure contract.
- **Medium — `web/src/lib/media/motionPhoto.js:19-93` (baseline `eb2005b`)**: unbounded XMP segments and regex directory parsing could exhaust main-thread resources, unsafe offsets/embedded EOI allowed an invalid split. Fixes `82fbcfc`, `abb353d`: ≤1 MiB/256 segments/items/4096-byte item bounds, linear XML/item scanning, safe whole-directory length/padding/aggregate checks, exactly one MotionPhoto, marker-aware JPEG EOI outside APP payloads, bounded ftyp recovery, independent still/video copies. Positive vectors stay in parity with mc-upload's server fixes; malformed vectors are explicitly rejected.
- **Low — `web/src/lib/media/formats.js:16-28`, `web/src/lib/media/policy.js:17-28` (baseline `eb2005b`)**: inherited map keys such as `constructor`/`__proto__` could count as formats, unbounded ftyp brand accumulation and arbitrary policy spreads reached codec settings. Fix `82fbcfc`: own-key lookup, fixed header brand window, known-schema/type/range policy reconstruction; defaults and contract-preserving fallbacks tested.
- **Medium — `.github/workflows/build-and-release.yml:14-143`**: UI security/layout regressions and hardened container runtime previously went unverified on branches. Fix `220c5aa`: actual Edge UI suite plus SHA-pinned non-publishing image build and read-only/capability-free UID1000 nginx, MySQL startup, healthcheck, headers and closed-registration assertions in Actions; tag publishing now also depends on the container gate.

## Checks completed

- `npm audit --json`: server **0**, web **0**; rechecked after Multer upgrade.
- Build and release: https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48490763759 — **success** (`4bca5c8`).
- CodeQL: https://github.com/azurekiln2333/azurekiln-imgbed-system/actions/runs/48490764755 — **success** (`4bca5c8`).
- Browser-media hardening: `82fbcfc`; Build run `48495840602` **success** (52 media unit tests, all three real-codec browser modes under a same-origin CSP); CodeQL run `48495840589` **success** and no open alerts in `web/src/lib/media/**`.
- Final media follow-up `abb353d`: `48507210724` web job **success** (53 media unit tests, real AVIF/WebP/resize/HEIF in dev/production/cross-origin-isolated modes, same-origin CSP/no external requests, and **27 Edge UI security/layout/workflow tests**). CodeQL `48507210693` **success**, no open media alerts. API/container job integration still waits for mc-serve auth/core commit; failures are recorded below rather than skipped.
- Latest complete verification `6adc716`: Build `48508979748` **web and container jobs succeed**, CodeQL `48508979956` **success**. Web gate has **55/55 unit tests**, 27/27 Edge tests and all three real WASM/HEIF/CSP modes; own CI supply-chain tests (`53f07f0`) pass. Only two mc-serve server-test assertions remain red; details below.
- Audit explicitly rechecked against `https://registry.npmjs.org` for both packages: zero advisories.
- UI and branch container checks requested by mc-ui/mc-upload landed in `220c5aa`; full image/UID1000/read-only nginx/headers/MySQL startup/closed-registration/healthcheck gate now passes after `6adc716`.

## Executable maintenance contract (spec-sync handoff)

### 1. Scope / trigger

Media file/Worker boundaries and CI/release supply-chain configuration must be reviewed together. Strict shared-tree ownership prevents editing `.trellis/spec/**` from this implementer; preserve this task-local contract and let the task coordinator promote it to frontend/deploy specs.

### 2. Signatures

- `assertInputBlob(blob)`, `assertPixels(pixels)`, `encodeSettings(options)`, `decodeEncodeRequest(message)`, `validateEncodeResult(message, expected)` are owned by `web/src/lib/media/protocol.js`.
- `imageDimensions(bytes) -> { width, height } | null`, `memoryResizePlan(width,height) -> { width,height,memoryLimited }`; public `prepareUpload`, upload fields and metadata remain unchanged.
- Actions gate: `test`, `web`, `container`; only tag-only `image` gets `packages: write`, CodeQL alone gets `security-events: write`.

### 3. Contracts

- File ≤50 MiB/nonempty; header read ≤1 MiB; native source ≤120 MP and ≤32768 per edge; RGBA/canvas/Worker ≤60 MP; large bitmap plans satisfy both ≤8192 longest edge and ≤60 MP area.
- Request `{ id, pixels: Uint8ClampedArray, width,height,task,quality,effort,maxEdge }`: positive safe id, owned exact-length non-shared/non-subarray ArrayBuffer; task avif/webp, quality 1–100, effort 0–9, edge 0–16384. Optional settings receive fixed defaults only.
- Success `{ id, buffer, width,height }`: nonempty ≤50 MiB buffer, exact expected fitInside dimensions. Error is a bounded string. Queue ≤4; codec timeout 120s; native bitmap timeout 30s, close late result.
- Codecs use bundled module imports/same-origin assets, not CDN/user-controlled import URLs. Production CSP permits `wasm-unsafe-eval`, not general eval.

### 4. Validation / error matrix

| Input | Result |
|---|---|
| Empty/oversized file | reject before `arrayBuffer`/decode |
| Missing/invalid/huge dimensions | refuse native decode; existing upload original-passthrough contract |
| HEIF >60 MP requiring full RGBA | refuse before ImageData/display; passthrough warning |
| Malformed Worker request | error before canvas/WASM/resize; no allocator call |
| Bad/stale response | bad current response terminates Worker; stale id ignored |
| Encoding timeout | terminate Worker; AVIF→fresh WebP fallback remains |
| Malformed XMP/trailer | null; never truncate source |
| Unpinned action/script context/unsafe lock registry | supplyChain unit test fails CI |

### 5. Good / base / bad cases

- Good: 4032×3024 source, bounded AVIF + WebP thumb; ordinary Live photo parsed identically in both runtimes.
- Base: disabled policy passes File through byte-for-byte; no optional parts; server decides processing.
- Bad: NaN/Infinity dimensions, huge ftyp/APP1 metadata, RGBA subview over a larger backing buffer, embedded EOI/ftyp, mismatched Worker geometry: rejected before dangerous work.

### 6. Tests required

`web/src/lib/media/__tests__` covers protocol, geometry, headers, decoder preflight/timeouts, live parity and hostile XMP, policy types, form compatibility, action pins/permissions/context isolation and lock integrity/Multer floor. Real CI browser smoke must retain AVIF/WebP/resize/HEIF under same-origin CSP in dev/production/isolated modes, no external HTTP requests, rejected oversized pixels and header bombs. Edge suite verifies real UI; container job verifies actual non-root read-only runtime, no mock healthcheck.

### 7. Wrong vs correct

- Wrong: `new Uint8ClampedArray(message.pixels)` before checking dimensions; Correct: pure protocol validation before allocation/clone, owned exact pixel buffer only.
- Wrong: `new ImageData(sourceWidth, sourceHeight)` then downscale a HEIF bomb; Correct: validate dimensions before allocating; refuse if decoder cannot safely downscale.
- Wrong: nested optional/comment XML regex or collecting all ftyp brands; Correct: bounded forward scans and finite item/box budgets.
- Wrong: mutable action tag, persisted checkout token, direct context interpolation in `run`; Correct: verified SHA + version comment, `persist-credentials: false`, explicit per-job permissions and env data.

## Secret scanning

- Full non-shallow repository fetched; all reachable refs scanned via `git log --all -p`, `git ls-tree`, plus content `git grep` at **each of 89 reachable commit revisions** (0 high-confidence secret-path hits) for private keys, GitHub/AWS/vendor token patterns, JWTs, credential URLs/assignments and sensitive filenames. No actual `.env`, private-key file or confirmed live secret found; `.env.example` and `server/.env.example` contain placeholders only. No history rewrite.
- **High (historical deployment hazard) — `e6e91ed:server/migrate-user-provider.sql:46-49`** seeded a publicly documented default admin password and bcrypt hash. Removed by mc-ui in `4773e3d`; anyone who executed the old migration must rotate/delete that account. No production credential recovered, no password/hash value reproduced in this report.
- Historical known fallback JWT secret in `e6e91ed:server/app.js:23` is not a unique leaked credential but remains a critical forgery risk to deployments still using it; rejected at startup by mc-serve `c6e6820`. Rotate existing deployment JWT secrets and revoke sessions if that fallback was ever used.
- GitHub secret scanning and push protection are enabled; the alerts API returned no alerts. This is pattern-based evidence, not proof that arbitrary/high-entropy secrets never existed.

## Cross-owner

- **High — `server/utils/motionPhoto.js:57-60` (initial mc-upload WIP, resolved in `c4fe28a`)**: filtering directory entries with `length > 0` removed Primary (`Length="0"`). The owner replaced filtering with whole-directory validation and bounded parsing; browser implementation is aligned in `82fbcfc`. Keep parity regressions when modifying either side.
- **CI follow-up — `server/test/upload.test.js:537-539` / `server/test/ownership.test.js:342-345` (`c4fe28a`, run `48496096261`, resolved)**: upload Host fixture fixed in `91df912`, forwarded-host ownership fixture fixed by mc-serve `c6e6820`. No production validation loosened.
- **CI follow-up — `web/tests/security.spec.js:31-32` (`220c5aa`, run `48499745139`, resolved by mc-ui `43da7e9`)**: duplicate parameterized title for boolean/string false aborted collection; fixed using JSON.stringify, and all 27 UI tests pass in `48507210724`. No assertions or tests skipped.
- **CI integration — `.github/workflows/build-and-release.yml:129-149`**: earlier runs reached the baseline auth HTML catch-all while mc-serve was uncommitted; after `c6e6820` and fixture fix `6adc716`, run `48508979748` container job is **success**, including the real default-closed `/api/auth/config` assertion. No assertion removed.
- **CI follow-up — `server/test/auth.test.js:175-199`, `server/test/images.test.js:154-162` (`c6e6820`, run `48508375837`)**: new server gate fails two other-owner assertions: mock DELETE does not remove alice and provider token object includes `api_token: undefined` absent from the expectation. Suggested fix: align mock query/parameter behavior with actual DELETE and assert optional credential properties consistently; owner mc-serve. Do not change authorization/serving behavior to satisfy inaccurate mocks.
- **CI fixture — `.github/workflows/build-and-release.yml:119-143` (`53f07f0`, run `48508375837`, fixed by `6adc716`)**: hardened mysql2 correctly refused MySQL caching_sha2 RSA retrieval. Digest-pinned disposable CI MySQL explicitly uses its supported mysql_native_password plugin for this fixture only; no production config/key-retrieval changes. Run `48508979748` container job passes.
- **CodeQL cross-review — `server/routes/images.js:54-58,168,189`, `server/utils/alist.js:57,78,153` (baseline `4bca5c8`, alerts 33,35-39)**: initial security-extended scan reports user-influenced upstream URLs and unsanitized logging. Owners are already editing these paths; validate allowed HTTP(S) storage origins/redirect policy and log only fixed labels/safe codes. No edits made outside ownership. Other baseline alerts include missing rate limiting, permissive bearer-only CORS and SHA256 API-token hashing; these require owner triage, not blanket suppression (CORS and high-entropy token hashing may be intentional).
- **CodeQL triage — `server/routes/upload.js:198`, `server/app.js:32` (alerts 44/43)**: trailing-slash regex flagged polynomial work; upload mount path is admin-stored/bounded and app value is operator environment, so not a public unbounded sink, but trivial index-based trimming removes the hazard. Owner: mc-upload/mc-serve. **`server/utils/transcode.js:190` (alert 42)** flags lstat/read TOCTOU: the output is inside a fresh 0700 process-private temp directory and only the bounded cjxl child writes it, so no remote attacker race is confirmed; an fd + O_NOFOLLOW/fstat read would be additional local hardening. Owner: mc-upload; do not claim a confirmed remote exploit from this alert alone.
- **Medium — `web/src/components/UploadView.vue:128,218-220` / `docs/security.md` (preview fix by mc-ui `4773e3d`)**: UI no longer previews unbounded original files before/after pipeline refusal; previews wait for a bounded thumbnail. Operator docs should note the source/RGBA bounds below and existing original-passthrough warning. Owner: mc-ui.
- **Low — repository settings / default branch**: Dependabot security updates are disabled, and config/scheduled workflows are discovered from default branch `main`; merge `.github/dependabot.yml` and CodeQL workflow into `main` to activate schedules. Current Dependabot entries target the working branch explicitly; switch target to the eventual production branch at rollout if needed. Owner: maintainer/mc-ui documentation.
