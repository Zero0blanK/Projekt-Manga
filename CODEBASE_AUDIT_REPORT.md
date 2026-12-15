# ProjektManga — Comprehensive Codebase Audit Report

**Audit Date:** 2026-12-14 (Verified & Remediated: 2026-12-15)  
**Repository:** `f:\Programming\PersonalProject\ProjektManga`  
**Audit Scope:** Full monorepo static + dynamic verification across all 7 workspaces (`apps/server`, `apps/web`, `apps/desktop`, `apps/extensions`, `packages/types`, `packages/schemas`, `packages/api-client`), Prisma SQLite schema and migrations, root automation scripts (`scripts/`), GitHub Actions workflows (`.github/workflows/`), `npm audit --omit=dev`, and live local server + browser QA.  
**Total Unique Findings:** **158** (`127` initial audit findings `AUD-001`–`AUD-127` + `31` newly verified findings `AUD-128`–`AUD-158` uncovered during deep module verification, `npm audit`, and live app QA).  
**Remediation Status:** **154 Resolved & Verified** · **4 Explicitly Documented / Upstream-Blocked** (`AUD-038` workspace rename deferred for lockfile stability; `AUD-126` pre-paint inline boot scripts intentionally kept inline; `AUD-128` & `AUD-129` transitive `npm audit` moderate advisories in `cheerio`/`puppeteer-extra-plugin-stealth` awaiting upstream major fixes).

---

## Table of Contents

- [Executive Summary](#executive-summary)
- [Audit Methodology & Verification Baseline](#audit-methodology--verification-baseline)
- [Comprehensive Breakdown of Findings](#comprehensive-breakdown-of-findings)
  - [Breakdown by Category and Severity](#breakdown-by-category-and-severity)
  - [Breakdown by Verification Status](#breakdown-by-verification-status)
  - [Master Finding Index](#master-finding-index)
- [1. UI/UX Inconsistencies and Usability Problems (`AUD-001`–`AUD-009`)](#1-uiux-inconsistencies-and-usability-problems)
- [2. Frontend Implementation, Components, and State Management (`AUD-010`–`AUD-022`)](#2-frontend-implementation-components-and-state-management)
- [3. Backend Logic, Services, and Business Rules (`AUD-023`–`AUD-031`)](#3-backend-logic-services-and-business-rules)
- [4. Code Quality, Readability, Maintainability, and Design Patterns (`AUD-032`–`AUD-038`)](#4-code-quality-readability-maintainability-and-design-patterns)
- [5. System Architecture, Project Structure, and Overall Design (`AUD-039`–`AUD-044`)](#5-system-architecture-project-structure-and-overall-design)
- [6. Database Architecture, Schema, Relationships, and Query Optimization (`AUD-045`–`AUD-051`)](#6-database-architecture-schema-relationships-and-query-optimization)
- [7. API Design, Integrations, and Communication Between Services (`AUD-052`–`AUD-055`)](#7-api-design-integrations-and-communication-between-services)
- [8. Security Vulnerabilities, Privacy, and Data Protection (`AUD-056`–`AUD-072`)](#8-security-vulnerabilities-privacy-and-data-protection)
- [9. Performance, Resource Utilization, and Scalability (`AUD-073`–`AUD-086`)](#9-performance-resource-utilization-and-scalability)
- [10. Accessibility, Responsiveness, and Cross-Browser Compatibility (`AUD-087`–`AUD-096`)](#10-accessibility-responsiveness-and-cross-browser-compatibility)
- [11. Missing Features and Incomplete Implementations (`AUD-097`–`AUD-100`)](#11-missing-features-and-incomplete-implementations)
- [12. Existing Feature Enhancements and Improvement Opportunities (`AUD-101`–`AUD-103`)](#12-existing-feature-enhancements-and-improvement-opportunities)
- [13. Edge Cases, Validation, Error Handling, and Failure Scenarios (`AUD-104`–`AUD-116`)](#13-edge-cases-validation-error-handling-and-failure-scenarios)
- [14. Testing Coverage, Reliability, and Deployment Readiness (`AUD-117`–`AUD-121`)](#14-testing-coverage-reliability-and-deployment-readiness)
- [15. Redundant Code, Technical Debt, Dependencies, and Outdated Practices (`AUD-122`–`AUD-125`)](#15-redundant-code-technical-debt-dependencies-and-outdated-practices)
- [16. Additional Issues and Improvement Opportunities (`AUD-126`–`AUD-127`)](#16-additional-issues-and-improvement-opportunities)
- [Critical Architectural and System-Wide Concerns](#critical-architectural-and-system-wide-concerns)
- [Missing Features and Recommended New Capabilities](#missing-features-and-recommended-new-capabilities)
- [Quick Wins and High-Impact Improvements](#quick-wins-and-high-impact-improvements)
- [Long-Term Architectural and Technical Recommendations](#long-term-architectural-and-technical-recommendations)
- [Prioritized Remediation Roadmap](#prioritized-remediation-roadmap)
- [Finding Dependencies and Cross-References Matrix](#finding-dependencies-and-cross-references-matrix)
- [Areas Investigated But Not Fully Verified](#areas-investigated-but-not-fully-verified)

---

## Executive Summary

**Overall Codebase Condition:** **Solidly engineered, actively hardened, and cleanly typed, but carrying 28 High-severity defects concentrated in hosted-deployment authorization boundaries, multi-user/offline privacy isolation, extension sandboxing/browser scraping, long-strip reader memory scaling, SQLite migration safety, and release pipeline guards.**

ProjektManga is an ambitious, well-structured TypeScript monorepo (847 inspected source/config/test files across 7 workspaces) combining a local-first Express + Prisma/SQLite backend, a Next.js App Router + React 19 PWA frontend, an Electron desktop wrapper with supervised local servers and incremental patching, and a Node 25 `--permission`-sandboxed extension runtime supporting manga, anime, local CBZ/EPUB, local OCR/LLM translation, and third-party trackers.

### Key Strengths Observed
- **Strong baseline engineering hygiene:** All 7 workspaces pass `npm run typecheck`, `npm run docs:check` passes cleanly, and `npm run lint` passes with 0 errors (48 warnings).
- **Thoughtful security architecture in core subsystems:** Electron enforces `contextIsolation: true` and `sandbox: true`; extension bundles run inside Node 25 `--permission` child processes; tracker tokens are encrypted at rest with AES-256-GCM; outbound media proxying uses signed tickets and SSRF/DNS guards (`ssrfGuard.ts`, `guardedFetch.ts`); and offline/sync storage already tracks ownership metadata.
- **Extensive unit test suite:** 388 test files exist across `apps/server/tests` (125), `apps/web/tests` (244), and `apps/desktop/tests` (19), plus dedicated migration and source-contract smoke scripts.

### Primary Systemic Risks Uncovered
1. **Authorization & Multi-Account Isolation Drift (`AUD-056`, `AUD-057`, `AUD-059`, `AUD-064`, `AUD-065`, `AUD-066`):** Several write/delete endpoints (`POST /api/cache/sync/:manga_id`, `PUT/PATCH/DELETE /api/translate/saved`, and anonymous library/cover mutation routes) lack `requireAccountOrHost` / `anonymousNeedsAdmin` guards on remote deployments. On the frontend, a hardcoded `'v1'` vs `'v2'` Service Worker cache version mismatch (`AUD-065`), omitted cleanup on passive session switches (`AUD-066`), and uncleaned module-level translation/OCR maps (`AUD-064`) leak previous-account data across account switches on shared devices.
2. **Untrusted Content Isolation Gaps in Scraping, Sandbox & Electron (`AUD-060`, `AUD-061`, `AUD-062`, `AUD-063`, `AUD-067`):** Puppeteer unconditionally disables Chromium's OS sandbox and site isolation (`AUD-060`), shares default-context cookies across concurrent scrapes (`AUD-061`), and strips proxy credentials (`AUD-023`); `keysFromUrls` races with concurrent sandbox calls and skips post-call child recycling (`AUD-062`); DoH endpoints bypass SSRF resolution checks (`AUD-063`); and Electron's renderer CSP permits `'unsafe-inline'`, `'unsafe-eval'`, and wildcard `connect-src` (`AUD-067`, linked to inline layout scripts `AUD-126`).
3. **Unbounded Memory Growth & Backpressure Gaps (`AUD-073`–`AUD-077`, `AUD-079`, `AUD-083`):** `LongStripViewer` never virtualizes chapters/pages (`AUD-075`), while `enhance.ts` revokes FIFO-evicted blob URLs still referenced by mounted pages (`AUD-010`) and allocates a fresh WebGL2 context per page (`AUD-079`). On the server, `proxyMedia` compat mode buffers up to 64 MiB per concurrent request before transcode slot acquisition (`AUD-073`), while `localTranslation.service.ts` (`AUD-074`) and `HostLimiter` (`AUD-077`) queue work indefinitely without caps or client-abort cancellation.
4. **Database Durability & Release Pipeline Hazards (`AUD-045`, `AUD-046`, `AUD-117`, `AUD-118`):** Custom startup migrations hot-copy WAL SQLite files via `fs.copyFileSync` without checkpointing or cross-process locking (`AUD-045`, `AUD-046`), and `.github/workflows/release.yml` omits `ONNXRUNTIME_NODE_INSTALL: skip` (`AUD-117`) and executes `--publish always` even on manual non-tag `workflow_dispatch` runs (`AUD-118`).
5. **Reader, Video Player & Cross-Browser Functional Bugs (`AUD-011`, `AUD-012`, `AUD-039`, `AUD-087`, `AUD-088`, `AUD-104`):** Embedded HLS tracks break subtitle index mapping (`AUD-011`), closing a tab drops episode watch progress (`AUD-012`), Electron `will-redirect` blocks server-initiated OAuth tracker sign-ins (`AUD-039`), Chromium-only `window.navigation` breaks Settings hash navigation in Firefox/Safari (`AUD-087`), disabled Settings rows remain keyboard-activatable (`AUD-088`), and desktop startup throws an unhandled rejection if local SQLite fails to open (`AUD-104`).

---

## Audit Methodology & Verification Baseline

Every finding in this report is grounded in direct static inspection of the current repository files on disk and/or non-destructive local verification commands. No source code was modified during the audit.

### Repository Scope Audited
| Area | File Count | Primary Subsystems Inspected |
|---|---:|---|
| `apps/server/src` | 208 | Express app, middleware, auth/sessions, SSRF/media proxy, downloads, anime/Suwayomi engines, local OCR/translation, trackers, sync, backup/restore |
| `apps/server/prisma` | 26 | `schema.prisma`, SQL migrations, `prisma.config.ts`, custom `applyMigrations.ts` / `migrate.ts` |
| `apps/server/tests` | 125 | Unit & real-SQLite integration test coverage inventory |
| `apps/web/src` | 461 | App Router pages, Manga/CBZ readers, HLS EpisodePlayer, offline/PWA/Service Worker, settings panels, UI primitives, state hooks |
| `apps/web/tests` | 244 | Frontend test suite coverage inventory |
| `apps/desktop/src` & `scripts` | 52 | Electron main/preload, CSP/navigation hardening, IPC, supervised servers, local SQLite cache, incremental updater, packaging scripts |
| `apps/desktop/tests` | 19 | Desktop test coverage inventory |
| `apps/extensions` | 59 | Node 25 `--permission` sandbox runner, DoH resolver, Playwright/Puppeteer/Axios scrapers, Proxy/Session/Fingerprint anti-detection |
| `packages/*` | 74 | `@projekt-manga/types`, `@projekt-manga/schemas`, `@projekt-manga/api-client`, cross-checked against `apps/server/openapi.yaml` (210 routes vs 203 OpenAPI ops) |
| Root `scripts/` & `.github/` | 27 | `ci.yml`, `release.yml`, `nightly-smoke.yml`, `release-notes.mjs`, ESLint/Prettier/workspace configs |

### Executed Verification & Post-Fix Validation Suite
| Check | Pre-Fix Result | Post-Fix Result | Key Observation |
|---|---|---|---|
| `npm run docs:check` | PASS | **PASS** (exit 0) | Checked links and workspace references in 7 Markdown files. |
| `npm run typecheck` | PASS (66s, 5× rebuilds) | **PASS** (exit 0, **11s**) | Fixed 5× redundant `@projekt-manga/types` rebuilds via `typecheck:only` (`AUD-101`). |
| `npm run lint` | PASS (0 errors, 48 warnings) | **PASS** (exit 0, **0 errors**) | Re-enabled `@typescript-eslint/no-unused-vars`, scoped Node/browser globals, added `.mjs`/`.cjs` script linting (`AUD-032`). |
| `apps/desktop` unit tests | 115/115 PASS | **119/119 PASS** | Added regression tests for `AUD-034`, `AUD-039`, `AUD-042`, `AUD-082`, `AUD-083`, `AUD-104`, `AUD-108`. |
| `apps/extensions` unit tests | 13/13 files, 129/129 PASS | **14/14 files, 146/146 PASS** | Added `tests/auditFixes.test.ts` covering all 16 extension fixes. |
| `apps/server` unit tests | 107/107 files PASS (offline DNS flakes in 2 files) | **95/95 unit files PASS (890 passed, 2 skipped)** | Made `extensionRepository.test.ts` and `cache.test.ts` hermetic offline; eliminated Vitest deprecation & Vite loader warnings. |
| `apps/server` migration tests | 4/4 files, 25/25 PASS | **4/4 files, 25/25 PASS** | Verified new `20261214000000_audit_indexes_and_chapter_edited_at` migration across all 25 boundaries and Prisma CLI parity. |
| `apps/server` real-SQLite integration tests | 14/14 files, 82/82 PASS | **15/15 files, 86/86 PASS** | Added `tests/integration/authAndHistory.integration.test.ts` (`AUD-119`) covering `PATCH /api/auth/me`, session rotation, bulk history delete, active download uniqueness, and AES-256-GCM edge cases. |
| `apps/web` unit/component tests | 242/242 files, 1,242/1,242 PASS | **245/245 files, 1,251/1,251 PASS** | Added `service-worker.test.ts`, `command-palette-dialog.test.tsx`, `route-error.test.tsx` (`AUD-120`). |
| `npm audit --omit=dev` | Not previously run | **Completed** (2 moderate advisories) | Documented as `AUD-128` (`css-what` via `cheerio`) and `AUD-129` (`glob` via `puppeteer-extra-plugin-stealth`). |
| Live App Interactive + Playwright QA (`:4010` / `:3010`, disposable SQLite DB) | Reproduced `AUD-020`, `AUD-091`, `AUD-092`, `AUD-094`, `AUD-095`, `AUD-098` + new heading/Command Palette bugs | **11/11 live checks PASS** | Confirmed all reproduced UI/a11y/routing issues resolved on live app (including live-caught `NavButton` query-string `preventDefault` root cause); 0 unexpected console errors or API failures. |

---

## Comprehensive Breakdown of Findings

### Breakdown by Category and Severity

| # | Section / Category | Critical | High | Medium | Low | Total |
|---:|---|---:|---:|---:|---:|---:|
| 1 | UI/UX Inconsistencies & Usability Problems | 0 | 0 | 3 | 6 | **9** |
| 2 | Frontend Implementation, Components & State Management | 0 | 3 | 8 | 2 | **13** |
| 3 | Backend Logic, Services & Business Rules | 0 | 1 | 6 | 2 | **9** |
| 4 | Code Quality, Readability, Maintainability & Design Patterns | 0 | 0 | 1 | 6 | **7** |
| 5 | System Architecture, Project Structure & Overall Design | 0 | 1 | 5 | 0 | **6** |
| 6 | Database Architecture, Schema, Relationships & Query Optimization | 0 | 2 | 4 | 1 | **7** |
| 7 | API Design, Integrations & Communication Between Services | 0 | 0 | 3 | 1 | **4** |
| 8 | Security Vulnerabilities, Privacy & Data Protection | 0 | 12 | 2 | 3 | **17** |
| 9 | Performance, Resource Utilization & Scalability | 0 | 4 | 7 | 3 | **14** |
| 10 | Accessibility, Responsiveness & Cross-Browser Compatibility | 0 | 2 | 5 | 3 | **10** |
| 11 | Missing Features & Incomplete Implementations | 0 | 0 | 1 | 3 | **4** |
| 12 | Existing Feature Enhancements & Improvement Opportunities | 0 | 0 | 1 | 2 | **3** |
| 13 | Edge Cases, Validation, Error Handling & Failure Scenarios | 0 | 1 | 5 | 7 | **13** |
| 14 | Testing Coverage, Reliability & Deployment Readiness | 0 | 2 | 2 | 1 | **5** |
| 15 | Redundant Code, Technical Debt, Dependencies & Outdated Practices | 0 | 0 | 1 | 3 | **4** |
| 16 | Additional Issues & Improvement Opportunities | 0 | 0 | 1 | 1 | **2** |
| | **Total** | **0** | **28** | **55** | **44** | **127** |

### Breakdown by Verification Status

| Status Classification | Count | Meaning |
|---|---:|---|
| **Confirmed Bug** | 82 | Defect directly proven from inspected source code or command output. |
| **Confirmed Vulnerability** | 6 | Directly exploitable or defense-in-depth security flaw verified in code. |
| **Architectural Weakness** | 18 | Structural design/boundary flaw creating reliability, security, or scaling risk. |
| **Potential Risk** | 14 | Conditional hazard dependent on concurrency, deployment topology, or external inputs. |
| **Missing Feature** | 4 | Unimplemented capability evidenced by TODO stubs, workarounds, or tooling gaps. |
| **Enhancement** | 3 | Concrete security, developer-experience, or build-performance improvement opportunity. |
| **Total** | **127** | |

### Master Finding Index

| ID | Severity | Status | Section | Title |
|---|---|---|---|---|
| `AUD-001` | Medium | Confirmed Bug | 1. UI/UX | `EpisodePlayer` resets volume and mute state on every episode change |
| `AUD-002` | Medium | Confirmed Bug | 1. UI/UX | `ReaderHeader` receives `pageImageUrl={undefined}` in Long Strip mode |
| `AUD-003` | Medium | Confirmed Bug | 1. UI/UX | Signed-in local Display Name input has no visible effect when `user.display_name` is set |
| `AUD-004` | Low | Confirmed Bug | 1. UI/UX | `PagedViewer` spread `onReady` overwrites user's selected page within a 2-page spread |
| `AUD-005` | Low | Confirmed Bug | 1. UI/UX | `PagedViewer` retains `snap-mandatory` while zoomed, causing accidental page flips |
| `AUD-006` | Low | Confirmed Bug | 1. UI/UX | `LibraryListRow` fires optimistic success toast before `applyLibraryAction` settles |
| `AUD-007` | Low | Confirmed Bug | 1. UI/UX | Bookmarks page shows misleading empty state when active media-kind filter becomes empty |
| `AUD-008` | Low | Confirmed Bug | 1. UI/UX | `UpcomingPageClient` renders bare `Loading…` text instead of `RowListSkeleton` |
| `AUD-009` | Low | Confirmed Bug | 1. UI/UX | Concurrent engine update notifications overwrite each other via shared `tag` |
| `AUD-010` | High | Confirmed Bug | 2. Frontend | Revoked blob URLs retained by still-mounted `MangaPage` components in `enhance.ts` |
| `AUD-011` | High | Confirmed Bug | 2. Frontend | `EpisodePlayer.syncTextTracks` assumes 1:1 index mapping with `video.textTracks` |
| `AUD-012` | High | Confirmed Bug | 2. Frontend | `useEpisodeProgress` uses standard `fetch` on `pagehide`, losing watch progress |
| `AUD-013` | Medium | Confirmed Bug | 2. Frontend | `LocalReaderPage` "Retry page" button wipes `archive` and unmounts `PagedViewer` |
| `AUD-014` | Medium | Confirmed Bug | 2. Frontend | Stale `useCompatAudio` flag persists across stream/server switches in `EpisodePlayer` |
| `AUD-015` | Medium | Confirmed Bug | 2. Frontend | `selectedHlsLevel` and `selectedHlsAudioTrack` dropped during async `hls.js` load |
| `AUD-016` | Medium | Confirmed Bug | 2. Frontend | `askToDownloadModels` promise hangs permanently if `TranslationModelPrompt` unmounts |
| `AUD-017` | Medium | Confirmed Bug | 2. Frontend | Command Palette hardcodes `/manga/` route for all content kinds including anime |
| `AUD-018` | Medium | Confirmed Bug | 2. Frontend | Unreachable loading skeleton condition (`historyRows === undefined`) in `LibraryPageClient` |
| `AUD-019` | Medium | Confirmed Bug | 2. Frontend | Settings search `focusLabel` never cleared on manual tab switch |
| `AUD-020` | Medium | Confirmed Bug | 2. Frontend | Discover `view` state gets stuck on `'extensions'` when navigating to `/discover` |
| `AUD-021` | Low | Confirmed Bug | 2. Frontend | Local CBZ progress-bar seek does not persist reading position |
| `AUD-022` | Low | Confirmed Bug | 2. Frontend | `SplashIntro` exit timeout is never cleared on unmount |
| `AUD-023` | High | Confirmed Bug | 3. Backend | Puppeteer drops proxy authentication credentials (`407 Proxy Authentication Required`) |
| `AUD-024` | Medium | Confirmed Bug | 3. Backend | `captureUserAgent` mounted before `attachUser`, leaving `req.user` always undefined |
| `AUD-025` | Medium | Confirmed Bug | 3. Backend | `audioTranscode.service.ts` drops audio transcoding immediately when concurrency > 4 |
| `AUD-026` | Medium | Confirmed Bug | 3. Backend | Orphaned download scanner ignores episode media files and non-`Chapter_` folders |
| `AUD-027` | Medium | Confirmed Bug | 3. Backend | Sandbox fetch shim silently drops non-string request bodies (`URLSearchParams`, etc.) |
| `AUD-028` | Medium | Confirmed Bug | 3. Backend | `getHtmlCached` ignores anti-detection context on Axios while attributing proxy metrics |
| `AUD-029` | Medium | Confirmed Bug | 3. Backend | `ProxyManager.rotateOnDetection` cools wrong proxy & `fastestSelect` starves new proxies |
| `AUD-030` | Low | Confirmed Bug | 3. Backend | Case-sensitivity mismatch in downloaded page filename regex |
| `AUD-031` | Low | Confirmed Bug | 3. Backend | Playwright browser pool ignores `headless` option in pool key |
| `AUD-032` | Medium | Architectural Weakness | 4. Code Quality | ESLint disables `no-unused-vars` repo-wide, uses browser globals for Node, skips `.mjs` |
| `AUD-033` | Low | Architectural Weakness | 4. Code Quality | `REGISTRATION` and `TOKEN_ENCRYPTION_KEY` bypass centralized Zod env validation |
| `AUD-034` | Low | Confirmed Bug | 4. Code Quality | Inconsistent IPC response envelope (`{ ok: true }`) in `desktop:open-path` |
| `AUD-035` | Low | Architectural Weakness | 4. Code Quality | `applyContentSecurityPolicy` and `applyPermissionPolicy` re-registered per window |
| `AUD-036` | Low | Confirmed Bug | 4. Code Quality | 48 ESLint warnings (`react-refresh/only-export-components`, `@next/next/no-img-element`) |
| `AUD-037` | Low | Architectural Weakness | 4. Code Quality | Dynamic `new Function('s', 'return import(s)')` indirection in `axios.config.ts` |
| `AUD-038` | Low | Architectural Weakness | 4. Code Quality | Inconsistent workspace naming (`ProjektManga` vs `@projekt-manga/*`) |
| `AUD-039` | High | Confirmed Bug | 5. Architecture | Electron `will-redirect` blocks server-initiated tracker OAuth redirects |
| `AUD-040` | Medium | Architectural Weakness | 5. Architecture | Graceful server shutdown omits `prisma.$disconnect()` and worker/scheduler teardown |
| `AUD-041` | Medium | Potential Risk | 5. Architecture | `installNow()` bypasses clean quit for staged patches and skips `stopServers()` on full update |
| `AUD-042` | Medium | Confirmed Bug | 5. Architecture | `setStartupBackground` unconditionally destroys tray icon even when `closeToTray` is active |
| `AUD-043` | Medium | Potential Risk | 5. Architecture | `stopServers()` does not kill child process trees on macOS/Linux |
| `AUD-044` | Medium | Architectural Weakness | 5. Architecture | Main-process `uncaughtException` handler swallows fatal errors without recovery or exit |
| `AUD-045` | High | Potential Risk | 6. Database | Hot file copy of WAL-mode SQLite database during pre-migration backup |
| `AUD-046` | High | Potential Risk | 6. Database | No cross-process concurrency lock or checksum verification in `applyMigrations` |
| `AUD-047` | Medium | Architectural Weakness | 6. Database | Missing uniqueness constraint on `download` table allows duplicate chapter downloads |
| `AUD-048` | Medium | Potential Risk | 6. Database | `restore_job` stores full backup JSON permanently in SQLite with no pruning index/TTL |
| `AUD-049` | Medium | Architectural Weakness | 6. Database | Missing composite indexes for common `manga`, `history`, and `update_log` queries |
| `AUD-050` | Medium | Architectural Weakness | 6. Database | Partial unique indexes in migrations cannot be expressed in `schema.prisma` + stale doc |
| `AUD-051` | Low | Architectural Weakness | 6. Database | `user_chapter_state` lacks `edited_at` column for bookmark LWW sync |
| `AUD-052` | Medium | Confirmed Bug | 7. API & Integration | `spawnSandboxedSource` drops `options` (`firstOnly`) in `fetchEpisodeStreams` |
| `AUD-053` | Medium | Confirmed Bug | 7. API & Integration | `CHALLENGE_REQUIRED` error code stripped by sandbox `reviveCallError` |
| `AUD-054` | Medium | Confirmed Bug | 7. API & Integration | `apps/server/openapi.yaml` missing 7 live server endpoints |
| `AUD-055` | Low | Confirmed Bug | 7. API & Integration | Case-sensitive `Host` check and missing IPv6 loopback `[::1]` in `apps/web/src/proxy.ts` |
| `AUD-056` | High | Confirmed Vulnerability | 8. Security & Privacy | Unauthenticated `POST /api/cache/sync/:manga_id` allows forced fetches and disk writes |
| `AUD-057` | High | Architectural Weakness | 8. Security & Privacy | Unauthenticated anonymous write & cover-upload endpoints on hosted deployments |
| `AUD-058` | High | Confirmed Bug | 8. Security & Privacy | `DownloadPathPolicy.containsRealPath()` fails to verify containment within target `root` |
| `AUD-059` | High | Confirmed Vulnerability | 8. Security & Privacy | Missing `anonymousNeedsAdmin` guard on saved page translation write/delete routes |
| `AUD-060` | High | Confirmed Vulnerability | 8. Security & Privacy | Puppeteer unconditionally disables Chromium OS sandbox and site isolation |
| `AUD-061` | High | Confirmed Bug | 8. Security & Privacy | Puppeteer pooled `Browser` shares cookies across concurrent requests |
| `AUD-062` | High | Confirmed Bug | 8. Security & Privacy | Sandbox `keysFromUrls` race breaks concurrent calls & bypasses post-call child recycling |
| `AUD-063` | High | Confirmed Vulnerability | 8. Security & Privacy | DoH resolver endpoint is not checked against SSRF / DNS rebinding |
| `AUD-064` | High | Confirmed Bug | 8. Security & Privacy | Cross-profile data leak and unbounded module-level caches in `page-translation.ts` |
| `AUD-065` | High | Confirmed Bug | 8. Security & Privacy | Service Worker cache version mismatch (`v1` vs `v2`) leaks data across account switches |
| `AUD-066` | High | Confirmed Bug | 8. Security & Privacy | Passive session expiry/switch does not clear SW caches or `progress-outbox` |
| `AUD-067` | High | Confirmed Vulnerability | 8. Security & Privacy | Overly permissive Electron renderer CSP (`'unsafe-inline'`, `'unsafe-eval'`, wildcard `connect-src`) |
| `AUD-068` | Medium | Confirmed Bug | 8. Security & Privacy | Case-sensitive and missing `.localhost` subdomain checks in `ssrfGuard.ts` |
| `AUD-069` | Medium | Confirmed Vulnerability | 8. Security & Privacy | Symlink escape check in Suwayomi engine `unpack()` runs *after* `tar -xf` extraction |
| `AUD-070` | Low | Potential Risk | 8. Security & Privacy | Swagger UI and OpenAPI spec exposed publicly without auth or production gate |
| `AUD-071` | Low | Confirmed Bug | 8. Security & Privacy | `clearSessionCookie` omits security attributes matching `writeSessionCookie` |
| `AUD-072` | Low | Potential Risk | 8. Security & Privacy | `DownloadService.getDirectorySize()` follows symlinks via `fsp.stat()` |
| `AUD-073` | High | Potential Risk | 9. Performance | Unbounded concurrent 64 MiB buffering in `proxyMedia` compat mode before slot acquisition |
| `AUD-074` | High | Architectural Weakness | 9. Performance | Unbounded in-memory OCR/translation queue without queue cap or abort cancellation |
| `AUD-075` | High | Confirmed Bug | 9. Performance | Unbounded DOM and per-page `ResizeObserver` growth in `LongStripViewer` |
| `AUD-076` | High | Confirmed Bug | 9. Performance | History bulk clear fires N simultaneous HTTP requests, N timers, and N invalidations |
| `AUD-077` | Medium | Architectural Weakness | 9. Performance | Unbounded queue and missing `AbortSignal`/timeout handling in `HostLimiter` |
| `AUD-078` | Medium | Confirmed Bug | 9. Performance | Playwright `BrowserContext` leak when `applySession` or `newPage` throws |
| `AUD-079` | Medium | Confirmed Bug | 9. Performance | `enhance.ts` creates a new WebGL2 context and recompiles shaders per page |
| `AUD-080` | Medium | Confirmed Bug | 9. Performance | Infinite 150ms IPC polling loop and permanent hang in `useDesktopInitReady` |
| `AUD-081` | Medium | Confirmed Bug | 9. Performance | Service Worker `cacheCovers()` bypasses `MAX_ENTRIES` eviction and quota handling |
| `AUD-082` | Medium | Confirmed Bug | 9. Performance | Incremental patch SHA-256 verification runs synchronously twice per boot on main thread |
| `AUD-083` | Medium | Potential Risk | 9. Performance | Unbounded per-line length in desktop `log-buffer.ts` allows memory bloat and IPC stalls |
| `AUD-084` | Low | Architectural Weakness | 9. Performance | Unbounded `jsonCache` map in Suwayomi engine downloader |
| `AUD-085` | Low | Potential Risk | 9. Performance | Unbounded `sources` health map in `sourceHealth.service.ts` |
| `AUD-086` | Low | Confirmed Bug | 9. Performance | Unterminated Tesseract WASM worker retains 30–80+ MB RAM indefinitely in `page-ocr.ts` |
| `AUD-087` | High | Confirmed Bug | 10. Accessibility & Compat | Settings hash sync relies on Chromium-only `window.navigation` API |
| `AUD-088` | High | Confirmed Bug | 10. Accessibility & Compat | Disabled Settings `Field` rows only apply `pointer-events-none`, remaining keyboard-activatable |
| `AUD-089` | Medium | Confirmed Bug | 10. Accessibility & Compat | Hidden `PlayerControls` HUD remains keyboard-focusable without `inert` or focus-wake |
| `AUD-090` | Medium | Confirmed Bug | 10. Accessibility & Compat | History row remove button is invisible (`opacity-0`) on touch devices |
| `AUD-091` | Medium | Confirmed Bug | 10. Accessibility & Compat | Discover source filter input removes focus outline with no `focus-within` indicator |
| `AUD-092` | Medium | Confirmed Bug | 10. Accessibility & Compat | Custom sign-in/register `tablist` lacks roving `tabIndex`, arrows, and `aria-labelledby` |
| `AUD-093` | Medium | Confirmed Bug | 10. Accessibility & Compat | `SelectMenu` indicates active selection by color alone and uses `aria-current` on `menuitem` |
| `AUD-094` | Low | Confirmed Bug | 10. Accessibility & Compat | Missing skip-to-content link in `AppShell` and unlabeled `<nav>` in `FloatingNav` |
| `AUD-095` | Low | Confirmed Bug | 10. Accessibility & Compat | About resource links use ambiguous identical `"Open"` text without `aria-label` |
| `AUD-096` | Low | Confirmed Bug | 10. Accessibility & Compat | `UpcomingPageClient` calendar scroll ignores `prefers-reduced-motion` |
| `AUD-097` | Medium | Missing Feature | 11. Missing Features | Missing server-side bulk history deletion endpoint |
| `AUD-098` | Low | Missing Feature | 11. Missing Features | Incomplete internationalization (i18n): disabled "Interface language" stub |
| `AUD-099` | Low | Missing Feature | 11. Missing Features | Missing server-side profile update endpoint (`PATCH /api/auth/me`) |
| `AUD-100` | Low | Missing Feature | 11. Missing Features | No code coverage collection or threshold enforcement in Vitest or CI |
| `AUD-101` | Medium | Enhancement | 12. Enhancements | Redundant 5× rebuild of shared packages during `npm run typecheck` |
| `AUD-102` | Low | Enhancement | 12. Enhancements | `changePassword` does not rotate the active session token |
| `AUD-103` | Low | Enhancement | 12. Enhancements | Authentication rate limiting is IP-only with no per-email/account throttling |
| `AUD-104` | High | Confirmed Bug | 13. Error Handling | Unhandled rejection in `seedWhenServerIsUp` when local desktop SQLite cache fails |
| `AUD-105` | Medium | Confirmed Bug | 13. Error Handling | `decryptToken` omits segment count check, mishandles empty ciphertext, leaks 500s |
| `AUD-106` | Medium | Confirmed Bug | 13. Error Handling | SSE download event stream lacks `res.write` guards and leaks timers/listeners on shutdown |
| `AUD-107` | Medium | Confirmed Bug | 13. Error Handling | `Orchestrator.reportBan` drops async rotation promise & desynchronizes fingerprint |
| `AUD-108` | Medium | Confirmed Bug | 13. Error Handling | Premature window close in `openSourceBrowser` hangs `closed` and leaks session listeners |
| `AUD-109` | Medium | Confirmed Bug | 13. Error Handling | Service Worker `cache-assets` calls `new URL()` unguarded, aborting batch on bad URL |
| `AUD-110` | Low | Confirmed Bug | 13. Error Handling | Overly strict `!rel.startsWith('..')` checks reject valid filenames beginning with `..` |
| `AUD-111` | Low | Confirmed Bug | 13. Error Handling | `SessionManager.saveToStorage` concurrent writes race on shared PID-only `.tmp` file |
| `AUD-112` | Low | Confirmed Bug | 13. Error Handling | `childMemory.residentBytes` fails silently on non-English Windows locales |
| `AUD-113` | Low | Confirmed Bug | 13. Error Handling | `scripts/release-notes.mjs` crashes with unhandled `TypeError` when installer is absent |
| `AUD-114` | Low | Potential Risk | 13. Error Handling | `findFreePort()` has TOCTOU port-claim race condition on desktop server startup |
| `AUD-115` | Low | Confirmed Bug | 13. Error Handling | `ServerStatus` health re-check lacks `AbortController` and leaves button enabled |
| `AUD-116` | Low | Confirmed Bug | 13. Error Handling | `ExtensionsPanel` leaves `Remove` enabled while `busy` and uses non-destructive error toasts |
| `AUD-117` | High | Confirmed Bug | 14. Testing & Deployment | `release.yml` omits `ONNXRUNTIME_NODE_INSTALL: skip`, risking Linux build timeouts |
| `AUD-118` | High | Confirmed Bug | 14. Testing & Deployment | `release.yml` runs `--publish always` on manual `workflow_dispatch` non-tag runs |
| `AUD-119` | Medium | Architectural Weakness | 14. Testing & Deployment | Real-SQLite integration test coverage gaps across core server routes |
| `AUD-120` | Medium | Architectural Weakness | 14. Testing & Deployment | Missing frontend unit tests for Service Worker, Command Palette, and error boundaries |
| `AUD-121` | Low | Potential Risk | 14. Testing & Deployment | `stage-node-runtime.mjs` downloads Node runtime and `SHASUMS256.txt` without timeout or pinned hashes |
| `AUD-122` | Medium | Confirmed Bug | 15. Technical Debt | Obsolete `mariadb` production dependency and legacy `docker-compose.yml` in `apps/server` |
| `AUD-123` | Low | Potential Risk | 15. Technical Debt | Prisma CLI (`^7.9.1`) vs `@prisma/client` / `@prisma/adapter-libsql` (`^7.10.1`) skew |
| `AUD-124` | Low | Confirmed Bug | 15. Technical Debt | Unused `TriggerSyncBody` type import in `cache.controller.ts` |
| `AUD-125` | Low | Confirmed Bug | 15. Technical Debt | Dead `Button` import and unused `repositoryId` prop in `extensions-panel.tsx` |
| `AUD-126` | Medium | Architectural Weakness | 16. Additional Issues | Inline `<script dangerouslySetInnerHTML>` boot scripts block strict nonce-free CSP |
| `AUD-127` | Low | Potential Risk | 16. Additional Issues | Stale untracked workspace artifacts (`apps/extensions/coverage/`, root `debug.log`) |

---

## 1. UI/UX Inconsistencies and Usability Problems

### [AUD-001] `EpisodePlayer` Resets Volume and Mute State on Every Episode Change
- **Finding ID:** `AUD-001`
- **Title:** `EpisodePlayer` Resets Volume and Mute State on Every Episode Change
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/watch/[id]/client.tsx` (`WatchPageClient`, L917)
  - `apps/web/src/components/player/episode-player.tsx` (`EpisodePlayer`, L215–L216, L617–L654)
- **Description:** `WatchPageClient` keys `<EpisodePlayer>` on `${episode.id}-${playingOffline ? 'offline' : 'live'}` (`watch/[id]/client.tsx:L917`), forcing a full unmount and remount on every episode change (including Auto Next). Because `volume` (`useState(1)`) and `muted` (`useState(false)`) are ephemeral local state inside `EpisodePlayer`, every new episode resets audio back to 100% volume and unmuted.
- **Root Cause:** Volume and mute preferences are not persisted via `useProfilePreference` (unlike `playbackRate`, `aspectMode`, and `subtitleSize`) and are destroyed whenever the component key changes.
- **Impact:** Users watching anime at reduced volume or muted are abruptly blasted with 100% audio every time Auto Next advances or they pick another episode.
- **Recommended Solution:** Persist `volume` and `muted` via `useProfilePreference` in `WatchPageClient` (or inside `EpisodePlayer`) and apply both values to `video.current` on mount and `loadedmetadata`.
- **Implementation Considerations:** Clamp persisted volume to `[0, 1]` and ensure browser autoplay policies are respected when `muted` is `false`.

---

### [AUD-002] `ReaderHeader` Receives `pageImageUrl={undefined}` in Long Strip Mode
- **Finding ID:** `AUD-002`
- **Title:** `ReaderHeader` Receives `pageImageUrl={undefined}` in Long Strip Mode, Disabling Page Actions
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/reader/[id]/client.tsx` (`ReaderPageClient`, L242–L247, L622)
- **Description:** `useChapterPages` is disabled when `effectiveLayout === 'Long strip'` (`client.tsx:L245`), so `pageUrls` is always `[]` in Long Strip mode. `ReaderHeader` receives `pageImageUrl={pageUrls[page - 1]}` (`L622`), which always evaluates to `undefined`.
- **Root Cause:** `LongStripViewer` manages its own `pagesByChapter` state internally and never surfaces the active visible page's URL back to `ReaderPageClient`.
- **Impact:** Header page actions that rely on `pageImageUrl` (saving the image, copying the image, setting as cover, or triggering header-level current-page translation) are disabled or unavailable in Long Strip mode.
- **Recommended Solution:** Expose the visible page's URL from `LongStripViewer` via `onPositionChange` (or a dedicated lightweight callback/ref) so `ReaderPageClient` passes an accurate `pageImageUrl` to `ReaderHeader` across all reader layouts.
- **Implementation Considerations:** Emit URL updates only when the visible page index changes to avoid redundant header re-renders during continuous scrolling.

---

### [AUD-003] Signed-In Local Display Name Input Has No Visible Effect When Server `user.display_name` Is Set
- **Finding ID:** `AUD-003`
- **Title:** Signed-In Local Display Name Input Has No Visible Effect When Server `user.display_name` Is Set
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/components/settings/account-panel.tsx` (`SignedInAccount`, L342–L349; `AccountPanel`, L376)
- **Description:** `AccountPanel` resolves the displayed profile name as `const resolvedName = user?.display_name || displayName.trim() || 'Reader';` (`L376`), giving `user.display_name` precedence over the local `displayName` setting. Immediately below that header, `SignedInAccount` renders an editable `<TextInput settingKey="displayName" />` (`L342–L349`). When `user.display_name` is non-empty, editing the input never changes the profile card directly above it.
- **Root Cause:** Precedence mismatch between `AccountPanel`'s display logic and the editable local-only `displayName` input (compounded by the absence of a server-side `PATCH /api/auth/me` endpoint — see `AUD-099`).
- **Impact:** Signed-in users who edit their Display Name see zero visual change, making the setting appear broken.
- **Recommended Solution:** Either prioritize `displayName.trim() || user?.display_name || 'Reader'` if a device-local override is intended, or disable/hide the input when `user.display_name` is set until server-side profile editing (`AUD-099`) ships.
- **Implementation Considerations:** Align the field hint copy (`"Stored on this device only"`) with the chosen precedence rule.

---

### [AUD-004] `PagedViewer` Spread `onReady` Overwrites User's Selected Page Within a 2-Page Spread
- **Finding ID:** `AUD-004`
- **Title:** `PagedViewer` Spread `onReady` Overwrites User's Selected Page Within a 2-Page Spread
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/reader/paged-viewer.tsx` (`PagedViewer`, L179–L193, L512–L526)
- **Description:** Inside `MangaPage`'s `onReady` callback (`paged-viewer.tsx:L525`), once all pages of the visible 2-page spread finish loading, `PagedViewer` unconditionally calls `onPositionChange(visible[visible.length - 1])`. This contradicts the `IntersectionObserver` handler at `L179–L192` (`const shown = unit.includes(page) ? page : unit[0]`), which intentionally preserves the user's chosen page within a spread unless it is the final spread.
- **Root Cause:** Inconsistent spread-page resolution logic duplicated between `IntersectionObserver` and `onReady`.
- **Impact:** Jumping directly to page 4 of a `[4, 5]` spread causes the page indicator and saved reading progress to jump unexpectedly to page 5 once images finish decoding.
- **Recommended Solution:** Reuse the same helper logic in `onReady` (`idx === units.length - 1 ? visible[visible.length - 1] : (visible.includes(page) ? page : visible[0])`) so both code paths agree.
- **Implementation Considerations:** Extract a pure `resolveSpreadPage(unit, currentPage, isLastUnit)` helper and cover it with a unit test.

---

### [AUD-005] `PagedViewer` Retains `snap-mandatory` While Zoomed, Causing Accidental Page Flips During Pan
- **Finding ID:** `AUD-005`
- **Title:** `PagedViewer` Retains `snap-mandatory` While Zoomed, Causing Accidental Page Flips During Pan
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/reader/paged-viewer.tsx` (`PagedViewer`, L448)
- **Description:** Even when the reader is zoomed in (`zoom !== 1`), the horizontal scroll container keeps `snap-x snap-mandatory overflow-x-auto` (`paged-viewer.tsx:L448`).
- **Root Cause:** Scroll-snap classes are applied unconditionally regardless of zoom state.
- **Impact:** Horizontal touch or trackpad pan gestures while inspecting a zoomed page can trigger CSS scroll snapping and abruptly flip to the adjacent page.
- **Recommended Solution:** Conditionally disable `snap-x snap-mandatory` (e.g., switch to `overflow-hidden` or omit snap classes) whenever `zoom !== 1`.
- **Implementation Considerations:** Verify that resetting `zoom` back to `1` restores `overflow-x-auto snap-x snap-mandatory` without shifting the active page unit.

---

### [AUD-006] `LibraryListRow` Fires Optimistic Success Toast Before `applyLibraryAction` Settles
- **Finding ID:** `AUD-006`
- **Title:** `LibraryListRow` Fires Optimistic Success Toast Before `applyLibraryAction` Settles
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/library/library-list-row.tsx` (`LibraryListRow`, L169, L179–L203)
- **Description:** Selecting a shelf or clicking "Clear shelf" invokes the async `applyLibraryAction(...)` and immediately calls `toast({ description: `${manga.title} moved to ${f.label}` })` synchronously without awaiting the action. If the server mutation fails, the user receives both the optimistic success toast and the `"Couldn't move this title — it's been restored."` failure toast. Additionally, the shelf `DropdownMenuTrigger` (`L169`) lacks an `aria-label="Shelf"` (unlike the Categories trigger on `L210`).
- **Root Cause:** Toast invocation was placed outside the async promise resolution path.
- **Impact:** Contradictory user feedback whenever a shelf update fails offline or due to server errors.
- **Recommended Solution:** Pass the success message into `applyLibraryAction` or show the success toast inside `.then()` only when the mutation resolves cleanly, and add `aria-label="Shelf"` to the trigger button.
- **Implementation Considerations:** Keep optimistic row UI updates responsive while gating the confirmation toast on actual completion (or dismiss the first toast on failure).

---

### [AUD-007] Bookmarks Page Shows Misleading "Nothing bookmarked yet" Empty State When Active Media-Kind Filter Becomes Empty
- **Finding ID:** `AUD-007`
- **Title:** Bookmarks Page Shows Misleading Empty State When Active Media-Kind Filter Becomes Empty
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/app/bookmarks/client.tsx` (`BookmarksPageClient`, L48, L128–L136)
- **Description:** When `allBookmarked.length > 0` and a specific `kindFilter` tab is active, unbookmarking the last item of that kind causes `manga.length === 0` to render `"Nothing bookmarked yet — tap the bookmark icon on any title to save it here."`, even though bookmarks of other content kinds still exist. Separately, `L48` performs linear `.find()` scans over `library` per bookmark ($O(B \times L)$).
- **Root Cause:** Empty-state check evaluates `manga.length === 0` without checking `allBookmarked.length === 0` or clamping `kindFilter` to `'all'` when the filtered kind no longer exists in `presentKinds`.
- **Impact:** Misleading copy implying all bookmarks were deleted.
- **Recommended Solution:** Clamp `effectiveKind` to `'all'` whenever `!presentKinds.includes(kindFilter)` (`const effectiveKind = showKindTabs && (kindFilter === 'all' || presentKinds.includes(kindFilter)) ? kindFilter : 'all'`), and index `library` in a `Map` to eliminate repeated `.find()` lookups.
- **Implementation Considerations:** None.

---

### [AUD-008] `UpcomingPageClient` Renders Bare `Loading…` Text Instead of `RowListSkeleton`
- **Finding ID:** `AUD-008`
- **Title:** `UpcomingPageClient` Renders Bare `Loading…` Text Instead of `RowListSkeleton`
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/app/upcoming/client.tsx` (`UpcomingPageClient`, L92–L96)
- **Description:** While loading upcoming releases, `UpcomingPageClient` renders a bare `<p role="status">Loading…</p>` instead of a structured skeleton (`RowListSkeleton`), inconsistent with `DownloadsPageClient`, `BookmarksPageClient`, and `HistoryPageClient`.
- **Root Cause:** Minimal placeholder left in place when other collection pages were upgraded to skeleton loaders.
- **Impact:** Visual layout jump and inconsistent loading experience across top-level navigation pages.
- **Recommended Solution:** Replace `<p role="status">Loading…</p>` with `<RowListSkeleton count={4} />` wrapped in an accessible loading container.
- **Implementation Considerations:** Preserve a screen-reader status announcement (`sr-only` or `aria-busy="true"`) alongside the visual skeleton.

---

### [AUD-009] Concurrent Engine Update Notifications Overwrite Each Other Due to Shared Notification Tag
- **Finding ID:** `AUD-009`
- **Title:** Concurrent Engine Update Notifications Overwrite Each Other Due to Shared `tag`
- **Status:** Confirmed Bug
- **Category:** UI/UX Inconsistencies and Usability Problems
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/automatic-engine-updates.tsx` (L132–L137, L167–L172)
- **Description:** Both the anime engine update effect (`L135`) and the manga (Suwayomi) engine update effect (`L170`) pass the identical `tag: 'engine-update'` to `showWindowNotification()`.
- **Root Cause:** A single generic notification `tag` string was reused across two independent update channels.
- **Impact:** When both the anime and manga engines have updates available simultaneously, the second OS notification silently replaces the first.
- **Recommended Solution:** Use distinct tags: `tag: 'anime-engine-update'` and `tag: 'manga-engine-update'`.
- **Implementation Considerations:** One-line change per notification effect.

---

## 2. Frontend Implementation, Components, and State Management

### [AUD-010] Revoked Blob URLs Retained by Still-Mounted `MangaPage` Components in `enhance.ts`
- **Finding ID:** `AUD-010`
- **Title:** Revoked Blob URLs Retained by Still-Mounted `MangaPage` Components in `enhance.ts`
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/lib/enhance.ts` (`enhancedPageUrl`, L15, L130–L150)
  - `apps/web/src/components/reader/manga-page.tsx` (`MangaPage`, L84, L256, L283–L285)
- **Description:** `enhancedPageUrl()` maintains a module-level FIFO cache capped at `CACHE_LIMIT = 40` (`enhance.ts:L15`). When the 41st page is enhanced, the oldest entry's blob URL is immediately revoked via `URL.revokeObjectURL(url)` (`L144–L148`). However, mounted `MangaPage` instances in `LongStripViewer` (which never unmounts prior chapters — see `AUD-075`) still retain that revoked blob URL in `enhancedSrc` state (`manga-page.tsx:L84, L256`). Additionally, failed `render()` calls returning `null` remain cached until evicted (`enhance.ts:L140–L143`), blocking retries.
- **Root Cause:** Blob URL eviction relies solely on FIFO cache length without reference counting active mounted consumers or notifying them of revocation.
- **Impact:** Scrolling back up past 40 enhanced pages in Long Strip mode (or browser bitmap eviction triggering a re-decode of `<img src="blob:...">`) causes images to fail with `ERR_FILE_NOT_FOUND` and enter `onError`.
- **Recommended Solution:** Reference-count active `enhancedSrc` leases (only revoking a blob URL once it is both evicted from cache and has zero mounted consumers) or emit eviction notifications so `MangaPage` falls back to `imageUrl`. Evict `null` failures immediately so transient WebGL errors can retry.
- **Implementation Considerations:** Coordinates directly with `LongStripViewer` virtualization (`AUD-075`) and WebGL context pooling (`AUD-079`).

---

### [AUD-011] `EpisodePlayer.syncTextTracks` Assumes 1:1 Index Mapping With `video.textTracks`
- **Finding ID:** `AUD-011`
- **Title:** `EpisodePlayer.syncTextTracks` Assumes 1:1 Index Mapping With `video.textTracks`, Breaking Subtitles on Streams With Embedded Tracks
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/components/player/episode-player.tsx` (`syncTextTracks`, L441–L458, L1288–L1298)
- **Description:** `syncTextTracks` iterates numerically over `element.textTracks` by index `i` and maps `element.textTracks[i]` directly to `subtitles[i]` (`episode-player.tsx:L444–L451`). Whenever an HLS stream includes in-band WebVTT or CEA-608/708 caption tracks, `hls.js` inserts them into `element.textTracks`, shifting the DOM `TextTrackList` indices relative to the external `subtitles` prop array.
- **Root Cause:** Positional index pairing instead of matching DOM `<track>` elements to their `TextTrack` handles.
- **Impact:** Selecting a subtitle language can enable the wrong language, fail to turn off embedded tracks, or silently disable the user's chosen subtitle track.
- **Recommended Solution:** Query `element.querySelectorAll('track')`, match `trackEl.getAttribute('src') === activeSubtitleUrl` to enable `trackEl.track.mode = 'showing'`, and explicitly set `mode = 'disabled'` on all non-matching tracks in `element.textTracks`.
- **Implementation Considerations:** Ensure `applySubtitleDelayToCues` still binds to the matched `TextTrack` once its cue list populates.

---

### [AUD-012] `useEpisodeProgress` Uses Standard `fetch` on `pagehide`, Losing Watch Progress on Tab Close
- **Finding ID:** `AUD-012`
- **Title:** `useEpisodeProgress` Uses Standard `fetch` on `pagehide`/`visibilitychange`, Losing Watch Progress on Tab Close
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/components/player/use-episode-progress.ts` (`useEpisodeProgress`, L32–L34, L42–L68, L97–L108)
- **Description:** On `visibilitychange` (`hidden`) and `pagehide`, `useEpisodeProgress` invokes `flush()`, which executes standard `fetch()` calls (`saveEpisodePosition` and `addHistory`) without `navigator.sendBeacon()` or `keepalive: true`. Unlike the manga reader (`use-reader-progress.ts:L124–L141`), which uses `queueReaderProgressBeacons`, closing the browser tab or Electron window cancels in-flight episode progress saves.
- **Root Cause:** Explicit shortcut noted in `use-episode-progress.ts:L32–L34`: beacon transport was never wired for episode playback progress.
- **Impact:** Users closing the tab or app mid-episode lose up to 10 seconds (`EPISODE_SAVE_INTERVAL_MS`) of playback position and watch history.
- **Recommended Solution:** Pass `useBeacon = true` from `visibilitychange` and `pagehide` handlers and dispatch `saveEpisodePosition` and `addHistory` via `navigator.sendBeacon()` (or `fetch(..., { keepalive: true })`) when online and outside local-first sync mode, mirroring `use-reader-progress.ts`.
- **Implementation Considerations:** Verify same-origin credentials/cookies on beacon endpoints and fall back to the offline progress outbox if `sendBeacon` returns `false`.

---

### [AUD-013] `LocalReaderPage` "Retry page" Button Wipes `archive` State and Unmounts `PagedViewer`
- **Finding ID:** `AUD-013`
- **Title:** `LocalReaderPage` "Retry page" Button Wipes `archive` and Unmounts `PagedViewer`
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/local-reader/[id]/page.tsx` (`LocalReaderPage`, L60–L87, L134, L142, L223–L226)
- **Description:** When a single local CBZ page fails to decode, the error alert promises `"Page X could not be loaded. Retry keeps your place."` (`L134`) and renders a "Retry page" button that increments `retry` (`L223–L226`). However, `retry` is also a dependency of the archive-loading `useEffect` (`L87`), which immediately runs `setArchive(null); setUrls([]);` (`L61–L62`), unmounting `PagedViewer` and re-opening the entire archive.
- **Root Cause:** A single `retry` counter state was reused for both archive initialization (`L87`) and per-page image decoding (`L142`).
- **Impact:** Clicking "Retry page" flashes the full-screen `"Opening local comic…"` spinner, unmounts the viewer, and drops previously decoded blob URLs in `urls` (leaving `activeUrls.current` unrevoked until the next effect cycle).
- **Recommended Solution:** Split `retry` into `archiveRetry` (for archive-load failures at `L150`) and `pageRetry` (for the in-reader "Retry page" button at `L225` and page-load effect at `L142`).
- **Implementation Considerations:** Minimal, isolated two-state refactor.

---

### [AUD-014] Stale `useCompatAudio` Flag Persists Across Stream Switches in `EpisodePlayer`
- **Finding ID:** `AUD-014`
- **Title:** Stale `useCompatAudio` Flag Persists Across Stream/Server Switches in `EpisodePlayer`
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/components/player/episode-player.tsx` (`EpisodePlayer`, L229, L842–L843, L998–L1002, L1076)
- **Description:** When an HLS stream triggers `BUFFER_ADD_CODEC_ERROR` on audio, `EpisodePlayer` sets `useCompatAudio` to `true` (`L1002`) so requests append `?audio=compat` for server-side FFmpeg transcoding. `useCompatAudio` is never reset when the user switches to a different server/stream (`streamUrl` changes).
- **Root Cause:** `useCompatAudio` is stored as a monotonic boolean state with no reset tied to `streamUrl`.
- **Impact:** A single server with an incompatible audio codec forces every other server selected for that episode through unnecessary server-side transcoding, adding latency and server load (`AUD-025`, `AUD-073`).
- **Recommended Solution:** Replace the boolean `useCompatAudio` with `compatAudioUrl: string | null` (activating compat mode only when `compatAudioUrl === streamUrl`) or store a `Set<string>` of URLs requiring compat transcoding.
- **Implementation Considerations:** Using `compatAudioUrl === streamUrl` avoids a double HLS reload during stream switches.

---

### [AUD-015] `selectedHlsLevel` and `selectedHlsAudioTrack` Dropped During Async `hls.js` Load
- **Finding ID:** `AUD-015`
- **Title:** `selectedHlsLevel` and `selectedHlsAudioTrack` Dropped During Async `hls.js` Import
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/components/player/episode-player.tsx` (`EpisodePlayer`, L480–L490, L889, L908–L946)
- **Description:** The `useEffect` hooks syncing `selectedHlsLevel` (`L480–L484`) and `selectedHlsAudioTrack` (`L486–L490`) into `hlsRef.current` return early while `hlsRef.current` is `null`. Because `hls.js` is loaded asynchronously (`import('hls.js')` at `L889`), any prop value set prior to instantiation is silently ignored and never re-applied inside `MANIFEST_PARSED` (`L943–L946`).
- **Root Cause:** `MANIFEST_PARSED` publishes available levels/tracks outward without applying the latest requested level/audio track props.
- **Impact:** Persisted or programmatic video quality and audio track selections applied during startup are dropped until the user manually re-selects them.
- **Recommended Solution:** Track the latest `selectedHlsLevel` and `selectedHlsAudioTrack` in refs and apply them inside `MANIFEST_PARSED` when valid (`>= 0` and within array bounds).
- **Implementation Considerations:** Guard against stale indices exceeding `hls.levels.length` or `hls.audioTracks.length` on new streams.

---

### [AUD-016] `askToDownloadModels` Promise Hangs Permanently if `TranslationModelPrompt` Unmounts
- **Finding ID:** `AUD-016`
- **Title:** `askToDownloadModels` Promise Hangs Permanently if `TranslationModelPrompt` Unmounts
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/lib/page-translation.ts` (`subscribePrompt`, `answerModelPrompt`, `askToDownloadModels`, L249–L291)
- **Description:** When `askToDownloadModels()` runs while `TranslationModelPrompt` is mounted (`promptHosts > 0`), it stores a `pendingAnswer` promise that only resolves via `answerModelPrompt()`. If the user navigates away from the reader before answering the dialog, `subscribePrompt`'s cleanup decrements `promptHosts` to `0` (`L254`) without resolving `answerPrompt`.
- **Root Cause:** Unmounting the last prompt host omits cancellation of any in-flight `pendingAnswer` / `answerPrompt`.
- **Impact:** `translatePage()` stays permanently stuck in `{ status: 'working' }`, and all subsequent translation attempts await the orphaned promise indefinitely until a full page reload.
- **Recommended Solution:** In `subscribePrompt`'s cleanup (`L252–L255`), when `promptHosts === 0` and `answerPrompt` is active, resolve `answerPrompt(false)` and reset `modelPrompt`, `answerPrompt`, and `pendingAnswer`.
- **Implementation Considerations:** Do not set `declined = true` on unmount cancellation so the prompt can still appear if the user returns to the reader later.

---

### [AUD-017] Command Palette Hardcodes `/manga/` Route for All Content Kinds Including Anime
- **Finding ID:** `AUD-017`
- **Title:** Command Palette Hardcodes `/manga/` Route for All Content Kinds Including Anime
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/components/command-palette-dialog.tsx` (L99–L101, L139)
- **Description:** `CommandPaletteDialog` lists all entries from `useMangaLibrary()` (which contains both manga and anime `ContentKind` items) and renders per-kind icons via `metaOf(title)`. However, both `"Random library title"` (`L100`) and each library item's `onSelect` (`L139`) hardcode `router.push(`/manga/${encodeURIComponent(title.id)}`)` instead of calling `titleHref(title)` (as `FloatingNav` does at `floating-nav.tsx:L202`).
- **Root Cause:** Multi-kind routing helper `titleHref` from `@/lib/content-kinds` was not adopted in `CommandPaletteDialog` when anime support was added.
- **Impact:** Selecting an anime title from the Command Palette or rolling an anime via "Random library title" routes to `/manga/<id>` instead of `/anime/<id>`, landing on a broken route or 404.
- **Recommended Solution:** Import `titleHref` from `@/lib/content-kinds` and replace both hardcoded `/manga/...` paths with `router.push(titleHref(pick))` and `router.push(titleHref(title))`.
- **Implementation Considerations:** Add a regression test in a new Command Palette test suite (`AUD-120`).

---

### [AUD-018] Unreachable Loading Skeleton Condition (`historyRows === undefined`) in `LibraryPageClient`
- **Finding ID:** `AUD-018`
- **Title:** Unreachable Loading Skeleton Condition (`historyRows === undefined`) for Continue Reading Hero in `LibraryPageClient`
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/client.tsx` (`history` memo L122–L132, Continue Reading render L406–L414)
- **Description:** The `history` memo (aliased as `historyRows` on `L132`) is typed as `HistoryEntry[] | null` and returns `null` while `sessionLoading` is true or `!rawHistory`. At `L409`, the Continue Reading skeleton guard checks `loading || (mangaLibrary.length > 0 && historyRows === undefined)`. Because `historyRows` is never `undefined`, the right-hand condition is dead code and always evaluates to `false`.
- **Root Cause:** Type/sentinel mismatch between `null` returned by the memo (`L123`, `L125`) and `undefined` checked in JSX (`L409`).
- **Impact:** When the library renders immediately from local/offline cache while reading history is still fetching, the Continue Reading hero collapses to zero height and causes Cumulative Layout Shift (CLS) when history resolves instead of rendering the intended `h-48`/`h-52` skeleton.
- **Recommended Solution:** Change `historyRows === undefined` to `historyRows === null` at `apps/web/src/app/client.tsx:L409`.
- **Implementation Considerations:** `L124` already resolves failed history queries to `[]` (not `null`), so network errors will not leave the skeleton stuck.

---

### [AUD-019] Settings Search `focusLabel` Is Never Cleared on Manual Tab Switch
- **Finding ID:** `AUD-019`
- **Title:** Settings Search `focusLabel` Never Cleared on Manual Tab Switch, Triggering Stale `MutationObserver` and False Status Banner
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/settings/client.tsx` (`SettingsPageClient`, L51–L99, L128–L133)
- **Description:** After jumping to a setting via `projekt-manga:setting` (which sets `focusLabel`), calling `select(id)` (`L128–L133`) updates `active` without clearing `focusLabel` or `focusMessage`. Because the `useEffect` at `L51` depends on `[active, focusLabel, focusRequest]`, clicking any other settings tab re-runs the search effect for the previous `focusLabel`, spawns a 5-second `MutationObserver`, and announces `"Opened <newTab>. <oldFocusLabel> is not available for this session."` Additionally, `focus()` mutates `target.tabIndex = -1` directly on a React-owned DOM node without cleanup.
- **Root Cause:** `select(id)` and hash-change handlers fail to reset `focusLabel` and `focusMessage`.
- **Impact:** Spurious error/status announcements in `role="status"` whenever a user navigates between settings tabs after using settings search.
- **Recommended Solution:** Reset `setFocusLabel(null)` and `setFocusMessage('')` inside `select(id)` and on external hash changes, and clear `focusLabel` once focus succeeds (while keeping `focusMessage` until tab change).
- **Implementation Considerations:** Ensure the announcement in `role="status"` remains readable until the user navigates away.

---

### [AUD-020] Discover `view` State Gets Stuck on `'extensions'` When Navigating to `/discover` Without Query Params
- **Finding ID:** `AUD-020`
- **Title:** Discover `view` State Gets Stuck on `'extensions'` When Navigating to `/discover` Without Query Params
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/discover/client.tsx` (`DiscoverPageClient`, L668–L673)
- **Description:** The URL-sync `useEffect` only updates `view` when `urlView` or `urlTab` is explicitly `'extensions'`, `'browse'`, or `'installed'`. Navigating from `/discover?kind=manga&view=extensions` to bare `/discover` (where both params are `null`) executes neither branch, leaving `view` stuck on `'extensions'`.
- **Root Cause:** Missing `else setView('browse')` branch in the query-parameter sync effect.
- **Impact:** Clicking "Discover" in the primary navigation bar while on the Extensions tab fails to return the user to the Installed Sources browse view.
- **Recommended Solution:** Simplify the effect to `setView(parseView(params));` (or add `else setView('browse')`).
- **Implementation Considerations:** `changeView('extensions')` already writes `view=extensions` to the URL (`L700`), so `parseView(params)` remains authoritative.

---

### [AUD-021] Local CBZ Progress-Bar Seek Does Not Persist Reading Position
- **Finding ID:** `AUD-021`
- **Title:** Local CBZ Progress-Bar Seek Does Not Persist Reading Position
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/app/local-reader/[id]/page.tsx` (`LocalReaderPage`, L182, L246–L250, L269)
- **Description:** `<ReaderProgressBar onSeek={seek} />` (`L269`) invokes `seek` (`setPage(...)`), which does not call `savePage(next)` — unlike `PagedViewer`'s `onPositionChange` handler (`L249`).
- **Root Cause:** Persistence logic was wired only to `PagedViewer.onPositionChange` and omitted from `ReaderProgressBar.onSeek`.
- **Impact:** Local CBZ readers who scrub the progress bar and exit without turning another page lose their saved position.
- **Recommended Solution:** Persist the target page inside `seek` (guarded by `!isAppIncognito()`) so both page turns and progress-bar seeks save position consistently.
- **Implementation Considerations:** None.

---

### [AUD-022] `SplashIntro` Exit Timeout Is Never Cleared on Unmount
- **Finding ID:** `AUD-022`
- **Title:** `SplashIntro` Exit Timeout Is Never Cleared on Unmount
- **Status:** Confirmed Bug
- **Category:** Frontend Implementation, Components, and State Management
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/splash-intro.tsx` (`SplashIntro`, L18–L27)
- **Description:** `leave.current` schedules a `setTimeout(..., OUT_MS)` (`L23–L26`) for the 380ms splash exit transition, but the timer ID is never stored or cleared in a cleanup `useEffect`.
- **Root Cause:** Unmanaged timer ref with no unmount teardown.
- **Impact:** Minor risk of post-unmount callback execution during fast navigation or hot reload.
- **Recommended Solution:** Store the timer handle in a ref and call `clearTimeout` in a cleanup `useEffect`.
- **Implementation Considerations:** None.

---

## 3. Backend Logic, Services, and Business Rules

### [AUD-023] Puppeteer Drops Proxy Authentication Credentials, Breaking Authenticated Proxies With HTTP 407
- **Finding ID:** `AUD-023`
- **Title:** Puppeteer Drops Proxy Authentication Credentials, Breaking Authenticated Proxies With HTTP 407
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/extensions/config/puppeteer.config.ts` (`buildLaunchArgs`, L46–L53; `fetchHtmlWithPuppeteer`, L173–L241)
- **Description:** `buildLaunchArgs()` strips `proxyUrl.username` and `proxyUrl.password` when constructing `--proxy-server=${proxyUrl.protocol}//${proxyUrl.host}`, and `fetchHtmlWithPuppeteer()` never calls `page.authenticate({ username, password })`.
- **Root Cause:** Chromium's `--proxy-server` CLI flag does not accept embedded credentials; unlike `playwright.config.ts:L85–L89` (which forwards `username`/`password` via `launchOptions.proxy`), Puppeteer requires explicit `page.authenticate()`.
- **Impact:** Every authenticated HTTP/SOCKS proxy configured in `ProxyManager` fails with HTTP `407 Proxy Authentication Required` on Puppeteer fallback scrapes.
- **Recommended Solution:** Parse `proxy.url` inside `fetchHtmlWithPuppeteer()` and call `await page.authenticate({ username: decodeURIComponent(proxyUrl.username), password: decodeURIComponent(proxyUrl.password) })` before `page.goto()` whenever credentials are present.
- **Implementation Considerations:** Guard malformed proxy URL parsing identically to `buildLaunchArgs()`, and pair with incognito context isolation (`AUD-061`).

---

### [AUD-024] `captureUserAgent` Mounted Before `attachUser`, Making `req.user` Always Undefined
- **Finding ID:** `AUD-024`
- **Title:** `captureUserAgent` Mounted Before `attachUser` in `app.ts`, Leaving `req.user` Always Undefined
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/app.ts` (L92–L93)
  - `apps/server/src/middleware/userAgent.middleware.ts` (`captureUserAgent`, L8–L18)
- **Description:** `app.ts` registers `captureUserAgent` on `L92` immediately *before* `attachUser` on `L93`. Inside `captureUserAgent`, `L13` checks `(req.user || loopback)` to decide whether to update the server's outbound browser User-Agent.
- **Root Cause:** Middleware ordering mistake in `app.ts`.
- **Impact:** Authenticated remote users' `User-Agent` headers are never captured; on hosted deployments without local loopback traffic, outbound scraper requests retain a stale default User-Agent.
- **Recommended Solution:** Swap lines 92 and 93 in `apps/server/src/app.ts` so `attachUser` executes before `captureUserAgent`.
- **Implementation Considerations:** Add a unit/integration test confirming that an authenticated non-loopback request updates `getServerUserAgent()`.

---

### [AUD-025] `audioTranscode.service.ts` Drops Audio Transcoding Immediately Under Concurrency > 4
- **Finding ID:** `AUD-025`
- **Title:** `audioTranscode.service.ts` Drops Audio Transcoding Immediately When Concurrency Exceeds 4 Instead of Queuing
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/services/audioTranscode.service.ts` (`tryAcquireTranscodeSlot`, `transcodeTsSegmentAudioToMp3`, `transcodeAudioSegmentToMp3`, `transcodeStreamAudioToMp4Opus`, L70–L81, L101, L216, L322)
- **Description:** When `activeTranscodes >= MAX_CONCURRENT_TRANSCODES` (4), `tryAcquireTranscodeSlot()` immediately returns `false`, causing all three transcode functions to return `null` without waiting. `mediaProxy.controller.ts:L470–L473` then falls back to serving the raw untranscoded segment.
- **Root Cause:** Non-blocking slot check instead of a bounded async semaphore wait queue.
- **Impact:** HLS players (`hls.js`) routinely prefetch multiple video/audio segments in parallel, and multi-tab or multi-user playback easily exceeds 4 concurrent segments. Overflow requests fall back to raw AAC segments that play silently (no audio) on Electron builds lacking proprietary AAC codecs.
- **Recommended Solution:** Replace `tryAcquireTranscodeSlot()` with a bounded async semaphore queue supporting `AbortSignal` and a wait timeout (returning `503` if the wait queue itself is full) — coordinated with the compat-mode memory cap in `AUD-073`.
- **Implementation Considerations:** Remove aborted waiters immediately on client disconnect/seek so stale segments do not consume transcode slots.

---

### [AUD-026] Orphaned Download Scanner Ignores Episode Media Files and Non-`Chapter_` Folders
- **Finding ID:** `AUD-026`
- **Title:** Orphaned Download Scanner Ignores Episode Media Files and Non-`Chapter_` Folders
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/utils/downloadOrphans.ts` (`listOrphanedDownloadFolders`, L6, L72, L91–L101)
- **Description:** `listOrphanedDownloadFolders()` only scans subdirectories matching `/^Chapter_.+/` and only sums files matching `PAGE_FILE` (`/^page_\d+\.(?:jpg|png|gif|webp|avif)$/i`).
- **Root Cause:** The orphan scanner was written exclusively for manga page downloads and was never updated when anime episode downloads (`episode.mp4`, `playlist.m3u8`, `seg_*.ts`, `sub_*.vtt`, `media.json`) were introduced.
- **Impact:** Orphaned anime episode downloads either report `pageCount: 0, sizeBytes: 0` (hiding hundreds of megabytes of orphaned storage) or are skipped entirely if stored outside `Chapter_*` naming.
- **Recommended Solution:** Include episode media files (matching `SAFE_MEDIA_FILENAME_RE` and `media.json` from `episodeDownload.service.ts`) when calculating `sizeBytes` and file counts in `listOrphanedDownloadFolders()`.
- **Implementation Considerations:** Consider exposing a `fileCount` / `mediaType` field alongside `pageCount` so the admin cleanup UI displays accurate metrics for both manga and anime.

---

### [AUD-027] Sandbox Fetch Shim Silently Drops Non-String Request Bodies
- **Finding ID:** `AUD-027`
- **Title:** Sandbox Fetch Shim Silently Drops Non-String Request Bodies (`URLSearchParams`, Binary, `Request`)
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/extensions/sandbox/runner.ts` (`installFetchShim`, L110–L126)
- **Description:** `installFetchShim()` sets `const body = typeof init?.body === 'string' ? init.body : null;`. Passing a `URLSearchParams`, `Uint8Array`, `ArrayBuffer`, `Blob`, or a `Request` carrying a body silently discards the payload and sends `null`.
- **Root Cause:** Only `typeof init?.body === 'string'` is serialized across the IPC fetch bridge.
- **Impact:** Sandboxed extensions calling `fetch(url, { method: 'POST', body: new URLSearchParams(...) })` silently transmit empty POST bodies, causing opaque upstream API/search failures.
- **Recommended Solution:** Serialize `URLSearchParams` via `.toString()` (setting `Content-Type: application/x-www-form-urlencoded;charset=UTF-8` if absent), support `Uint8Array`/`ArrayBuffer` (or throw an explicit `TypeError` for unsupported stream/binary bodies instead of silently sending `null`).
- **Implementation Considerations:** Also inspect `input instanceof Request` when `init?.body` is omitted.

---

### [AUD-028] `getHtmlCached` Ignores Anti-Detection Context on Axios Requests While Reporting Proxy Metrics
- **Finding ID:** `AUD-028`
- **Title:** `getHtmlCached` Ignores Anti-Detection Context on Axios Requests While Attributing Latency to `context.proxy`
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/extensions/utils/scraper.ts` (`getHtmlCached`, L238–L260)
- **Description:** `getHtmlCached()` acquires an `AntiDetectionContext` (`context = await orchestrator.getContext()` on `L242`), then invokes `await api.get(path)` (`L249`) without forwarding `context.proxy`, `context.userAgentProfile`, or `context.session` cookies. On success (`L257`), it calls `orchestrator.reportSuccess(context, Date.now() - axiosStart)`, attributing the direct Axios latency to `context.proxy`.
- **Root Cause:** `context` was only passed into `fetchWithBrowserFallback()`, not into the primary Axios call.
- **Impact:** Proxy rotation and session/UA consistency are bypassed on the fast Axios path, while `ProxyManager`'s `'fastest'` strategy is poisoned with unproxied response-time measurements.
- **Recommended Solution:** Forward `context` headers/proxy into `api.get(path, ...)` (avoiding duplicate interceptor work in `config/axios.config.ts`) or only report proxy telemetry when the request actually traversed `context.proxy`.
- **Implementation Considerations:** Verify interaction with `axios.config.ts` interceptors (`_antiDetectionContext`) so cookies and UA headers are applied exactly once.

---

### [AUD-029] `ProxyManager.rotateOnDetection` Cools Down Wrong Proxy & `fastestSelect` Starves New Proxies
- **Finding ID:** `AUD-029`
- **Title:** `ProxyManager.rotateOnDetection` Cools Down Wrong Proxy Under Non-Round-Robin Strategies & `fastestSelect` Starves Unmeasured Proxies
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/extensions/features/ProxyManager.ts` (`roundRobinSelect`, `fastestSelect`, L115–L155; `rotateOnDetection`, `getCurrentProxy`, L223–L246)
- **Description:** (1) `rotateOnDetection()` calls `getCurrentProxy()`, which computes `(this.currentIndex - 1 + healthyProxies.length) % healthyProxies.length`. Because `this.currentIndex` is only mutated by `roundRobinSelect()`, under `'random'`, `'least-used'`, or `'fastest'` strategies `currentIndex` remains `0` and `rotateOnDetection()` always puts the last healthy proxy into cooldown instead of the proxy that triggered detection. (2) `fastestSelect()` (`L148`) skips proxies whose `averageResponseTime === 0`, starving newly added proxies once `proxies[0]` records a non-zero latency.
- **Root Cause:** Missing `lastSelectedProxyUrl` state across selection strategies, and treating `averageResponseTime === 0` (unmeasured) as ineligible.
- **Impact:** Banned proxies stay in rotation while healthy proxies are cooled down; newly added proxies are never exercised under `'fastest'`.
- **Recommended Solution:** Track `private lastSelectedProxyUrl: string | null = null` in `getNextProxy()` (and accept an explicit `failedProxyUrl?: string` parameter in `rotateOnDetection()`), and have `fastestSelect()` prioritize unmeasured proxies (`averageResponseTime === 0`) so they get initial latency samples.
- **Implementation Considerations:** Update `Orchestrator.emergencyRotate(context)` (`AUD-107`) to pass `context.proxy?.url` explicitly.

---

### [AUD-030] Case-Sensitivity Mismatch in Downloaded Page Filename Regex
- **Finding ID:** `AUD-030`
- **Title:** Case-Sensitivity Mismatch in Downloaded Page Filename Regex Between Existence Check and Listing
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/services/download.service.ts` (`hasExpectedDownloadedPages`, L871 vs `listDownloadedPageFiles`, L910)
- **Description:** `hasExpectedDownloadedPages()` matches page files case-insensitively (`/^page_(\d+)\.(?:jpg|png|gif|webp|avif)$/i`), whereas `listDownloadedPageFiles()` omits the `i` flag (`/^page_\d+\.(?:jpg|png|gif|webp|avif)$/`).
- **Root Cause:** Regex was duplicated across methods without the `i` flag on `L910`.
- **Impact:** Restored or manually imported chapter folders with uppercase extensions (e.g., `page_001.JPG`) pass `isChapterDownloaded()` checks but return 0 pages from `getDownloadedChapterPages()` and fail CBZ export.
- **Recommended Solution:** Export a single shared case-insensitive `PAGE_FILE_RE` constant and reuse it across `download.service.ts` and `downloadOrphans.ts`.
- **Implementation Considerations:** None.

---

### [AUD-031] Playwright Browser Pool Ignores `headless` Option in Pool Key
- **Finding ID:** `AUD-031`
- **Title:** Playwright Browser Pool Ignores `headless` Option in Pool Key
- **Status:** Confirmed Bug
- **Category:** Backend Logic, Services, and Business Rules
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/extensions/config/playwright.config.ts` (`getBrowserForProxy`, L52–L57)
- **Description:** `browserPool` is keyed solely by `proxy?.url || 'direct'`, ignoring the `headless` boolean argument.
- **Root Cause:** `headless` mode was omitted when composing the cache key.
- **Impact:** Requesting a headed browser (`headless: false`) when a headless browser is already pooled for the same proxy returns the headless instance instead.
- **Recommended Solution:** Key `browserPool` by `${proxy?.url || 'direct'}:${headless ? 'headless' : 'headed'}`.
- **Implementation Considerations:** None.

---

## 4. Code Quality, Readability, Maintainability, and Design Patterns

### [AUD-032] ESLint Disables `@typescript-eslint/no-unused-vars` Repo-Wide, Applies Browser Globals to Node Code, and Omits `.mjs`/`.js` Scripts
- **Finding ID:** `AUD-032`
- **Title:** ESLint Disables `@typescript-eslint/no-unused-vars` Repo-Wide, Applies Browser Globals to Node Code, and Omits `.js`/`.mjs` Scripts
- **Status:** Architectural Weakness
- **Category:** Code Quality, Readability, Maintainability, and Design Patterns
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `eslint.config.mjs` (L29–L47)
- **Description:** The root ESLint flat config sets `'@typescript-eslint/no-unused-vars': 'off'` globally across all `**/*.{ts,tsx}` files, attaches `globals: globals.browser` to the entire monorepo (including Node-only `apps/server/**` and `apps/extensions/**`), and does not lint `.js`/`.mjs` files (leaving all automation/build scripts in `scripts/*.mjs` and `apps/desktop/scripts/*.mjs` unlinted).
- **Root Cause:** A single flat-config block originally written for `apps/web` was extended across all workspaces without environment-specific overrides.
- **Impact:** Dead imports and unused variables (such as `AUD-124` and `AUD-125`) pass CI silently; accidental use of browser-only globals in server code goes uncaught; and release/build script bugs (such as `AUD-113`) escape lint analysis.
- **Recommended Solution:** Re-enable `@typescript-eslint/no-unused-vars` (configured with `argsIgnorePattern: '^_'` and `varsIgnorePattern: '^_'`), scope `globals.browser` strictly to `apps/web/**`, apply `globals.node` to `apps/server/**`, `apps/extensions/**`, `apps/desktop/src/main/**`, and `scripts/**/*.mjs`, and add `.js`/`.mjs` files to ESLint coverage.
- **Implementation Considerations:** Re-enabling `no-unused-vars` will surface existing dead symbols across the repo that should be cleaned up in a dedicated housekeeping PR.

---

### [AUD-033] `REGISTRATION` and `TOKEN_ENCRYPTION_KEY` Bypass Centralized Zod Env Validation
- **Finding ID:** `AUD-033`
- **Title:** `REGISTRATION` and `TOKEN_ENCRYPTION_KEY` Bypass Startup Zod Validation in `configs/env.ts`
- **Status:** Architectural Weakness
- **Category:** Code Quality, Readability, Maintainability, and Design Patterns
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/configs/env.ts` (`envSchema`, L10–L29)
  - `apps/server/src/services/auth.service.ts` (`registrationOpen`, L216)
  - `apps/server/src/utils/tokenCrypto.ts` (`getKey`, L17)
- **Description:** `REGISTRATION` and `TOKEN_ENCRYPTION_KEY` are read directly from `process.env` at runtime instead of being declared and validated inside `envSchema` in `configs/env.ts`.
- **Root Cause:** Incremental feature additions accessed `process.env` ad hoc rather than extending the centralized configuration schema.
- **Impact:** Operator typos (e.g., setting `REGISTRATION=false` instead of `REGISTRATION=closed`, which silently leaves registration open!) or a malformed base64 `TOKEN_ENCRYPTION_KEY` (not 32 bytes) are not caught on server boot and fail unpredictably at runtime.
- **Recommended Solution:** Declare `REGISTRATION: z.enum(['open', 'closed']).optional()` and an optional validated `TOKEN_ENCRYPTION_KEY` (asserting 32-byte decoded length when provided) in `envSchema`, and consume typed `env` properties in `auth.service.ts` and `tokenCrypto.ts`.
- **Implementation Considerations:** Keep `TOKEN_ENCRYPTION_KEY` optional so deployments without tracker integrations continue booting cleanly.

---

### [AUD-034] Inconsistent IPC Response Envelope in `desktop:open-path`
- **Finding ID:** `AUD-034`
- **Title:** Inconsistent IPC Response Envelope (`{ ok: true }` vs `InvokeEnvelope<T>`) in `desktop:open-path`
- **Status:** Confirmed Bug
- **Category:** Code Quality, Readability, Maintainability, and Design Patterns
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/desktop/src/main/ipc.ts` (`registerIpcHandlers`, L416–L423)
- **Description:** Every IPC handler in `ipc.ts` returns the standardized `ok(...)` envelope (`{ success: true, message: 'OK', data }`), except `DESKTOP_CHANNELS.openPath`, which returns `{ ok: true }`.
- **Root Cause:** Legacy handler shape predating the `InvokeEnvelope<T>` convention.
- **Impact:** Renderer callers must special-case `openPath` or risk treating a successful response as failed if checking `.success`.
- **Recommended Solution:** Return `ok(null)` from `DESKTOP_CHANNELS.openPath` and update renderer callers accordingly.
- **Implementation Considerations:** Audit all `window.desktop?.openPath` call sites in `apps/web` and `apps/desktop/src/preload` before changing the return shape.

---

### [AUD-035] `applyContentSecurityPolicy` and `applyPermissionPolicy` Re-Registered on Every `createMainWindow()` Call
- **Finding ID:** `AUD-035`
- **Title:** `applyContentSecurityPolicy` and `applyPermissionPolicy` Re-Registered on Every `createMainWindow()` Call
- **Status:** Architectural Weakness
- **Category:** Code Quality, Readability, Maintainability, and Design Patterns
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/desktop/src/main/window.ts` (`createMainWindow`, L422–L426)
  - `apps/desktop/src/main/index.ts` (L185–L188)
- **Description:** `createMainWindow()` registers session-wide security handlers (`applyContentSecurityPolicy(webUrl)` and `applyPermissionPolicy(webUrl)`) on `session.defaultSession` every time a main window is instantiated (e.g., on macOS `activate` after all windows were closed).
- **Root Cause:** Session-level initialization was colocated inside the per-window factory instead of one-time app startup.
- **Impact:** Repeated re-registration of `session.defaultSession` webRequest/permission hooks on macOS window recreation.
- **Recommended Solution:** Move `applyContentSecurityPolicy` and `applyPermissionPolicy` into a one-time session bootstrap helper invoked once in `app.whenReady()`.
- **Implementation Considerations:** None.

---

### [AUD-036] 48 ESLint Warnings (`react-refresh/only-export-components` and `@next/next/no-img-element`) Across `apps/web`
- **Finding ID:** `AUD-036`
- **Title:** 48 Unresolved ESLint Warnings (`47` `react-refresh/only-export-components` + `1` `@next/next/no-img-element`) Across `apps/web`
- **Status:** Confirmed Bug
- **Category:** Code Quality, Readability, Maintainability, and Design Patterns
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/**` (47 warnings across component/UI/reader/settings files exporting helper constants/functions alongside React components)
  - `apps/web/tests/source-preview-shell.test.tsx` (L12, `@next/next/no-img-element`)
- **Description:** Running `npm run lint` exits 0 but emits 48 warnings: 47 `react-refresh/only-export-components` warnings across `apps/web/src/components/**` and 1 `@next/next/no-img-element` warning in `apps/web/tests/source-preview-shell.test.tsx:L12`.
- **Root Cause:** Helper utilities, variant objects, and constants are co-exported from React component files, and ESLint enforces `react-refresh/only-export-components` without either splitting non-component exports or disabling the rule for non-Vite Next.js/shadcn UI primitives.
- **Impact:** Chronic lint warning noise desensitizes contributors to genuinely important new warnings, and mixed exports degrade Fast Refresh reliability during development.
- **Recommended Solution:** Move shared constants/helpers (e.g., button/badge CVA variants, reader helpers) into sibling non-component `.ts` modules where appropriate, or disable `react-refresh/only-export-components` specifically for generated shadcn UI primitives (`src/components/ui/**`) and enforce `--max-warnings 0` in CI once resolved.
- **Implementation Considerations:** Next.js uses its own React Fast Refresh integration; verify whether `eslint-plugin-react-refresh` is even desired on `apps/web` vs splitting utility exports cleanly.

---

### [AUD-037] Dynamic `new Function('s', 'return import(s)')` Indirection in `axios.config.ts`
- **Finding ID:** `AUD-037`
- **Title:** Dynamic `new Function('s', 'return import(s)')` Indirection in `apps/extensions/config/axios.config.ts`
- **Status:** Architectural Weakness
- **Category:** Code Quality, Readability, Maintainability, and Design Patterns
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/extensions/config/axios.config.ts` (`dynamicImport`, L26–L27)
- **Description:** `axios.config.ts:L26–L27` implements `const dynamicImport = <T>(specifier: string): Promise<T> => new Function('s', 'return import(s)')(specifier) as Promise<T>;` to lazily load optional proxy agent packages (`https-proxy-agent`, `socks-proxy-agent`).
- **Root Cause:** Common TypeScript CommonJS workaround to prevent `tsc` from rewriting `import()` into `require()`.
- **Impact:** Using `new Function(...)` triggers security-scanner alerts, breaks environments configured with `--disallow-code-generation-from-strings`, and obscures static dependency graphs.
- **Recommended Solution:** Since `apps/extensions` targets Node 25+ ESM (or supports `moduleResolution: "NodeNext"`), replace `new Function` with native `import(specifier)` (or explicit literal `switch` cases for `import('https-proxy-agent')` and `import('socks-proxy-agent')`).
- **Implementation Considerations:** Confirm `apps/extensions/tsconfig.build.json` emits native `import()` without downleveling to `require()`.

---

### [AUD-038] Inconsistent Workspace Package Naming (`ProjektManga` vs `@projekt-manga/*`)
- **Finding ID:** `AUD-038`
- **Title:** Inconsistent Workspace Package Naming (`ProjektManga` vs `@projekt-manga/*`) Across Monorepo Scripts and Manifests
- **Status:** Architectural Weakness
- **Category:** Code Quality, Readability, Maintainability, and Design Patterns
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/package.json` (L2: `"name": "ProjektManga"`)
  - `package.json` (L13, L19: `--workspace=ProjektManga` vs `--workspace=@projekt-manga/*`)
- **Description:** Six of the seven monorepo workspaces follow the scoped convention `@projekt-manga/{desktop,server,extensions,types,schemas,api-client}`, while `apps/web/package.json` uses the unscoped PascalCase name `"ProjektManga"`.
- **Root Cause:** Historical naming from initial `create-next-app` bootstrap prior to monorepo scoping.
- **Impact:** Minor developer friction and inconsistency in workspace flags (`--workspace=ProjektManga` vs `--workspace=@projekt-manga/web`), CI scripts, and npm tooling.
- **Recommended Solution:** Rename `apps/web/package.json` to `"@projekt-manga/web"` and update root `package.json`, CI workflows, and scripts accordingly.
- **Implementation Considerations:** Grep the entire repo (including `.github/workflows/` and `apps/desktop/scripts/`) for `ProjektManga` workspace references before renaming.

---

## 5. System Architecture, Project Structure, and Overall Design

### [AUD-039] Electron `will-redirect` Blocks Server-Initiated Tracker OAuth Redirects Instead of Opening Tracker Popup
- **Finding ID:** `AUD-039`
- **Title:** Electron `will-redirect` Handler Blocks Server-Initiated Tracker OAuth Redirects Instead of Opening Tracker Popup
- **Status:** Confirmed Bug
- **Category:** System Architecture, Project Structure, and Overall Design
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/desktop/src/main/window.ts` (`hardenNavigation`, L125–L149)
- **Description:** `hardenNavigation` checks `if (isTrackerSignIn(targetUrl))` inside the `will-navigate` listener (`L125–L141`) to spawn the isolated `openTrackerSignIn` popup. However, the adjacent `will-redirect` listener (`L144–L149`) only evaluates `if (!isAllowed(targetUrl))` and unconditionally calls `event.preventDefault()`, never checking `isTrackerSignIn(targetUrl)`.
- **Root Cause:** Server-side OAuth initiation routes (e.g., `/api/trackers/<provider>/connect` responding with `302 Found` to `https://anilist.co/api/v2/oauth/authorize?...` or `myanimelist.net`) fire Electron's `will-redirect` event rather than `will-navigate`.
- **Impact:** Any tracker OAuth sign-in initiated via a server HTTP 302 redirect is silently blocked in the Electron desktop app instead of opening the tracker sign-in popup.
- **Recommended Solution:** Mirror the `if (isTrackerSignIn(targetUrl)) { event.preventDefault(); openTrackerSignIn(win, targetUrl, allowedOrigin); return; }` branch inside `will-redirect`.
- **Implementation Considerations:** Confirm the main window stays cleanly on its current page when the 302 redirect is intercepted and handed off to the popup.

---

### [AUD-040] Graceful Server Shutdown Omits `prisma.$disconnect()` and Background Worker/Scheduler Teardown
- **Finding ID:** `AUD-040`
- **Title:** Graceful Server Shutdown Omits `prisma.$disconnect()` and Background Worker/Scheduler Teardown
- **Status:** Architectural Weakness
- **Category:** System Architecture, Project Structure, and Overall Design
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/server.ts` (`shutdown`, L193–L233)
- **Description:** `shutdown()` closes the HTTP server, SSE download event streams (`AUD-106`), sandboxed extension children, and manga/anime engines, then invokes `process.exit(0)` without calling `prisma.$disconnect()` or signaling `downloadWorker`, `trackerService`, or `backupScheduler` to stop in-flight work.
- **Root Cause:** Database client and background workers were never wired into the centralized graceful-shutdown sequence.
- **Impact:** Active SQLite/libSQL handles are severed abruptly on `SIGTERM`/`SIGINT`, risking uncheckpointed WAL frames or interrupted background writes during server restarts and desktop app quits (`AUD-041`).
- **Recommended Solution:** Expose clean `stop()` hooks on background workers/schedulers and `await prisma.$disconnect().catch(() => undefined)` inside `finish()` before `process.exit(0)`.
- **Implementation Considerations:** Preserve the existing `SHUTDOWN_GRACE_MS` (10s) force-exit timer so a wedged disconnect cannot hang termination.

---

### [AUD-041] `installNow()` Bypasses Clean Shutdown for Staged Patches and Skips Explicit `stopServers()` for Full Updates
- **Finding ID:** `AUD-041`
- **Title:** `installNow()` Bypasses Clean Quit Lifecycle for Staged Patches (`app.exit(0)`) and Skips Explicit `stopServers()` for Full Updates
- **Status:** Potential Risk
- **Category:** System Architecture, Project Structure, and Overall Design
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/desktop/src/main/updater.ts` (`installNow`, L479–L495)
- **Description:** For staged incremental patches (`L488–L490`), `installNow()` calls `stopServers(); app.relaunch(); app.exit(0);`. Calling `app.exit(0)` skips Electron's `before-quit` and `will-quit` hooks, bypassing clean local SQLite WAL checkpointing/closure. Conversely, for full updates (`L494`), the JSDoc explicitly notes killing supervised servers first to unlock Windows executables, yet `stopServers()` is not invoked before `autoUpdater.quitAndInstall(true, true)`.
- **Root Cause:** `app.exit(0)` was used to sidestep `closeToTray` interception of `app.quit()`, and `quitAndInstall` implicitly relied on `will-quit` running synchronously before NSIS overwrites binaries.
- **Impact:** On Windows, `app.exit(0)` can leave the desktop local SQLite cache uncheckpointed, while `quitAndInstall` without explicit `markQuitting()` + `stopServers()` risks file-lock collisions with still-exiting `node.exe` children.
- **Recommended Solution:** Call `markQuitting()` and `stopServers()` explicitly before both `app.relaunch(); app.quit();` (staged patches) and `autoUpdater.quitAndInstall(true, true)` (full updates).
- **Implementation Considerations:** Verify `shouldHideWindowOnClose()` respects `markQuitting()` so `app.quit()` never stalls on `closeToTray`.

---

### [AUD-042] `setStartupBackground` Unconditionally Destroys Tray Icon Even When `closeToTray` Is Active
- **Finding ID:** `AUD-042`
- **Title:** `setStartupBackground` Unconditionally Destroys Tray Icon Even When `closeToTray` Is Active
- **Status:** Confirmed Bug
- **Category:** System Architecture, Project Structure, and Overall Design
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/desktop/src/main/startup-background.ts` (`setStartupBackground`, L73–L80; `dropTrayIfUnused`, L87–L91)
- **Description:** When `app.setLoginItemSettings` fails to take effect (`state.enabled !== enabledAtLogin`) and `!state.enabled`, `L75–L78` unconditionally run `tray?.destroy(); tray = null;` rather than calling `dropTrayIfUnused()`.
- **Root Cause:** Direct tray teardown bypassed the existing `dropTrayIfUnused()` helper (`if (enabled || closeToTray) return;`).
- **Impact:** If "Close to tray" is enabled and toggling "Start in background" fails at the OS level, the system tray icon disappears while `closeToTray` remains active — closing the main window then hides the app with no tray icon to bring it back.
- **Recommended Solution:** Replace lines 75–78 with `dropTrayIfUnused();`.
- **Implementation Considerations:** None; helper already exists in the same file.

---

### [AUD-043] `stopServers()` Does Not Kill Child Process Trees on macOS/Linux
- **Finding ID:** `AUD-043`
- **Title:** `stopServers()` Does Not Terminate Child Process Trees on macOS/Linux
- **Status:** Potential Risk
- **Category:** System Architecture, Project Structure, and Overall Design
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/desktop/src/main/servers.ts` (`stopServers`, L318–L334)
- **Description:** On Windows, `stopServers()` runs `taskkill /pid <pid> /T /F` to terminate the API/web servers and all descendants (such as sandboxed extension workers or Suwayomi/FFmpeg children). On macOS/Linux (`L329`), it calls only `child.kill()`, sending `SIGTERM` strictly to the direct child PID without process-group signaling or a `SIGKILL` escalation.
- **Root Cause:** POSIX children are not spawned as process-group leaders (`detached: true`) and terminated via `process.kill(-pid, ...)`.
- **Impact:** On macOS/Linux, sandboxed extension workers or stalled child servers can survive Electron exit as orphaned background processes holding TCP ports or SQLite locks.
- **Recommended Solution:** On non-Windows platforms, spawn supervised servers with `detached: true` and terminate the process group via `process.kill(-child.pid, 'SIGTERM')` (with a bounded `SIGKILL` fallback).
- **Implementation Considerations:** Verify signal handling and terminal detachment on macOS DMG and Linux AppImage builds.

---

### [AUD-044] Electron Main-Process `uncaughtException` Handler Swallows Fatal Errors Without Recovery or Controlled Exit
- **Finding ID:** `AUD-044`
- **Title:** Main-Process `uncaughtException` Handler Swallows Fatal Errors Without Recovery or Controlled Exit
- **Status:** Architectural Weakness
- **Category:** System Architecture, Project Structure, and Overall Design
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/desktop/src/main/index.ts` (L48–L50)
- **Description:** `process.on('uncaughtException', (error) => { console.error('[main] Uncaught exception:', error); });` logs the exception and keeps the Electron main process running indefinitely.
- **Root Cause:** Added to prevent silent crashes in GUI builds lacking a console window.
- **Impact:** Continuing Node.js/Electron execution after an uncaught exception can leave SQLite handles, IPC state, or supervised server state silently corrupted, resulting in hung UIs or data corruption.
- **Recommended Solution:** Log the error to `appendLog` / `recordStartupError`, present a concise crash recovery dialog (or perform controlled `stopServers()` + restart/quit) for fatal main-process exceptions.
- **Implementation Considerations:** Guard automatic restarts with a crash-loop circuit breaker (e.g., max 2 restarts within 60 seconds).

---

## 6. Database Architecture, Schema, Relationships, and Query Optimization

### [AUD-045] Hot File Copy of WAL-Mode SQLite Database During Pre-Migration Backup
- **Finding ID:** `AUD-045`
- **Title:** Hot File Copy of WAL-Mode SQLite Database During Pre-Migration Backup Without Checkpointing or Forensic WAL Preservation
- **Status:** Potential Risk
- **Category:** Database Architecture, Schema, Relationships, and Query Optimization
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/configs/migrate.ts` (`copyDatabase`, L80–L86; `migrateWithBackup`, L175–L183)
- **Description:** Before running schema migrations, `copyDatabase` calls `fs.copyFileSync` sequentially on `dbFile`, `${dbFile}-wal`, and `${dbFile}-shm` without running `PRAGMA wal_checkpoint(TRUNCATE)` or SQLite's online backup (`VACUUM INTO`). Furthermore, when a migration fails (`L176–L183`), the forensic copy `failedPath` copies only the main `resolved` file and omits the `-wal`/`-shm` sidecars.
- **Root Cause:** Raw filesystem copies used instead of SQLite-native checkpointing or `VACUUM INTO`.
- **Impact:** If another process or lingering connection holds uncheckpointed WAL frames or writes during startup, copying the main DB and `-wal` non-atomically can produce a corrupted pre-migration backup that breaks automatic rollback. Similarly, `.failed-*` forensic copies without `-wal` may be unreadable or missing recent state.
- **Recommended Solution:** Checkpoint the database via `PRAGMA wal_checkpoint(TRUNCATE)` on a short-lived `DatabaseSync` handle — or better, execute `VACUUM INTO ?` to create a single self-contained atomic backup file — before running migrations, and preserve `-wal`/`-shm` alongside forensic `.failed-*` copies.
- **Implementation Considerations:** `VACUUM INTO` requires free disk space roughly equal to DB size and fails if the target path already exists; reuse the existing `SQLITE_BUSY` pre-start lock retry logic.

---

### [AUD-046] No Cross-Process Concurrency Lock or Checksum Verification in Custom `applyMigrations` Runner
- **Finding ID:** `AUD-046`
- **Title:** No Cross-Process Concurrency Lock or Checksum Verification in Custom `applyMigrations` Runner
- **Status:** Potential Risk
- **Category:** Database Architecture, Schema, Relationships, and Query Optimization
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/configs/applyMigrations.ts` (`applyMigrations`, L99, L125–L186)
- **Description:** The custom in-process migration runner reads `_prisma_migrations` and iterates over pending SQL files outside any cross-process lock or outer transaction. Two server processes launching simultaneously against the same SQLite database can both observe the same pending migration and race to apply it. Additionally, although `applyMigrations` computes and stores a SHA-256 `checksum` (`L99`), it never compares stored checksums of previously applied migrations against on-disk `migration.sql` files (unlike `prisma migrate deploy`).
- **Root Cause:** Custom replacement for `prisma migrate deploy` omitted advisory file locking and migration drift detection.
- **Impact:** Concurrent server startups (e.g., double-launched desktop instance or overlapping container restarts) can trigger spurious `MigrationFailedError` rollback loops or partial migration state; silent post-hoc edits to applied migrations go undetected.
- **Recommended Solution:** Acquire a cross-process lockfile (`O_CREAT | O_EXCL` on `${dbFile}.migrate.lock` with stale-PID/age recovery) around `migrateWithBackup`, and compare normalized-LF SHA-256 checksums of already-applied migrations on startup (logging a clear warning or error on drift).
- **Implementation Considerations:** Account for Windows CRLF vs LF line-ending differences noted in `applyMigrations.ts:L24–L25` before treating checksum mismatches as hard failures.

---

### [AUD-047] Missing Uniqueness Constraint on `download` Table Allows Duplicate Concurrent Chapter Downloads
- **Finding ID:** `AUD-047`
- **Title:** Missing Uniqueness Constraint on `download` Table Allows Duplicate Chapter Downloads
- **Status:** Architectural Weakness
- **Category:** Database Architecture, Schema, Relationships, and Query Optimization
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/prisma/schema.prisma` (`model download`, L137–L161)
- **Description:** The `download` table defines non-unique indexes on `chapter_id`, `manga_id`, and `status`, with no uniqueness constraint on `chapter_id` (or partial unique index over active statuses `PENDING`/`DOWNLOADING`). It also lacks `updated_at` and an `error_message` column for durable failure diagnostics.
- **Root Cause:** Duplicate-download prevention relies solely on application-level check-then-insert queries.
- **Impact:** Concurrent enqueue requests for the same chapter can race past application checks and create duplicate `download` rows targeting the same `file_path`, causing filesystem write collisions and stuck queue entries.
- **Recommended Solution:** Add a SQLite partial unique index in a new migration on `downloads(chapter_id) WHERE status IN ('PENDING', 'DOWNLOADING')` (or full `UNIQUE(chapter_id)` if retries update/replace existing rows), and consider adding `updated_at` and `error` columns.
- **Implementation Considerations:** Verify how `download.repository.ts` handles retries of failed/cancelled downloads before deciding between a partial vs full unique index.

---

### [AUD-048] `restore_job` Stores Full Backup JSON in SQLite With No Pruning Index or TTL
- **Finding ID:** `AUD-048`
- **Title:** `restore_job` Stores Full Serialized Backup JSON Permanently in SQLite With No Pruning Index or Retention Policy
- **Status:** Potential Risk
- **Category:** Database Architecture, Schema, Relationships, and Query Optimization
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/prisma/schema.prisma` (`model restore_job`, L395–L409)
- **Description:** `restore_job` persists the complete serialized backup `payload` and `result` as `TEXT` columns in SQLite, indexed solely on `(owner, state)`, with no `expires_at` column and no index on `created_at` or `updated_at`.
- **Root Cause:** Durable backup-restore job storage was implemented without retention cleanup or payload redaction after completion.
- **Impact:** Repeated multi-megabyte Tachiyomi/Mihon/ProjektManga backup restores permanently inflate the SQLite file size, slowing pre-migration backups (`AUD-045`), `VACUUM`, and integrity checks.
- **Recommended Solution:** Null/clear `payload` once a restore job reaches a terminal state (`completed` or `failed`), add an index on `updated_at`, and prune completed/failed `restore_job` rows older than a retention window (e.g., 30 days).
- **Implementation Considerations:** Verify that `GET /api/restore/jobs/:id` only returns `result`/metadata after completion and never reads `payload`.

---

### [AUD-049] Missing Composite Indexes for Common Library, History, and Update Log Queries
- **Finding ID:** `AUD-049`
- **Title:** Missing Composite Indexes for Common `manga`, `history`, and `update_log` Queries
- **Status:** Architectural Weakness
- **Category:** Database Architecture, Schema, Relationships, and Query Optimization
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/prisma/schema.prisma` (`model manga` L9–L50, `model history` L163–L192, `model update_log` L343–L358)
- **Description:**
  1. `manga` defines separate single-column indexes on `in_library` and `updated_at`, but lacks a composite index covering `(in_library, kind, updated_at)` despite `kind` (`manga` | `anime`) being a primary catalog/library filter.
  2. `history` defines `@@index([user_id, last_read])` and `@@index([user_id, sync_updated_at, id])`, but omits `(user_id, deleted_at, last_read)` for active non-tombstoned history pagination and `(user_id, manga_id)` for per-title lookups.
  3. `update_log` lacks a composite `(source_id, created_at)` index and retention pruning.
- **Root Cause:** Schema columns (`kind`, `deleted_at`) were added incrementally without updating existing indexes to composite form.
- **Impact:** As libraries and reading histories scale into thousands of rows, SQLite resorts to scanning all rows per user or scanning `mangas` to filter by `kind` and `deleted_at`.
- **Recommended Solution:** Add composite indexes `@@index([in_library, kind, updated_at])` on `manga`, `@@index([user_id, deleted_at, last_read])` and `@@index([user_id, manga_id])` on `history`, and `@@index([source_id, created_at])` on `update_log` in a new migration.
- **Implementation Considerations:** Validate index selection with SQLite `EXPLAIN QUERY PLAN` against typical library and history queries.

---

### [AUD-050] Partial Unique Indexes in Migrations Cannot Be Expressed in `schema.prisma` (Drift Risk & Stale Comment)
- **Finding ID:** `AUD-050`
- **Title:** Partial Unique Indexes in Migrations Cannot Be Expressed in `schema.prisma` Coupled With Stale `manga_override` Documentation
- **Status:** Architectural Weakness
- **Category:** Database Architecture, Schema, Relationships, and Query Optimization
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/prisma/schema.prisma` (L105–L124, L205–L233, L243–L258)
  - `apps/server/prisma/migrations/20261105020000_unique_overrides_and_links/migration.sql` (L30–L33)
- **Description:** Because SQLite treats `NULL` values as distinct in standard `UNIQUE` constraints, hand-authored SQL migrations create partial unique indexes (`WHERE "user_id" IS NULL`) on `categories`, `manga_overrides`, and `manga_links`. Prisma's `schema.prisma` syntax cannot declare `WHERE` predicates on `@@unique`, and the comment above `manga_override` (`L210–L212`) is now stale — still stating uniqueness is enforced only in `mangaOverride.repository` rather than by an index.
- **Root Cause:** Prisma schema DSL limitation combined with an un-updated doc comment after migration `20261105020000`.
- **Impact:** Running `prisma db push` in local development or reconstructing a database from `schema.prisma` without replaying migrations silently omits these partial unique indexes, allowing duplicate anonymous rows. Contributors are also misled by the outdated schema comment.
- **Recommended Solution:** Update the stale comment on `manga_override` in `schema.prisma`, explicitly document that `prisma db push` must never be used (only `prisma migrate`), and preserve migration tests asserting all partial unique indexes exist.
- **Implementation Considerations:** None.

---

### [AUD-051] `user_chapter_state` Lacks `edited_at` Column Present on Other Synced User Tables
- **Finding ID:** `AUD-051`
- **Title:** `user_chapter_state` Lacks `edited_at` Column Present on Other Synced User Tables for Bookmark LWW Resolution
- **Status:** Architectural Weakness
- **Category:** Database Architecture, Schema, Relationships, and Query Optimization
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/prisma/schema.prisma` (`user_library`, `user_manga_state`, `user_manga_category` vs `user_chapter_state`, L454–L553)
- **Description:** `user_library`, `user_manga_state`, and `user_manga_category` each include an `edited_at DateTime?` column so last-write-wins (LWW) multi-device sync can compare client edit timestamps while keeping `updated_at` strictly as the server pull cursor. `user_chapter_state` (`L511–L527`) omits `edited_at`; while `is_read` and `last_page_read` merge monotonically, `is_bookmark` is a toggleable boolean with no client edit timestamp for conflict resolution.
- **Root Cause:** Migration `20261015000000_sync_edited_at` did not include `user_chapter_state`.
- **Impact:** Offline chapter bookmark toggles across multiple devices cannot be reliably reconciled by client edit time.
- **Recommended Solution:** Add `edited_at DateTime?` to `user_chapter_state` via a new migration and incorporate it into bookmark merge logic in `sync.service.ts`.
- **Implementation Considerations:** Requires coordinating client sync payload schemas in `packages/schemas` and server merge logic in `utils/syncMerge.ts`.

---

## 7. API Design, Integrations, and Communication Between Services

### [AUD-052] `spawnSandboxedSource` Silently Drops `options` (`firstOnly`) in `fetchEpisodeStreams`
- **Finding ID:** `AUD-052`
- **Title:** `spawnSandboxedSource` Silently Drops `options` (`firstOnly`) in `fetchEpisodeStreams`
- **Status:** Confirmed Bug
- **Category:** API Design, Integrations, and Communication Between Services
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/extensions/sandbox/spawnSandboxedSource.ts` (`spawnSandboxedSource`, L773–L779)
  - `packages/types/src/extension.ts` (`AnimeSource.fetchEpisodeStreams`, L176–L183)
- **Description:** `AnimeSource.fetchEpisodeStreams` declares 3 arguments `(episode_id: string, manga_slug?: string, options?: EpisodeStreamFetchOptions)`, but `spawnSandboxedSource` only accepts and forwards `(episode_id, manga_slug)` across IPC, silently dropping `options` (`{ firstOnly?: boolean }`).
- **Root Cause:** Sandbox RPC wrapper was not updated when `EpisodeStreamFetchOptions` was added to the `AnimeSource` interface.
- **Impact:** Passing `?first=true` to `/api/source/:source_id/episode/:episode_id/streams` has no effect for sandboxed anime extensions, forcing them to scrape every mirror/hoster instead of returning the first playable stream quickly.
- **Recommended Solution:** Update `spawnSandboxedSource.ts:L777–L778` to accept `options?: EpisodeStreamFetchOptions` and forward `[episode_id, manga_slug, options]`.
- **Implementation Considerations:** `EpisodeStreamFetchOptions` is plain JSON (`{ firstOnly?: boolean }`), so IPC serialization requires no custom marshaling.

---

### [AUD-053] `CHALLENGE_REQUIRED` Error Code Is Stripped by Sandbox `reviveCallError`
- **Finding ID:** `AUD-053`
- **Title:** `CHALLENGE_REQUIRED` Error Code Is Stripped by Sandbox `reviveCallError` Due to Drifted Error Code Lists
- **Status:** Confirmed Bug
- **Category:** API Design, Integrations, and Communication Between Services
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/extensions/sandbox/spawnSandboxedSource.ts` (`VALID_SOURCE_ERROR_CODES`, `reviveCallError`, L196–L230)
  - `apps/extensions/sandbox/runner.ts` (`SOURCE_ERROR_CODES`, L191–L200)
  - `packages/types/src/extension.ts` (`SourceErrorCode`, L197)
- **Description:** `runner.ts` includes `'CHALLENGE_REQUIRED'` in `SOURCE_ERROR_CODES` matching `SourceErrorCode` in `@projekt-manga/types`. However, `spawnSandboxedSource.ts` omits `'CHALLENGE_REQUIRED'` from `VALID_SOURCE_ERROR_CODES` (while including `'UNKNOWN'`, which does not exist in `SourceErrorCode`).
- **Root Cause:** Two duplicated hardcoded allowlists of error codes drifted out of sync.
- **Impact:** Whenever a sandboxed extension throws `SourceError('CHALLENGE_REQUIRED', ...)` (e.g., for non-Cloudflare interactive bot checks), `reviveCallError()` downgrades it into an untyped generic `Error`, preventing the desktop/web UI from opening the interactive source browser challenge prompt.
- **Recommended Solution:** Export a single canonical `SOURCE_ERROR_CODES` runtime constant from `@projekt-manga/types` and import it in both `runner.ts` and `spawnSandboxedSource.ts` (aligning `'CHALLENGE_REQUIRED'` and removing or typing `'UNKNOWN'`).
- **Implementation Considerations:** Add a sandbox IPC round-trip unit test covering every value in `SourceErrorCode`.

---

### [AUD-054] OpenAPI Specification Missing 7 Live Server Endpoints
- **Finding ID:** `AUD-054`
- **Title:** `apps/server/openapi.yaml` Missing 7 Live Server Endpoints (6 Active `/translate/*` Routes + `/docs/openapi.json`)
- **Status:** Confirmed Bug
- **Category:** API Design, Integrations, and Communication Between Services
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/openapi.yaml`
  - `apps/server/src/routes/translate.route.ts` (L92–L140)
  - `apps/server/src/routes/docs.route.ts` (L32)
  - `packages/api-client/src/translate.ts` (L74–L103)
- **Description:** Exhaustive automated comparison of all 210 mounted Express routes in `apps/server/src/routes/*.route.ts` against `apps/server/openapi.yaml` (203 operations) revealed 7 live routes missing from the OpenAPI contract — 6 of which are actively consumed by `packages/api-client/src/translate.ts`:
  - `PUT /translate/local/config` (`translate.route.ts:L92`)
  - `GET /translate/saved` (`translate.route.ts:L110`)
  - `GET /translate/saved/count` (`translate.route.ts:L118`)
  - `PUT /translate/saved` (`translate.route.ts:L122`)
  - `PATCH /translate/saved/visibility` (`translate.route.ts:L130`)
  - `DELETE /translate/saved` (`translate.route.ts:L140`)
  - `GET /docs/openapi.json` (`docs.route.ts:L32`)
- **Root Cause:** Local-translation config and saved-translation persistence endpoints were added to the server and `api-client` without updating `openapi.yaml`, and no automated CI contract test enforces route-to-OpenAPI parity.
- **Impact:** API documentation and external consumers or contract validators relying on `openapi.yaml` are stale and incomplete.
- **Recommended Solution:** Add the 6 `/translate/*` endpoints (with request/response schemas and auth requirements) to `apps/server/openapi.yaml`, and add a Vitest contract check comparing mounted Express routes against `openapi.yaml` paths/methods.
- **Implementation Considerations:** Either document `/docs/openapi.json` or explicitly allowlist it in the contract check.

---

### [AUD-055] Case-Sensitive `Host` Header Check and Missing IPv6 Loopback (`[::1]`) in Next.js `src/proxy.ts`
- **Finding ID:** `AUD-055`
- **Title:** Case-Sensitive `Host` Header Comparison and Missing IPv6 Loopback (`[::1]`) in `apps/web/src/proxy.ts`
- **Status:** Confirmed Bug
- **Category:** API Design, Integrations, and Communication Between Services
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/proxy.ts` (`proxy`, L28, L34, L53; `DESKTOP_HOSTS`, L60)
- **Description:** `const host = (request.headers.get('host') ?? '').replace(/:\d+$/, '');` does not lowercase the hostname before comparing against `'localhost'` (`L34`) or `DESKTOP_HOSTS` (`L53`). Moreover, `DESKTOP_HOSTS` contains `'127.0.0.1'` and `'localhost'` but omits IPv6 loopback `'[::1]'`.
- **Root Cause:** RFC 9110 case-insensitivity for HTTP `Host` headers and bracketed IPv6 loopback syntax were not normalized.
- **Impact:** Requests arriving with mixed-case `Host` headers (e.g., `Localhost:3000`) or via IPv6 loopback `[::1]:3000` fail to receive the desktop `x-admin-token` header or the Shikimori OAuth callback rewrite.
- **Recommended Solution:** Normalize `host` with `.toLowerCase()` and add `'[::1]'` and `'::1'` to `DESKTOP_HOSTS`.
- **Implementation Considerations:** Extend `apps/web/tests/proxy.test.ts` with mixed-case and `[::1]` test cases.

---

## 8. Security Vulnerabilities, Privacy, and Data Protection

### [AUD-056] Unauthenticated `POST /api/cache/sync/:manga_id` Allows Remote Forced Upstream Fetches and Disk Writes
- **Finding ID:** `AUD-056`
- **Title:** Unauthenticated `POST /api/cache/sync/:manga_id` Allows Remote Forced Upstream Fetches and Disk Writes
- **Status:** Confirmed Vulnerability
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/routes/cache.route.ts` (L9)
  - `apps/server/src/controllers/cache.controller.ts` (`triggerSync`, L15–L34)
- **Description:** `POST /api/cache/sync/:manga_id` has neither an authentication/host guard (`requireAuth` or `requireAccountOrHost`) nor a rate limiter. Each request calls `cacheService.syncThumbnail(..., { initiatedByUser: true, force: true })`, unconditionally forcing a fresh upstream HTTP download and writing the thumbnail image to disk.
- **Root Cause:** Missing access-control and rate-limiting middleware on a mutating, network-triggering route.
- **Impact:** Any unauthenticated remote attacker who knows or enumerates a `manga_id` can repeatedly trigger forced upstream thumbnail fetches and disk writes — causing disk I/O and bandwidth amplification/DoS and potentially getting the host server IP rate-limited or banned by upstream manga sources.
- **Recommended Solution:** Protect `POST /api/cache/sync/:manga_id` with `requireAccountOrHost` (consistent with other shared-file write routes) and add a dedicated rate limiter.
- **Implementation Considerations:** Local desktop and loopback callers satisfy `requireAccountOrHost` via `isHostRequest(req)`, preserving single-user anonymous desktop behavior.

---

### [AUD-057] Unauthenticated Anonymous Write and Cover-Upload Endpoints on Hosted Deployments
- **Finding ID:** `AUD-057`
- **Title:** Unauthenticated Anonymous Write and Cover-Upload Endpoints Reachable by Remote Clients on Hosted Deployments
- **Status:** Architectural Weakness
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/routes/manga.route.ts` (L22–L81)
  - `apps/server/src/routes/category.route.ts` (L16–L26)
  - `apps/server/src/routes/history.route.ts` (L9–L10)
  - `apps/server/src/routes/library.route.ts` (L11–L15)
  - `apps/server/src/routes/chapter.route.ts` (L16–L50)
- **Description:** Core library mutation endpoints — adding/deleting titles (`DELETE /api/manga/:manga_id/delete`), uploading custom cover images to disk (`POST /api/manga/:manga_id/override/cover`), creating/deleting categories, and modifying reading history and chapter progress — do not require authentication or a host-loopback origin. When `req.user` is absent, they read and mutate the shared anonymous identity unconditionally.
- **Root Cause:** Single-user local anonymous mode is enabled unconditionally even when requests arrive from remote networks (`!isHostRequest(req)`).
- **Impact:** On any LAN-exposed or internet-hosted deployment, unauthenticated remote clients can view, tamper with, or destroy the anonymous library, upload arbitrary cover files up to `MANGA_COVER_MAX_BYTES` per request to disk, and delete unreferenced catalog entries.
- **Recommended Solution:** Gate anonymous (`!req.user`) mutations behind `requireAccountOrHost` (requiring `isHostRequest(req)` when unauthenticated) or an explicit `ALLOW_ANONYMOUS_REMOTE` env flag defaulting to `false` in `NODE_ENV=production` (paired with `AUD-056` and `AUD-059`).
- **Implementation Considerations:** Desktop installer requests arrive over loopback (`isHostRequest(req) === true`), so requiring `requireAccountOrHost` preserves seamless local desktop usage.

---

### [AUD-058] `DownloadPathPolicy.containsRealPath()` Fails to Verify Containment Within Target `root`
- **Finding ID:** `AUD-058`
- **Title:** `DownloadPathPolicy.containsRealPath()` Fails to Verify Containment Within Target `root` Directory
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/utils/downloadPathPolicy.ts` (`DownloadPathPolicy.containsRealPath`, L83–L104)
- **Description:** `containsRealPath(root, candidate)` verifies that `canonicalRoot` is inside an approved download root and that `canonicalCandidate` is inside the same approved download root (`isContained(allowedRoot, canonicalRoot) && isContained(allowedRoot, canonicalCandidate)` at `L95–L99`), but **never verifies `isContained(canonicalRoot, canonicalCandidate)`**.
- **Root Cause:** Missing containment predicate comparing `canonicalCandidate` against `canonicalRoot`.
- **Impact:** Although `containsRealPath` is currently unused in production paths (making this a latent defect today), any future caller relying on it to confine operations to a specific chapter or title subdirectory will silently permit cross-chapter or sibling-directory traversal within the broader approved download root.
- **Recommended Solution:** Add `&& isContained(canonicalRoot, canonicalCandidate)` to the return predicate in `containsRealPath`.
- **Implementation Considerations:** Add unit tests asserting that sibling paths under the same approved root (e.g., `root = /downloads/MangaA/Chapter_1`, `candidate = /downloads/MangaB/Chapter_2/page_001.jpg`) return `false`.

---

### [AUD-059] Missing `anonymousNeedsAdmin` Guard on Saved Page Translation Write/Delete Routes
- **Finding ID:** `AUD-059`
- **Title:** Missing `anonymousNeedsAdmin` Guard on Saved Page Translation Write/Delete Routes (`PUT/PATCH/DELETE /api/translate/saved`)
- **Status:** Confirmed Vulnerability
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/routes/translate.route.ts` (`PUT /saved`, `PATCH /saved/visibility`, `DELETE /saved`, L110–L146 vs settings routes L67, L73)
- **Description:** While `PUT /api/translate/settings` (`L67`) and `DELETE /api/translate/settings` (`L73`) enforce `anonymousNeedsAdmin` (requiring host admin when `req.user` is absent), the saved page translation mutation routes `PUT /saved`, `PATCH /saved/visibility`, and `DELETE /saved` (`L122–L146`) omit `anonymousNeedsAdmin`.
- **Root Cause:** Middleware omission when the saved-translation persistence endpoints were added.
- **Impact:** On any server reachable over a LAN or public network in optional-auth mode, unauthenticated remote callers can overwrite, poison, hide, or wipe all saved page translations belonging to the shared anonymous library (`owner(req) === null`).
- **Recommended Solution:** Attach `anonymousNeedsAdmin` to `PUT /saved`, `PATCH /saved/visibility`, and `DELETE /saved`, matching `translate.route.ts:L67,L73` and `notificationChannel.route.ts`.
- **Implementation Considerations:** Verify loopback/desktop anonymous requests pass `anonymousNeedsAdmin` without breaking local single-user translation persistence.

---

### [AUD-060] Puppeteer Unconditionally Disables Chromium OS Sandbox and Site Isolation
- **Finding ID:** `AUD-060`
- **Title:** Puppeteer Unconditionally Launches Chromium With OS Sandbox and Site Isolation Disabled
- **Status:** Confirmed Vulnerability
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/extensions/config/puppeteer.config.ts` (`buildLaunchArgs`, L35–L44)
- **Description:** `buildLaunchArgs()` unconditionally appends `--no-sandbox`, `--disable-setuid-sandbox`, and `--disable-features=IsolateOrigins,site-per-process` whenever launching Chromium to scrape untrusted third-party manga and anime websites.
- **Root Cause:** Container convenience flags and site-isolation disabling flags were hardcoded globally rather than gated behind an explicit container-only opt-in environment variable.
- **Impact:** Any Chromium renderer exploit triggered by a malicious or compromised third-party scraping target executes directly with the host server's OS user privileges without Chromium's sandbox or process-isolation boundary.
- **Recommended Solution:** Remove `--disable-features=IsolateOrigins,site-per-process` unconditionally, and only pass `--no-sandbox`/`--disable-setuid-sandbox` when explicitly enabled via an opt-in env var (e.g., `PUPPETEER_NO_SANDBOX=1`) in containers lacking Linux user namespaces.
- **Implementation Considerations:** Verify Docker/CI environments either enable Chromium's sandbox or explicitly set the opt-in variable solely inside unprivileged containers.

---

### [AUD-061] Puppeteer Pooled `Browser` Shares Cookies Across Concurrent Requests
- **Finding ID:** `AUD-061`
- **Title:** Puppeteer Pooled `Browser` Shares Cookies Across Concurrent Requests Without Isolated Incognito Contexts
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/extensions/config/puppeteer.config.ts` (`fetchHtmlWithPuppeteer`, L190–L228)
- **Description:** `fetchHtmlWithPuppeteer()` obtains a pooled `Browser` (`br = await ensureBrowser(...)`), opens a page in the shared default context (`br.newPage()`), and writes session/Cloudflare cookies directly onto the shared `Browser` (`await br.setCookie(...puppeteerCookies)`).
- **Root Cause:** Unlike `playwright.config.ts:L195` (which allocates a fresh isolated `BrowserContext` per fetch), `puppeteer.config.ts` reuses the default browser context for every request.
- **Impact:** Session cookies, auth cookies, and Cloudflare clearance tokens set during one request pollute the shared cookie jar and leak across concurrent or subsequent requests to other sources sharing the same pooled browser instance.
- **Recommended Solution:** Create an isolated incognito context via `const ctx = await br.createBrowserContext()` for each `fetchHtmlWithPuppeteer` invocation, open the page inside `ctx`, apply cookies scoped to that context/page, and close `ctx` inside `finally`.
- **Implementation Considerations:** Guard `ctx.close()` inside `try/catch` in `finally` so a crashed browser does not mask the primary error.

---

### [AUD-062] Sandbox `keysFromUrls` Race Breaks Concurrent Calls & Bypasses Post-Call Child Recycling
- **Finding ID:** `AUD-062`
- **Title:** Sandbox `keysFromUrls` Race Breaks Concurrent Calls and Bypasses Post-Call Child Recycling Isolation
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/extensions/sandbox/spawnSandboxedSource.ts` (`handleFetchProxyRequest`, L384–L398; `keysFromUrls`, L754–L765)
- **Description:** `keysFromUrls()` increments a process-global `activeNoNetCalls` counter that blocks *all* outbound fetch proxy requests for the child process (`if (activeNoNetCalls > 0)`), and only recycles the child in `finally` if `activeNoNetCalls === 0 && pending.size === 0`.
- **Root Cause:** Network blocking is tracked at the shared child-process level rather than isolated per invocation, and post-call child termination is skipped whenever another call is concurrently in-flight.
- **Impact:** (1) Reliability: any concurrent normal call (e.g., `fetchManga`) executing on the same source while `keysFromUrls` runs fails immediately with `'Network access is disabled while parsing URLs'`. (2) Security: if another call is still in-flight when `keysFromUrls` finishes, `pending.size > 0` skips `killChild('post-keysFromUrls isolation')`, violating the core sandbox invariant that prevents an untrusted extension from stashing private backup URLs in module memory and exfiltrating them on the next networked call.
- **Recommended Solution:** Execute `keysFromUrls` in a dedicated one-shot child process configured with `allowedNetHosts: []` (or queue it exclusively and enforce a `recycleWhenIdle` flag that guarantees termination before any subsequent call is dispatched).
- **Implementation Considerations:** A dedicated short-lived child with empty network allowlist cleanly eliminates both cross-call interference and memory-stashing exfiltration.

---

### [AUD-063] DoH Resolver Endpoint Is Not Checked Against SSRF / DNS Rebinding
- **Finding ID:** `AUD-063`
- **Title:** DoH Resolver Endpoint Is Not Validated Against SSRF or DNS Rebinding
- **Status:** Confirmed Vulnerability
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/extensions/sandbox/doh.ts` (`isPrivateDohHost`, `isUsableDohUrl`, L28–L67; `queryType`, L69–L103)
  - `apps/extensions/sandbox/spawnSandboxedSource.ts` (`validateOutboundHop`, L351–L371)
- **Description:** `isUsableDohUrl()` only blocks literal private IP strings and `localhost`/`*.localhost` hostnames. When `dohUrl` contains a non-IP domain name (e.g., `https://internal.corp/dns-query` or a DNS-rebinding domain resolving to `127.0.0.1` or `169.254.169.254`), `resolveWithDoh()` passes it straight to `fetchImpl(url, ...)` without passing the DoH resolver URL itself through `validateOutboundUrl`.
- **Root Cause:** `validateOutboundHop()` validates the *target* host's resolved IP addresses but never validates the DoH resolver endpoint's own resolved IP.
- **Impact:** A malicious or misconfigured `dohUrl` enables SSRF probes against internal HTTPS services on loopback, LAN, or cloud metadata networks.
- **Recommended Solution:** Run `new URL(dohUrl)` through `options.validateOutboundUrl` before invoking `resolveWithDoh()`, and extend `isPrivateDohHost()` to reject RFC 5737 / RFC 2544 / RFC 6890 non-global IPv4 blocks (`192.0.0.0/24`, `192.0.2.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`).
- **Implementation Considerations:** Validate `dohUrl` both when saving settings and at request time (with short-TTL caching of validated DoH IPs to avoid overhead).

---

### [AUD-064] Cross-Profile Data Leak and Unbounded Module-Level Caches in `page-translation.ts`
- **Finding ID:** `AUD-064`
- **Title:** Cross-Profile Data Leak and Unbounded Module-Level Caches in `page-translation.ts`
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/lib/page-translation.ts` (`pages`, `refs`, `saved`, `sources`, `hydrated`, L55–L70, L185–L192)
- **Description:** While `pages` is bounded to `CACHE_LIMIT = 100`, four companion module-level `Map` instances (`refs`, `saved`, `sources`, `hydrated`) grow without eviction for the entire browser session and are never cleared on logout or account switch (unlike `clearEpisodeStreamCache` in `watch/[id]/client.tsx:L115`, they are not registered with `onQueryClientClear`).
- **Root Cause:** Singleton module maps lack both LRU size bounds and session-change invalidation hooks.
- **Impact:** (1) Privacy leak: logging out or switching profiles in the same browser tab/Electron window retains the prior user's saved translations and OCR text in memory and can surface them to the next user. (2) Memory leak: extended reading sessions accumulate unbounded `SavedPageTranslation` payloads and OCR arrays.
- **Recommended Solution:** Register a `clearPageTranslationCache()` listener with `onQueryClientClear` that clears `pages`, `refs`, `saved`, `sources`, `hydrated` (and resets user-dependent state such as `declined`, `serverReads`, `modelLabel`), and cap all four maps with LRU eviction.
- **Implementation Considerations:** Coordinates directly with account-switch storage cleanup (`AUD-065`, `AUD-066`).

---

### [AUD-065] Service Worker Offline Cache Version Mismatch (`v1` vs `v2`) Leaks User Data Across Account Switches
- **Finding ID:** `AUD-065`
- **Title:** Service Worker Offline Cache Version Mismatch (`v1` vs `v2`) Leaks Previous User's Data Across Account Switches
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/lib/service-worker.ts` (`DATA_CACHES`, L16; `clearOfflineDataCaches`, L52–L55)
  - `apps/web/public/sw.js` (`VERSION`, L15; `DATA_CACHE`, L19; `IMAGES_CACHE`, L20; `CHAPTERS_CACHE`, L22)
- **Description:** `public/sw.js` incremented `VERSION` to `'v2'`, storing data under `pm-data-v2`, `pm-images-v2`, and `pm-chapters-v2`. However, `src/lib/service-worker.ts:L16` still hardcodes `const DATA_CACHES = ['pm-data-v1', 'pm-images-v1', 'pm-chapters-v1'];`. Consequently, calling `clearOfflineDataCaches()` on login, logout, or account deletion (`session-resource.ts:L66`) attempts to delete nonexistent `-v1` caches while leaving all active `-v2` caches completely intact.
- **Root Cause:** Versioned cache names were duplicated as hardcoded string literals across two files without prefix-based cleanup or unit test verification (`AUD-120`).
- **Impact:** On shared computers or browsers, signing out or switching accounts leaves the previous user's cached API responses (`pm-data-v2`), covers (`pm-images-v2`), and downloaded chapters (`pm-chapters-v2`) accessible in Cache Storage — and served directly on offline/`cacheFirst` routes.
- **Recommended Solution:** Change `clearOfflineDataCaches()` in `src/lib/service-worker.ts` to iterate `await caches.keys()` and delete every cache matching `/^pm-(data|images|chapters)-/` (and `pm-pages-` if user-specific SSR HTML can be cached).
- **Implementation Considerations:** Prefix matching permanently prevents recurrence across future `VERSION` bumps and also cleans up orphaned caches from prior releases.

---

### [AUD-066] Passive Session Expiry/Switch Does Not Clear Service Worker Caches or Progress Outbox
- **Finding ID:** `AUD-066`
- **Title:** Passive Session Expiry/Switch Does Not Clear Service Worker Caches or `localStorage` Progress Outbox
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/lib/offline-library.ts` (`checkSavedLibraryOwner`, L156–L167; `forgetSavedLibraries`, L170–L179)
  - `apps/web/src/lib/progress-outbox.ts` (`STORAGE_KEY`, L24; `owner`, L52–L56)
  - `apps/web/src/lib/session-resource.ts` (`setSessionUser`, L60–L73)
- **Description:** When a user's session changes passively (cookie expiry, revocation from another device, or account switch in another tab), `QueryProvider` calls `checkSavedLibraryOwner()`, which wipes IndexedDB via `forgetSavedLibraries()` but **never calls `clearOfflineDataCaches()`** (only explicit UI logout in `setSessionUser()` calls it). Moreover, neither `setSessionUser()` nor `forgetSavedLibraries()` clears `projekt-manga:progress-outbox` in `localStorage`.
- **Root Cause:** Account-change storage teardown is split across two code paths with inconsistent cleanup coverage.
- **Impact:** Passive session expiry leaves cached API responses, covers, and chapters in Service Worker Cache Storage, and leaves queued offline reading-history entries in `localStorage` indefinitely after logout or account deletion.
- **Recommended Solution:** Centralize all client-side account-boundary cleanup (IndexedDB, Service Worker caches via `AUD-065`, `progress-outbox`, and in-memory caches like `AUD-064`) into a single helper invoked by both `setSessionUser()` and `checkSavedLibraryOwner()`.
- **Implementation Considerations:** Preserve the `typeof caches === 'undefined'` guard for environments where Cache Storage is unavailable.

---

### [AUD-067] Overly Permissive Electron Renderer CSP (`'unsafe-inline'`, `'unsafe-eval'`, Wildcard `connect-src`)
- **Finding ID:** `AUD-067`
- **Title:** Overly Permissive Electron Renderer CSP (`'unsafe-inline'`, `'unsafe-eval'`, Wildcard `connect-src`)
- **Status:** Confirmed Vulnerability
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/desktop/src/main/window.ts` (`applyContentSecurityPolicy`, L335–L377)
- **Description:** The Electron main process injects a CSP response header on all app-origin responses containing `script-src 'self' ${origin} 'unsafe-inline' 'unsafe-eval'` (`L363`) and `connect-src 'self' ${origin} http: https: ws: wss:` (`L367`).
- **Root Cause:** Next.js inline boot scripts (`AUD-126`), dev Fast Refresh, and arbitrary external media/API connections were accommodated with broad permissive directives in both development and packaged production builds.
- **Impact:** If any XSS vector occurs in the renderer (e.g., via untrusted manga metadata, extension responses, or EPUB HTML), `'unsafe-inline'` and `'unsafe-eval'` allow arbitrary script execution, and wildcard `connect-src` permits exfiltrating local state or invoking arbitrary local/remote endpoints (while `contextIsolation` and `sandbox` block Node.js directly, injected scripts still hold full access to `window.desktop` IPC APIs).
- **Recommended Solution:** Gate `'unsafe-eval'` strictly behind `!app.isPackaged` (using `'wasm-unsafe-eval'` in packaged builds for Tesseract/WASM), narrow `connect-src` to `'self' ${origin} ${apiOrigin}` plus explicitly required origins (proxying external calls through the local API), and eliminate `'unsafe-inline'` once inline boot scripts are migrated (`AUD-126`).
- **Implementation Considerations:** Verify Tesseract.js WASM workers run cleanly under `'wasm-unsafe-eval'` in packaged Electron builds.

---

### [AUD-068] Case-Sensitive and Missing `.localhost` Subdomain Checks in `ssrfGuard.ts`
- **Finding ID:** `AUD-068`
- **Title:** Case-Sensitive and Missing `.localhost` Subdomain Checks in `ssrfGuard.ts`
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/utils/ssrfGuard.ts` (`isDisallowedRedirectHost`, L131–L134; `assertConnectHostPublic`, L161–L171; `assertPublicHttpUrl`, L230–L233)
- **Description:** Whereas `guardedFetch.ts:L63–L66` lowercases the hostname and blocks both `localhost` and `*.localhost`, `ssrfGuard.ts` is inconsistent across its three helpers:
  - `isDisallowedRedirectHost` (`L133`) checks `hostname === 'localhost'` without lowercasing and without `.endsWith('.localhost')`.
  - `assertConnectHostPublic` (`L163–L165`) checks `host === 'localhost' || host.endsWith('.localhost')` without lowercasing `host`.
  - `assertPublicHttpUrl` (`L231`) checks `hostname === 'localhost'` without rejecting `.localhost` subdomains prior to DNS lookup.
- **Root Cause:** Hostname normalization and `.localhost` subdomain detection were not consolidated into a shared helper.
- **Impact:** Redirects or connect targets such as `LOCALHOST` or `sub.localhost` slip past early string validation before socket/DNS resolution (though `guardedLookup` still blocks resolved loopback IPs as a second layer).
- **Recommended Solution:** Extract a single `isLocalhostName(rawHost: string)` helper (unbracketing, trimming, lowercasing, and checking `host === 'localhost' || host.endsWith('.localhost')`) and use it across `ssrfGuard.ts` and `guardedFetch.ts`.
- **Implementation Considerations:** Add unit tests in `apps/server/tests/utils/ssrfGuard.test.ts` covering `LOCALHOST`, `Foo.Localhost`, and `sub.localhost`.

---

### [AUD-069] Symlink Escape Check in Suwayomi Engine `unpack()` Runs *After* `tar -xf` Extraction
- **Finding ID:** `AUD-069`
- **Title:** Symlink Escape Check in Suwayomi Engine `unpack()` Runs *After* `tar -xf` Extraction
- **Status:** Confirmed Vulnerability
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/services/suwayomi/engine/unpack.ts` (`unpack`, `checkLinks`, L53–L81)
- **Description:** `unpack()` lists archive entry paths with `tar -tf`, immediately runs `tar -xf` to extract files to disk, and only afterward invokes `checkLinks()` (`L80`) to check for symlinks escaping `destination`. Additionally, `checkLinks()` does not clean up `destination` on failure and does not follow chained symlinks via `realpath`.
- **Root Cause:** `tar -tf` omits symlink targets, and link verification was placed post-extraction rather than pre-extraction.
- **Impact:** Although engine archives are SHA-256 verified before calling `unpack()`, this undermines defense-in-depth: a compromised tarball containing symlink `sub -> /outside` followed by `sub/payload` writes outside `destination` before `checkLinks()` ever runs.
- **Recommended Solution:** Parse `tar -tvf` (or use a pure-JS tar reader) to reject any symlink/hardlink entry whose target escapes `destination` *before* extraction, extract into a clean temporary directory, and remove `destination` on validation failure.
- **Implementation Considerations:** Handle formatting differences between BSD `tar` (Windows System32 / macOS) and GNU `tar` (Linux) when inspecting `-tvf` output.

---

### [AUD-070] Swagger UI and OpenAPI Specification Exposed Publicly Without Auth or Production Gate
- **Finding ID:** `AUD-070`
- **Title:** Swagger UI (`/api/docs`) and OpenAPI Specification Exposed Publicly Without Auth or Production Gate
- **Status:** Potential Risk
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/app.ts` (L107)
  - `apps/server/src/routes/docs.route.ts` (L31–L33)
- **Description:** `/api/docs` and `/api/docs/openapi.json` are mounted globally in `app.ts` with no authentication middleware and no `NODE_ENV !== 'production'` gate.
- **Root Cause:** Docs route was mounted unconditionally for developer convenience.
- **Impact:** On public/self-hosted deployments, unauthenticated remote clients can enumerate the entire API surface, admin routes, and request schemas from `/api/docs/openapi.json`.
- **Recommended Solution:** Gate `/api/docs` behind `requireAdmin` in production (or disable when `NODE_ENV === 'production'` unless `ENABLE_API_DOCS=true` is explicitly configured).
- **Implementation Considerations:** Local desktop and dev loopback traffic still satisfies `requireAdmin`.

---

### [AUD-071] `clearSessionCookie` Omits Security Attributes Matching `writeSessionCookie`
- **Finding ID:** `AUD-071`
- **Title:** `clearSessionCookie` Omits Cookie Security Attributes (`httpOnly`, `secure`, `sameSite`) Matching `writeSessionCookie`
- **Status:** Confirmed Bug
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/controllers/auth.controller.ts` (`clearSessionCookie`, L28–L30)
  - `apps/server/src/utils/sessionCookie.ts` (`writeSessionCookie`, L5–L13)
- **Description:** `writeSessionCookie` sets `{ httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', path: '/' }`, whereas `clearSessionCookie` calls `res.clearCookie(SESSION_COOKIE_NAME, { path: '/' })` without matching `httpOnly`, `secure`, and `sameSite`.
- **Root Cause:** Cookie options were duplicated rather than shared from `utils/sessionCookie.ts`.
- **Impact:** Browsers that require attribute parity when clearing `Secure`/`SameSite` cookies may behave inconsistently on logout or account deletion in production HTTPS deployments.
- **Recommended Solution:** Export `clearSessionCookie(res)` from `utils/sessionCookie.ts` sharing the exact base cookie options object as `writeSessionCookie`.
- **Implementation Considerations:** None; drop-in cleanup.

---

### [AUD-072] `DownloadService.getDirectorySize()` Follows Symlinks via `fsp.stat()`
- **Finding ID:** `AUD-072`
- **Title:** `DownloadService.getDirectorySize()` Calls `fsp.stat()` Without `entry.isFile()`, Following Symlinks
- **Status:** Potential Risk
- **Category:** Security Vulnerabilities, Privacy, and Data Protection
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/services/download.service.ts` (`DownloadService.getDirectorySize`, L1174–L1198)
- **Description:** `getDirectorySize()` reads entries via `fsp.readdir(..., { withFileTypes: true })`, recurses on `entry.isDirectory()`, and in the fallback `else` branch invokes `fsp.stat(filePath)` (which dereferences symlinks) without verifying `entry.isFile()`.
- **Root Cause:** Missing `entry.isFile()` guard and `fsp.lstat()` usage.
- **Impact:** A symlink inside a download folder causes `getDirectorySize()` to traverse out of the download directory to measure arbitrary target files (or error on broken symlinks), inconsistent with symlink hardening elsewhere in `download.service.ts` and `downloadOrphans.ts`.
- **Recommended Solution:** Change `else` to `else if (entry.isFile())` and switch to `fsp.lstat(filePath)`.
- **Implementation Considerations:** Matches `listOrphanedDownloadFolders()`, which already uses `entry.isFile()` + `fsp.lstat()`.

---

## 9. Performance, Resource Utilization, and Scalability

### [AUD-073] Unbounded Concurrent 64 MiB In-Memory Segment Buffering in `proxyMedia` Compat Mode
- **Finding ID:** `AUD-073`
- **Title:** Unbounded Concurrent 64 MiB In-Memory Segment Buffering in `proxyMedia` Compat Mode Prior to Transcode Slot Acquisition
- **Status:** Potential Risk
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/controllers/mediaProxy.controller.ts` (`proxyMedia`, L38, L398–L474)
  - `apps/server/src/services/audioTranscode.service.ts` (`MAX_CONCURRENT_TRANSCODES`, L70–L81)
- **Description:** Although `audioTranscode.service.ts` caps concurrent `ffmpeg` child processes at `MAX_CONCURRENT_TRANSCODES = 4` (`AUD-025`), `mediaProxy.controller.ts:L406` calls `await readWhole(prefix, iterator, MAX_COMPAT_TS_BYTES)` (up to **64 MiB** per request — plus a second up-to-64 MiB `decrypted` buffer if AES-128 encrypted at `L437`) *before* `transcodeTsSegmentAudioToMp3` / `transcodeAudioSegmentToMp3` checks any concurrency limit. No global buffered-bytes cap or concurrency semaphore bounds how many `?audio=compat` requests can buffer 64–128 MiB simultaneously in Node.js heap.
- **Root Cause:** Full-segment heap buffering and AES decryption occur ahead of any concurrency or memory-budget gate.
- **Impact:** A video player prefetching multiple HLS segments concurrently — or a malicious client replaying a valid 8-hour media ticket in parallel — can allocate hundreds of megabytes or gigabytes of simultaneous buffers and crash the Node.js server with OOM.
- **Recommended Solution:** Acquire a bounded compat-mode concurrency/memory-budget semaphore *before* calling `readWhole()` (releasing it when the response ends or `abortController.signal` fires), and cap total in-flight compat buffer bytes across the process (returning `503 Service Unavailable` when saturated).
- **Implementation Considerations:** Design the semaphore together with `AUD-025` so segment bursts queue cleanly under bounded memory without dropping audio transcoding.

---

### [AUD-074] Unbounded In-Memory OCR/Translation Queue Without Queue Cap or Client Disconnect Cancellation
- **Finding ID:** `AUD-074`
- **Title:** Unbounded In-Memory OCR/Translation Queue (`serially()`) Without Queue Cap or Client Disconnect Cancellation
- **Status:** Architectural Weakness
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/server/src/services/localTranslation.service.ts` (`serially`, L78–L85)
  - `apps/server/src/routes/translate.route.ts` (`POST /page`, `POST /read`, L152–L174)
- **Description:** Every local OCR (`readPage`, `read`) and translation job is chained onto an unbounded module-level promise queue (`serially()`) with no maximum queue depth and no `AbortSignal` hooked to `req.on('close')`.
- **Root Cause:** `serially()` unconditionally appends closures capturing full decoded image `Buffer`s and never checks whether the caller has disconnected before beginning CPU/GPU inference.
- **Impact:** Flipping rapidly through manga pages or receiving burst translation requests retains decoded page buffers in RAM and forces heavy ONNX/llama.cpp inference to run to completion on already-abandoned pages, causing memory spikes and multi-minute head-of-line blocking for active readers.
- **Recommended Solution:** Cap queue depth (e.g., max 4–8 pending jobs, returning `503` when full) and thread an `AbortSignal` wired to `req.on('close')` into `serially()` so disconnected jobs bail out immediately before invoking OCR/LLM inference.
- **Implementation Considerations:** Ensure aborted queued closures still allow subsequent promises in the chain to execute cleanly without unhandled rejections.

---

### [AUD-075] Unbounded DOM and Per-Page `ResizeObserver` Growth in `LongStripViewer`
- **Finding ID:** `AUD-075`
- **Title:** Unbounded DOM and Per-Page `ResizeObserver` Growth in `LongStripViewer`
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/components/reader/long-strip-viewer.tsx` (`LongStripViewer`, L64, L194–L198, L345–L406)
  - `apps/web/src/components/reader/manga-page.tsx` (`MangaPage`, L127–L135)
- **Description:** As users scroll past the bottom sentinel, `LongStripViewer` continuously appends chapters to `loadedChapters` (`[...prev, next]` at `L197`) and renders every page of every loaded chapter in the DOM (`L345–L406`) without windowing or virtualization. Each mounted `MangaPage` instantiates its own `<img>`, dedicated `ResizeObserver` (`manga-page.tsx:L127–L135`), and multiple `useSetting`/`useSyncExternalStore` subscriptions.
- **Root Cause:** Append-only chapter list with no off-screen DOM recycling and per-instance `ResizeObserver` creation.
- **Impact:** Reading 20–50 webtoon chapters (often 50–100+ vertical strips each) mounts thousands of active `<img>` nodes and `ResizeObserver` instances simultaneously — driving severe memory bloat, layout thrashing, scroll jank, and compounding `AUD-010` (revoked enhanced blob URLs).
- **Recommended Solution:** Virtualize `LongStripViewer` (either via `@tanstack/react-virtual` or chapter-level windowing that swaps far-off chapters for measured-height placeholders) and share a single module-level `ResizeObserver` across all `MangaPage` instances.
- **Implementation Considerations:** Record measured chapter/page heights before unmounting so `scrollTop` remains anchored and `pageAtLine` tracking stays accurate.

---

### [AUD-076] History Bulk Clear Fires N Simultaneous HTTP Requests, N Timers, and N `invalidateHistory()` Calls
- **Finding ID:** `AUD-076`
- **Title:** History Bulk Clear Fires N Simultaneous HTTP Requests, N Timers, and N `invalidateHistory()` Calls
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/app/history/client.tsx` (`useHistoryEntries` / `scheduleRemove`, L157–L180; `confirmClear`, L575–L580)
- **Description:** Clearing history across multiple days invokes `scheduleRemove(ids)` with every entry ID. `scheduleRemove` loops over `ids` and creates a separate `setTimeout(..., 5000)` per entry. When the 5-second undo grace period elapses, all N timers fire at once — issuing N parallel `deleteHistory(id)` HTTP requests, N `invalidateHistory()` cache refreshes, and up to N stacked destructive error toasts on failure.
- **Root Cause:** Per-item timer scheduling with no batching, concurrency cap, or server bulk-delete endpoint (`AUD-097`).
- **Impact:** Clearing a large reading history (hundreds of entries) saturates browser sockets, trips server rate limits, freezes UI responsiveness with repeated query invalidations, and floods the toast queue if any deletes fail.
- **Recommended Solution:** Schedule a single batch timer per `scheduleRemove(ids)` call; execute deletes via a new bulk-delete endpoint (`AUD-097`) or bounded concurrency (e.g., 5 concurrent requests); call `invalidateHistory()` once after settlement; and aggregate errors into a single toast.
- **Implementation Considerations:** Update `undo(ids)` to cancel the single batch timer handle cleanly.

---

### [AUD-077] Unbounded Queue and Missing `AbortSignal`/Timeout Handling in `HostLimiter`
- **Finding ID:** `AUD-077`
- **Title:** Unbounded Waiter Queue and Missing `AbortSignal`/Timeout Support in `HostLimiter`
- **Status:** Architectural Weakness
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/utils/hostLimiter.ts` (`HostLimiter`, L8–L49)
- **Description:** `HostLimiter.acquire()` pushes pending resolvers onto `this.waiting` with no maximum queue length, no wait timeout, and no `AbortSignal` support.
- **Root Cause:** Bare FIFO promise queue lacking backpressure or caller-cancellation hooks.
- **Impact:** When an upstream manga/anime host stalls or rate-limits, disconnected HTTP requests remain queued indefinitely in `this.waiting`, leaking memory and continuing to dispatch stale upstream requests long after clients have gone away.
- **Recommended Solution:** Add a `maxQueue` limit (rejecting excess callers with `RateLimitedError` / `ServiceUnavailableError`) and an optional `AbortSignal` to `run(host, task, signal?)` that splices aborted waiters out of `this.waiting`.
- **Implementation Considerations:** Ensure a waiter that aborts right as it is dequeued immediately releases its acquired slot.

---

### [AUD-078] Playwright `BrowserContext` Leak When `applySession` or `newPage` Throws
- **Finding ID:** `AUD-078`
- **Title:** Playwright `BrowserContext` Leaked When `applySession` or `newPage` Throws Before `try` Block
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/extensions/config/playwright.config.ts` (`fetchHtmlWithPlaywright`, L195–L203)
- **Description:** `const ctx = await createContext(...)` (`L195`), `await applySession(ctx, session, url)` (`L198`), and `const page = await ctx.newPage()` (`L201`) all run *outside* the `try { ... } finally { await ctx.close(); }` block beginning at `L203`.
- **Root Cause:** `try` block starts after `ctx.newPage()` instead of immediately after `createContext()`.
- **Impact:** If `applySession()` (e.g., malformed cookie) or `ctx.newPage()` throws, `ctx.close()` is never invoked, leaking browser targets and memory inside the long-lived pooled Chromium process.
- **Recommended Solution:** Move `try {` immediately after `const ctx = await createContext(browserInstance, effectiveFingerprint);`.
- **Implementation Considerations:** None.

---

### [AUD-079] `enhance.ts` Creates a New WebGL2 Context and Recompiles Shaders Per Page
- **Finding ID:** `AUD-079`
- **Title:** `enhance.ts` Creates and Compiles a New WebGL2 Context and Shaders Per Page Without Context Pooling
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/lib/enhance.ts` (`render`, L81–L128)
- **Description:** Every invocation of `enhancedPageUrl()` allocates a fresh `<canvas>`, creates a new `webgl2` context, compiles both vertex and fragment shaders, links the GPU program, renders a single quad, and tears down the context via `loseContext()`.
- **Root Cause:** No shared WebGL2 context/program singleton or render queue.
- **Impact:** In `LongStripViewer` or during page prefetching, many `MangaPage` instances trigger `enhancedPageUrl()` concurrently. Browsers enforce a low active WebGL context cap (typically 8–16), causing context creation failures or forced eviction while repeated main-thread shader compilation causes scroll stutter.
- **Recommended Solution:** Maintain a single lazy offscreen `<canvas>`, `WebGL2RenderingContext`, and compiled shader program, serializing `render()` calls through a lightweight promise queue (resizing the canvas per page).
- **Implementation Considerations:** Handle `webglcontextlost` on the shared canvas so the singleton recreates itself gracefully after OS/GPU resets.

---

### [AUD-080] Infinite 150ms IPC Polling Loop and Permanent Hang in `useDesktopInitReady`
- **Finding ID:** `AUD-080`
- **Title:** Infinite 150ms Electron IPC Polling Loop (and Permanent Unready Hang) in `useDesktopInitReady`
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/lib/use-app-ready.ts` (`useDesktopInitReady`, L92–L150, specifically L116–L126)
- **Description:** In `useDesktopInitReady`, when `data.hadLocalData` is `true`, the code executes `if (data.seedStatus === 'done') onSeedComplete?.(); else timer = setTimeout(() => void poll(), INIT_POLL_MS);`. When `data.seedStatus === 'failed'` (e.g., offline desktop startup where the API cannot be reached), the `else` branch reschedules `poll()` every 150ms forever for the entire app session. Separately, at `L117` (`if (cancelled || !data) return;`), if `bridge.getState()` returns `{ success: false }` (no `data`), the hook exits without calling `setReady(true)` or retrying, leaving `appReady` permanently `false`.
- **Root Cause:** `hadLocalData` fails to treat `'failed'` as a terminal `seedStatus`, and the `!data` guard returns without releasing the splash/ready latch.
- **Impact:** Continuous 150ms Electron IPC polling on every offline desktop launch (burning CPU and battery), and a permanent hung splash screen if `bridge.getState()` returns `{ success: false }`.
- **Recommended Solution:** Treat `seedStatus === 'failed'` as terminal in the `hadLocalData` branch (`else if (data.seedStatus !== 'failed') timer = setTimeout(...)`), and call `setReady(true)` when `!data` is returned.
- **Implementation Considerations:** Add unit tests to `apps/web/tests/use-desktop-init-ready.test.tsx` for both `hadLocalData: true` + `seedStatus: 'failed'` and `{ success: false }`.

---

### [AUD-081] Service Worker `cacheCovers()` Bypasses `MAX_ENTRIES` Eviction and Quota Handling
- **Finding ID:** `AUD-081`
- **Title:** Service Worker `cacheCovers()` Bypasses `MAX_ENTRIES` Eviction and Quota Error Handling
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/public/sw.js` (`cacheCovers`, L208–L223, specifically L216)
- **Description:** `cacheCovers(urls)` writes fetched cover responses directly via `await cache.put(url, response)` (`L216`) instead of calling the shared `put(cache, IMAGES_CACHE, url, response)` helper.
- **Root Cause:** Direct `cache.put()` bypassed the cache-trimming and quota-catching wrapper.
- **Impact:** Large libraries can grow `pm-images-v2` indefinitely past `MAX_ENTRIES[IMAGES_CACHE]` (3,000 entries) during background cover pre-caching and throw unhandled quota exceptions.
- **Recommended Solution:** Replace `await cache.put(url, response)` with `await put(cache, IMAGES_CACHE, url, response)`.
- **Implementation Considerations:** `put()` already handles quota errors cleanly and trims excess entries.

---

### [AUD-082] Incremental Patch Integrity Hashing Runs Synchronously Twice Per Boot on Electron Main Thread
- **Finding ID:** `AUD-082`
- **Title:** Incremental Patch Integrity SHA-256 Hashing Runs Synchronously Twice Per Boot on Electron Main Thread
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/desktop/src/main/app-patch.ts` (`computeInstalledPatchFilesSha256`, L162–L184; `readActivePatch`, L234–L323)
  - `apps/desktop/src/main/servers.ts` (L123)
  - `apps/desktop/src/main/updater.ts` (L323)
- **Description:** `readActivePatch()` recursively walks the unpacked incremental patch tree and synchronously reads + SHA-256 hashes every file (`fs.readFileSync`) on the Electron main thread. During every cold launch, `readActivePatch()` is invoked twice: first by `resolveServerPaths()` (`servers.ts:L123`) and again by `initUpdater()` (`updater.ts:L323`).
- **Root Cause:** `initUpdater()` does not reuse the verified patch record already computed during `startManagedServers()`.
- **Impact:** Doubles synchronous disk I/O and main-thread CPU blocking on every desktop startup whenever an incremental patch is installed, delaying window presentation.
- **Recommended Solution:** Pass the already-verified `ActivePatchRecord` from `startManagedServers()` into `initUpdater()` (or memoize per boot, invalidating on `activateStagedPatch` / `rollbackActivePatch`), and consider moving file hashing to async streaming I/O.
- **Implementation Considerations:** Ensure cache invalidation hooks fire on patch activation or rollback.

---

### [AUD-083] Unbounded Per-Line Length in Desktop `log-buffer.ts` Allows Memory Bloat and Large IPC Payloads
- **Finding ID:** `AUD-083`
- **Title:** Unbounded Per-Line Length in Desktop `log-buffer.ts` Allows Main-Process Memory Bloat and IPC Stalls
- **Status:** Potential Risk
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/desktop/src/main/log-buffer.ts` (`appendLog`, L13–L30)
- **Description:** `appendLog` caps the ring buffer at `MAX_LINES = 500`, but applies no per-line character or byte length limit.
- **Root Cause:** Only line count is bounded; oversized stdout/stderr lines from child servers (e.g., serialized JSON dumps, HTML error pages, or minified stack traces) are stored verbatim.
- **Impact:** A handful of multi-megabyte log lines can bloat main-process RAM and stall or fail `desktop:diagnostics:collect` IPC serialization.
- **Recommended Solution:** Truncate individual lines in `appendLog` to a fixed cap (e.g., 2,048 or 4,096 characters) with an explicit truncation suffix.
- **Implementation Considerations:** Preserve the prefix (and optionally tail) of long lines so stack-trace context remains useful.

---

### [AUD-084] Unbounded `jsonCache` Map in Suwayomi Engine Downloader
- **Finding ID:** `AUD-084`
- **Title:** Unbounded `jsonCache` Map Without TTL or Size Limit in Suwayomi Engine Downloader
- **Status:** Architectural Weakness
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/services/suwayomi/engine/download.ts` (`jsonCache`, `fetchJson`, L59, L121–L137)
- **Description:** `jsonCache` stores JSON responses from GitHub and Adoptium in an unbounded `Map<string, unknown>()` with neither a TTL nor a maximum entry count.
- **Root Cause:** Minimal caching map without expiration or eviction.
- **Impact:** Currently bounded by a small set of release URLs, but stale release metadata can persist indefinitely under rate limiting and any future parameterized queries would leak memory.
- **Recommended Solution:** Bound `jsonCache` to a small fixed cap (e.g., 32 entries) and store timestamps with a reasonable TTL while preserving rate-limit fallback behavior.
- **Implementation Considerations:** None.

---

### [AUD-085] Unbounded `sources` Health Map in `sourceHealth.service.ts`
- **Finding ID:** `AUD-085`
- **Title:** Unbounded `sources` Health Map Without Eviction or Uninstall Pruning in `sourceHealth.service.ts`
- **Status:** Potential Risk
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/services/sourceHealth.service.ts` (`sources`, `getOrCreate`, L16–L24)
- **Description:** `sources` is an in-memory `Map<string, SourceHealth>()` that allocates a new entry for every `sourceId` passed to `recordSourceAttempt()` or `recordSourceOperation()`, with no cap and no cleanup when extensions are uninstalled.
- **Root Cause:** Missing size bound and extension-uninstall eviction hook.
- **Impact:** Long-running servers with extension churn (or arbitrary `sourceId` strings reaching health recording) grow the map without bound and expose stale uninstalled entries via `GET /api/sources/health`.
- **Recommended Solution:** Enforce a cap (e.g., 500 entries) and export a `removeSourceHealth(sourceId)` helper invoked when extensions are uninstalled.
- **Implementation Considerations:** Low complexity; minimal runtime overhead.

---

### [AUD-086] Unterminated Client-Side Tesseract WASM Worker Retains 30–80+ MB RAM Indefinitely
- **Finding ID:** `AUD-086`
- **Title:** Unterminated Client-Side Tesseract WASM Worker Retains 30–80+ MB RAM Indefinitely in `page-ocr.ts`
- **Status:** Confirmed Bug
- **Category:** Performance, Resource Utilization, and Scalability
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/lib/page-ocr.ts` (`ocrWorker`, L344–L366)
- **Description:** `page-ocr.ts` lazily initializes a `tesseract.js` WASM worker (`jpn_vert`) and caches it in a module-level `worker` variable with no idle timeout or `terminate()` lifecycle hook.
- **Root Cause:** Singleton worker creation without idle teardown.
- **Impact:** After running client-side OCR even once, 30–80+ MB of WASM heap remains pinned in the browser/Electron renderer for the remainder of the session even after leaving the reader.
- **Recommended Solution:** Track an active-job counter and schedule an idle timeout (e.g., 3 minutes after the last `recognize()` completes) that calls `worker.terminate()` and resets `worker = null`.
- **Implementation Considerations:** Guard against terminating while an OCR job is active and cancel any pending idle timer when a new OCR request arrives.

---

## 10. Accessibility, Responsiveness, and Cross-Browser Compatibility

### [AUD-087] Settings Hash Sync Relies on Chromium-Only `window.navigation` API, Breaking Firefox and Safari
- **Finding ID:** `AUD-087`
- **Title:** Settings Hash Navigation Sync Relies on Chromium-Only `window.navigation` API, Breaking In-App Section Links in Firefox and Safari
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/app/settings/client.tsx` (`SettingsPageClient`, L111–L126)
- **Description:** `SettingsPageClient` listens to `window.navigation`'s `currententrychange` event to detect Next.js `<Link href="/settings#...">` hash transitions (since `history.pushState` does not fire `hashchange`). The Navigation API (`window.navigation`) is Chromium-only and `undefined` in Firefox and Safari.
- **Root Cause:** `(window as Window & { navigation?: EventTarget }).navigation` silently no-ops on non-Chromium browsers with no fallback mechanism.
- **Impact:** In Firefox and Safari, navigating between settings sections via in-app links (e.g., Command Palette `"Settings › Reader"` or links to `/settings#downloads` while already on `/settings`) changes the URL hash while leaving the rendered settings panel and sidebar highlight stuck on the previous section.
- **Recommended Solution:** Keep `hashchange` and `navigation?.addEventListener('currententrychange', ...)` as progressive enhancement, and add a cross-browser fallback (such as dispatching `projekt-manga:setting` from in-app navigators or syncing via query params / Next.js router state).
- **Implementation Considerations:** If adopting `useSearchParams()`, wrap `SettingsPageClient` in a `<Suspense>` boundary cleanly.

---

### [AUD-088] Disabled Settings `Field` Rows Only Apply `pointer-events-none`, Leaving Child Controls Keyboard-Focusable and Activatable
- **Finding ID:** `AUD-088`
- **Title:** Disabled Settings `Field` Rows Only Apply `pointer-events-none`, Leaving Child Controls Keyboard-Focusable and Activatable
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/web/src/components/settings/field-controls.tsx` (`Field`, L142–L160)
- **Description:** When `<Field disabled>` renders in non-compact mode, it adds `pointer-events-none opacity-45` and `aria-disabled={true}` to the outer wrapper `<div>`, without disabling descendant `<button>`, `<input>`, or `<ToggleSwitch>` controls or applying the HTML `inert` attribute.
- **Root Cause:** CSS `pointer-events-none` suppresses mouse/touch input only, leaving keyboard focus and activation intact.
- **Impact:** Keyboard and screen-reader users can Tab into visually dimmed, `aria-disabled="true"` settings controls and toggle them via Space/Enter.
- **Recommended Solution:** Apply `inert={disabled || undefined}` (supported natively in React 19) to the control container when `disabled` is true, or propagate `disabled` via React context to `FieldInput`, `ToggleSwitch`, `Select`, and `ActionButton`.
- **Implementation Considerations:** Confirm `SettingsPageClient`'s settings-search `focus()` helper (which inspects `[aria-disabled="true"]`) still announces disabled settings when navigated to via search.

---

### [AUD-089] Auto-Hidden `PlayerControls` HUD Remains Keyboard-Focusable Without `inert` or Focus-Wake
- **Finding ID:** `AUD-089`
- **Title:** Hidden `PlayerControls` HUD Remains Keyboard-Focusable (`inert` / `aria-hidden` Missing)
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/components/player/player-controls.tsx` (`PlayerControls`, L286–L295)
- **Description:** When `visible` is `false` (HUD auto-hidden during anime playback), `PlayerControls` applies `opacity-0 pointer-events-none` without setting `inert` or `aria-hidden="true"` — and without waking the HUD on keyboard focus.
- **Root Cause:** Visual/pointer hiding was added without accessibility/focus-management parity (unlike `reader/[id]/client.tsx:L605–L606`, which sets both `inert={chromeHidden}` and `aria-hidden={chromeHidden || undefined}`).
- **Impact:** Keyboard and screen-reader users can Tab across completely invisible player buttons (Play, Skip Intro, Volume, Speed, Settings, Fullscreen) with no visible focus indicator and activate controls blindly.
- **Recommended Solution:** Attach `onFocusCapture={wakeHud}` to `PlayerControls` so Tabbing into the player immediately reveals the HUD (preferred for video players), or set `inert={!visible}` and `aria-hidden={!visible || undefined}` whenever hidden.
- **Implementation Considerations:** Waking the HUD via `onFocusCapture` gives keyboard-only users seamless access to playback controls without needing a mouse movement first.

---

### [AUD-090] History Row Remove Button Is Invisible (`opacity-0`) on Touch Devices
- **Finding ID:** `AUD-090`
- **Title:** History Row Remove Button Remains Invisible (`opacity-0`) on Touch Devices Despite Touch-Target Sizing
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/history/client.tsx` (`SingleRow`, L326–L333; `GroupedRow`, L401–L408)
- **Description:** The per-row `"Remove from history"` button applies `opacity-0 ... group-hover:opacity-100 focus-visible:opacity-100` alongside `pointer-coarse:size-11`. Because touch screens (`pointer: coarse`) do not trigger `:hover`, the button stays completely invisible (`opacity-0`) on phones and tablets.
- **Root Cause:** Missing `pointer-coarse:opacity-100` utility class (even though `pointer-coarse:size-11` was explicitly added for touch targets).
- **Impact:** Mobile and tablet users cannot see or discover per-row history deletion without opening the bulk Clear History dialog.
- **Recommended Solution:** Add `pointer-coarse:opacity-100` to the remove button in both `SingleRow` and `GroupedRow`.
- **Implementation Considerations:** Consider also making `ProgressRow`'s fixed `w-40` responsive (`w-24 sm:w-40`) so narrow mobile viewports do not crowd the Resume and Remove buttons.

---

### [AUD-091] Discover Source Filter Input Suppresses Focus Outline With No `focus-within` Indicator
- **Finding ID:** `AUD-091`
- **Title:** Discover Source Filter Input Removes Focus Outline (`outline-none`) With No Container `focus-within` Indicator
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/discover/client.tsx` (`DiscoverPageClient`, L773–L794)
- **Description:** The `headerSearch` `<input type="search">` sets `outline-none` (`L781`), while its pill wrapper `<div>` (`L773`) applies no `focus-within:border-primary` or `focus-within:ring-2` styling.
- **Root Cause:** Native browser focus outline was stripped on the inner input without transferring focus styling to the outer wrapper (WCAG 2.4.7 Focus Visible failure).
- **Impact:** Keyboard users tabbing into the Discover source filter receive zero visual feedback showing focus location.
- **Recommended Solution:** Add `focus-within:border-primary/60 focus-within:ring-2 focus-within:ring-ring/40` to the wrapper `<div>`.
- **Implementation Considerations:** Audit any other custom pill search inputs in Discover for the same missing `focus-within` ring.

---

### [AUD-092] Custom Sign-In/Register `tablist` Lacks Roving `tabIndex`, Arrow-Key Navigation, and `aria-labelledby`
- **Finding ID:** `AUD-092`
- **Title:** Custom Sign-In/Register `tablist` Lacks Roving `tabIndex`, Arrow-Key Navigation, and `aria-labelledby` on `tabpanel`
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/components/settings/account-panel.tsx` (`SignedOutAccount`, L213–L253)
- **Description:** `SignedOutAccount` hand-rolls `role="tablist"` with two `role="tab"` buttons (`Create account` and `Sign in`) and a `role="tabpanel"`. The tabs omit `id` attributes, roving `tabIndex` (`0` active / `-1` inactive), and Left/Right arrow-key switching, while the `tabpanel` lacks `aria-labelledby`.
- **Root Cause:** Custom ARIA tab markup was written manually instead of reusing the Radix-backed `@/components/ui/tabs` or `SegmentedTabs` component.
- **Impact:** Screen-reader and keyboard users do not get compliant WAI-ARIA Tabs navigation or tab-to-panel association.
- **Recommended Solution:** Replace the hand-rolled tablist with `@/components/ui/tabs` (or `SegmentedTabs`) for automatic ARIA wiring and keyboard handling.
- **Implementation Considerations:** Drop-in component replacement.

---

### [AUD-093] `SelectMenu` Indicates Active Selection by Color Alone and Uses `aria-current` on `menuitem`
- **Finding ID:** `AUD-093`
- **Title:** `SelectMenu` Communicates Active Selection by Color Alone and Uses `aria-current` on `menuitem`
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/components/ui/select-menu.tsx` (`SelectMenu`, L70–L90)
- **Description:** `SelectMenu` (reused across Settings panels, filter bars, and sort menus) differentiates the selected option solely via `text-primary` color (no checkmark icon or weight change — WCAG 1.4.1 Use of Color) and attaches `aria-current="true"` to generic `DropdownMenuItem` (`role="menuitem"`) instead of using `DropdownMenuRadioGroup` / `DropdownMenuRadioItem` (`aria-checked`).
- **Root Cause:** Built atop generic `DropdownMenuItem` rather than Radix's radio-item primitives.
- **Impact:** Color-blind and screen-reader users cannot reliably identify which option is currently active in the open dropdown.
- **Recommended Solution:** Switch to `DropdownMenuRadioGroup` + `DropdownMenuRadioItem` and render a visible `<Check />` indicator alongside `text-primary`.
- **Implementation Considerations:** Check menu width and horizontal alignment across all callers (Bookmarks sort, Settings `Select`, Year picker).

---

### [AUD-094] Missing Skip-to-Content Link in `AppShell` and Unlabeled `<nav>` Landmark in `FloatingNav`
- **Finding ID:** `AUD-094`
- **Title:** Missing Skip-to-Content Link in `AppShell` and Unlabeled `<nav>` Landmark in `FloatingNav`
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/app-shell.tsx` (L268–L277)
  - `apps/web/src/components/floating-nav.tsx` (L206)
- **Description:** (1) `AppShell` renders `<FloatingNav />` followed by `<main>` with no skip-to-content link and no `id` target on `<main>`, forcing keyboard users to tab through every navigation item, search button, notifications, downloads, and settings link on every route. (2) `FloatingNav`'s `<nav>` (`L206`) lacks an `aria-label` (e.g., `aria-label="Primary"`), leaving it indistinguishable from secondary `<nav>` landmarks on pages such as Settings.
- **Root Cause:** Standard WCAG 2.4.1 bypass-block link and landmark labeling were omitted from the root layout shell.
- **Impact:** Tedious keyboard navigation and ambiguous screen-reader landmark lists across the entire web application.
- **Recommended Solution:** Add a visually hidden skip link (`<a href="#main-content" className="sr-only focus:not-sr-only ...">Skip to content</a>`) as the first focusable node in `AppShell` targeting `<main id="main-content">`, and add `aria-label="Primary"` to `<nav>` in `FloatingNav`.
- **Implementation Considerations:** Style the focused skip link with high contrast and `z-[60]` so it renders cleanly above `FloatingNav` (`z-50`).

---

### [AUD-095] About Resource Links Use Ambiguous Identical `"Open"` Link Text Without `aria-label`
- **Finding ID:** `AUD-095`
- **Title:** About Resource Links Use Ambiguous Identical `"Open"` Text Without `aria-label`
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/settings/about-panel.tsx` (`AboutPanel`, L155–L167)
- **Description:** All three external resource links (`Source code`, `Report a problem`, `Releases`) render identical link text `"Open"` with no `aria-label` giving destination context, and the `<ExternalLink />` icon inside `RESOURCE_LINKS` lacks `aria-hidden="true"` (unlike `L205`).
- **Root Cause:** Generic link text in `RESOURCE_LINKS.map` without accessible name disambiguation (WCAG 2.4.4 Link Purpose).
- **Impact:** Screen-reader users navigating by link list hear `"Open"`, `"Open"`, `"Open"` without knowing which destination each link opens.
- **Recommended Solution:** Add `aria-label={`Open ${label} (opens in new tab)`}` and `aria-hidden="true"` on the `<ExternalLink />` icon.
- **Implementation Considerations:** None.

---

### [AUD-096] `UpcomingPageClient` Calendar Scroll Ignores `prefers-reduced-motion`
- **Finding ID:** `AUD-096`
- **Title:** `UpcomingPageClient` Calendar `scrollIntoView` Ignores `prefers-reduced-motion`
- **Status:** Confirmed Bug
- **Category:** Accessibility, Responsiveness, and Cross-Browser Compatibility
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/app/upcoming/client.tsx` (`UpcomingPageClient`, L75–L78)
- **Description:** Clicking a day in `<Calendar>` unconditionally invokes `scrollIntoView({ behavior: 'smooth', block: 'start' })` without honoring `prefers-reduced-motion: reduce`, and provides no feedback when clicking a day with no scheduled releases.
- **Root Cause:** Hardcoded `behavior: 'smooth'` without checking the user's reduced-motion media query.
- **Impact:** Triggers unwanted smooth-scrolling motion for vestibular-sensitive users.
- **Recommended Solution:** Use `window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'` in `onDayClick`.
- **Implementation Considerations:** None.

---

## 11. Missing Features and Incomplete Implementations

### [AUD-097] Missing Server-Side Bulk History Deletion Endpoint
- **Finding ID:** `AUD-097`
- **Title:** Missing Server-Side Bulk History Deletion Endpoint (`DELETE /api/history/bulk` or `DELETE /api/history`)
- **Status:** Missing Feature
- **Category:** Missing Features and Incomplete Implementations
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/routes/history.route.ts`
  - `apps/web/src/app/history/client.tsx` (`scheduleRemove`, L157–L180; `confirmClear`, L575–L580)
- **Description:** The backend exposes only single-entry deletion (`DELETE /api/history/:history_id`) with no bulk or range-based history clearing endpoint, forcing the web client's "Clear History" action to issue N individual HTTP delete requests (`AUD-076`).
- **Root Cause:** Bulk deletion was never added to `history.route.ts` or `@projekt-manga/api-client`.
- **Impact:** Clearing large reading histories triggers client connection saturation, server rate-limit pressure, and N separate SQLite write transactions instead of one atomic tombstone update.
- **Recommended Solution:** Add a validated bulk history deletion endpoint (e.g., `POST /api/history/delete-many` accepting `{ ids: string[] }` or `DELETE /api/history` with optional date/all scope) that tombstones matching rows in a single SQLite transaction, and wire `history/client.tsx` to use it.
- **Implementation Considerations:** Ensure bulk deletes respect ownership scoping (`user_id`), emit sync tombstones (`deleted_at`, `sync_updated_at`), and update `apps/server/openapi.yaml` (`AUD-054`).

---

### [AUD-098] Incomplete Internationalization (i18n): Disabled "Interface language" Selector Stub
- **Finding ID:** `AUD-098`
- **Title:** Incomplete Internationalization (i18n): Disabled "Interface language" Selector Stub and Hardcoded `<html lang="en">`
- **Status:** Missing Feature
- **Category:** Missing Features and Incomplete Implementations
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/settings/account-panel.tsx` (L433–L437)
  - `apps/web/src/app/layout.tsx` (L48: `<html lang="en" ...>`)
- **Description:** `AccountPanel` renders a permanently disabled `"Interface language"` settings row displaying `"Only English strings ship today"` with an explicit inline TODO comment on `L434`: `{/* TODO: wire up once translated strings exist; there is nothing to switch to. */}`. The root HTML element in `layout.tsx:L48` is likewise hardcoded to `lang="en"`, and all UI strings are inline English literals across components.
- **Root Cause:** UI localization scaffolding was planned in Settings without an i18n runtime or message catalog.
- **Impact:** Non-English users (particularly readers translating manga into non-English target languages) see a visibly disabled placeholder control in Account settings with no localization path.
- **Recommended Solution:** Either remove/hide the placeholder field until an i18n framework (e.g., `next-intl`) and locale catalogs are introduced, or implement a structured message catalog with dynamic `<html lang>` binding.
- **Implementation Considerations:** Keep interface localization clearly distinct from manga translation target language settings.

---

### [AUD-099] Missing Server-Side Account Profile Update Endpoint (`PATCH /api/auth/me`)
- **Finding ID:** `AUD-099`
- **Title:** Missing Server-Side Account Profile Update Endpoint (`PATCH /api/auth/me`)
- **Status:** Missing Feature
- **Category:** Missing Features and Incomplete Implementations
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/routes/auth.route.ts`
  - `apps/web/src/components/settings/account-panel.tsx` (`SignedInAccount`, L342–L349; `AccountPanel`, L376)
- **Description:** Registered accounts store `display_name` on the server user record, and `AccountPanel` displays `user.display_name` with top precedence, yet no `PATCH /api/auth/me` endpoint exists for a signed-in user to update their server-side `display_name`. This directly motivates the broken local Display Name UX reported in `AUD-003`.
- **Root Cause:** Auth endpoints cover registration, login, logout, password change, and account deletion, but omit profile metadata updates.
- **Impact:** Signed-in users cannot change the display name stored on their account across devices.
- **Recommended Solution:** Add an authenticated `PATCH /api/auth/me` route validating `{ display_name }` via Zod, persist it to `user.display_name`, return the updated user payload, and wire `SignedInAccount` to update it directly.
- **Implementation Considerations:** Invalidate the session query cache on success and document the endpoint in `openapi.yaml`.

---

### [AUD-100] No Code Coverage Collection or Threshold Enforcement in Vitest or CI
- **Finding ID:** `AUD-100`
- **Title:** No Automated Code Coverage Collection or Threshold Enforcement in Vitest or CI
- **Status:** Missing Feature
- **Category:** Missing Features and Incomplete Implementations
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/vitest.config.ts` (L1–L18)
  - `apps/server/vitest.integration.config.ts` (L1–L21)
  - `.github/workflows/ci.yml` (L67–L129)
- **Description:** Neither server Vitest config defines `test.coverage`, and `.github/workflows/ci.yml` never collects, uploads, or checks test coverage across workspaces.
- **Root Cause:** Coverage instrumentation was never configured in Vitest or CI.
- **Impact:** Coverage regressions on security- and data-critical modules (auth, SSRF guard, migrations, backup/restore, service worker) go unnoticed during PR reviews.
- **Recommended Solution:** Add `@vitest/coverage-v8`, configure coverage reporting across `apps/server`, `apps/web`, and `apps/desktop`, and publish CI summaries with initial non-blocking baselines followed by targeted thresholds on critical utilities/services.
- **Implementation Considerations:** `@vitest/coverage-v8` adds minimal runtime overhead in Node 25+.

---

## 12. Existing Feature Enhancements and Improvement Opportunities

### [AUD-101] Redundant 5× Rebuild of Shared Workspace Packages During `npm run typecheck`
- **Finding ID:** `AUD-101`
- **Title:** Redundant 5× Rebuild of `@projekt-manga/types` (and Repeated Shared Builds) During `npm run typecheck`
- **Status:** Enhancement
- **Category:** Existing Feature Enhancements and Improvement Opportunities
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `package.json` (L18, L24: `"typecheck": "npm run typecheck --workspaces"`)
  - `apps/desktop/package.json` (`pretypecheck`), `apps/extensions/package.json` (`pretypecheck`, `prebuild`), `apps/server/package.json` (`pretypecheck`, `build:deps`), `apps/web/package.json` (`pretypecheck`)
- **Description:** Executing `npm run typecheck` runs cleanly (exit 0) in 66 seconds, but the captured command output reveals that `@projekt-manga/types` is compiled **5 separate times** (and `@projekt-manga/schemas` and `@projekt-manga/extensions` multiple times) during a single monorepo typecheck because each workspace's `pretypecheck` script unconditionally invokes `npm run build:shared` or `npm run build:deps`.
- **Root Cause:** No TypeScript project references (`tsc -b`) or workspace task orchestrator (or top-level build-once-then-typecheck ordering).
- **Impact:** Unnecessarily slow developer feedback loops and wasted CI runner minutes on every push and PR.
- **Recommended Solution:** Either adopt TypeScript Project References (`composite: true` + `tsc -b` at the root) or update root `"typecheck"` to run `npm run build:shared && npm run build --workspace=@projekt-manga/extensions` once followed by `tsc --noEmit` across workspaces without triggering per-workspace `pretypecheck` rebuilds.
- **Implementation Considerations:** Preserve standalone `npm run typecheck --workspace=<app>` usability (e.g., via a separate `typecheck:only` script called by the root orchestrator).

---

### [AUD-102] `changePassword` Does Not Rotate the Active Session Token
- **Finding ID:** `AUD-102`
- **Title:** `changePassword` Revokes Other Sessions But Does Not Rotate the Active Session Token
- **Status:** Enhancement
- **Category:** Existing Feature Enhancements and Improvement Opportunities
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/services/auth.service.ts` (`changePassword`, L326–L343)
- **Description:** `changePassword` deletes other user sessions (`deleteAllExcept`) while leaving the caller's current session token unchanged.
- **Root Cause:** Minimal session-revocation design keeping the active session row intact.
- **Impact:** If the current session cookie/token was leaked or captured prior to a password reset, changing the password does not invalidate that token.
- **Recommended Solution:** Rotate the active session on password change: mint a fresh session token, issue a new cookie via `writeSessionCookie(res, newToken)`, and revoke all prior sessions (including the old current one).
- **Implementation Considerations:** Ensure desktop and API clients seamlessly receive the refreshed `Set-Cookie` header.

---

### [AUD-103] Authentication Rate Limiting Is IP-Only With No Per-Account/Email Throttling
- **Finding ID:** `AUD-103`
- **Title:** Authentication Rate Limiting Is IP-Only With No Per-Email/Account Throttling
- **Status:** Enhancement
- **Category:** Existing Feature Enhancements and Improvement Opportunities
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/routes/auth.route.ts` (`authRateLimit`, L19–L25)
- **Description:** `authRateLimit` throttles authentication requests strictly by `req.ip` (20 attempts per 15 minutes), with no per-email failure counter or progressive backoff.
- **Root Cause:** Single IP-keyed rate limiter without account-level brute-force tracking.
- **Impact:** On public/self-hosted deployments, distributed credential-stuffing attacks rotating across multiple source IPs can target a single account email without triggering per-account throttling.
- **Recommended Solution:** Add a secondary per-normalized-email failure limiter or progressive backoff on failed logins while keeping generic error responses to prevent account enumeration.
- **Implementation Considerations:** Avoid permanent account lockouts that enable targeted DoS; use bounded time-window throttling or exponential delay.

---

## 13. Edge Cases, Validation, Error Handling, and Failure Scenarios

### [AUD-104] Unhandled Rejection in `seedWhenServerIsUp` When Local Desktop SQLite Cache Fails to Open
- **Finding ID:** `AUD-104`
- **Title:** Unhandled Rejection in `seedWhenServerIsUp` When Local Desktop SQLite Cache Fails to Open
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `apps/desktop/src/main/index.ts` (`seedWhenServerIsUp`, L129–L138, L183, L191–L195)
- **Description:** If `getDb()` throws during startup (`L129–L138`) and the user clicks `"Open anyway"` in `reportLocalCacheFailure`, startup proceeds and invokes `void seedWhenServerIsUp()` (`L183`). Inside `seedWhenServerIsUp`, `L194` calls `markLocalDataPresence(localStore.listLibrary().length > 0)` outside any `try/catch` block.
- **Root Cause:** `localStore.listLibrary()` calls `getDb()`, which throws immediately before entering the `try/catch` loop at `L197–L215`.
- **Impact:** Triggers an `unhandledRejection` in the Electron main process, skips `markSeedStarted()` and `markSeedFailed()`, and leaves `init-state` wedged (compounding `AUD-080`).
- **Recommended Solution:** Guard `seedWhenServerIsUp()` with a `localDbAvailable` flag (or wrap `L194` in `try/catch` and call `markSeedFailed()` on error).
- **Implementation Considerations:** Verify the renderer's `ServerStartingScreen` and `useDesktopInitReady` (`AUD-080`) transition cleanly to ready when `localDbAvailable` is `false`.

---

### [AUD-105] `decryptToken` Omits Segment Count Check, Mishandles Empty Ciphertext, and Leaks Raw Crypto Exceptions as HTTP 500
- **Finding ID:** `AUD-105`
- **Title:** `decryptToken` Omits Segment Count Validation, Mishandles Empty Ciphertext, and Leaks Raw Crypto Exceptions as HTTP 500
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/utils/tokenCrypto.ts` (`decryptToken`, L50–L65)
- **Description:** `decryptToken` splits `stored` on `:` and checks `if (!ivB64 || !authTagB64 || !ciphertextB64)` without asserting `parts.length === 3`. It also rejects empty ciphertext (which is valid AES-GCM output for an empty plaintext), and fails to wrap `createDecipheriv` / `decipher.final()` in `try/catch`, letting raw Node.js crypto exceptions escape when a token is corrupted or `TOKEN_ENCRYPTION_KEY` was rotated.
- **Root Cause:** Incomplete input validation and missing structured error translation around AES-GCM decryption.
- **Impact:** Corrupted database records or key rotation produce unhandled HTTP 500 errors and noisy `api.unhandled_error` traces instead of an actionable `ServiceUnavailableError`.
- **Recommended Solution:** Enforce `parts.length === 3` and non-empty `ivB64`/`authTagB64`, and catch crypto failures to throw `ServiceUnavailableError('Failed to decrypt stored credential — verify TOKEN_ENCRYPTION_KEY')`.
- **Implementation Considerations:** Never include raw keys, IVs, auth tags, or ciphertexts in error messages or logs.

---

### [AUD-106] SSE Download Event Stream Lacks `res.write` Guards and Leaks Timers/Listeners on Shutdown
- **Finding ID:** `AUD-106`
- **Title:** SSE Download Event Stream Lacks `res.write` Guards and Leaks Heartbeat Timers/Listeners on Shutdown
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/src/routes/download-events.route.ts` (`GET /events`, `closeAllDownloadEventClients`, L40–L75)
- **Description:** `onProgress`, `onComplete`, `onFailed`, and the 15-second `heartbeat` interval invoke `res.write(...)` without checking `res.writableEnded || res.destroyed` or catching write errors. Moreover, `closeAllDownloadEventClients()` calls `client.end()` and `clients.clear()` without clearing per-client `heartbeat` intervals or detaching `downloadWorker` event listeners.
- **Root Cause:** Cleanup logic exists only inside `_req.on('close', ...)`, and `clients` tracks bare `Response` handles instead of cleanup callbacks.
- **Impact:** Abrupt client disconnects or graceful server shutdown (`AUD-040`) can emit unhandled stream-write errors and leave active `setInterval` timers or listener leaks keeping the event loop alive.
- **Recommended Solution:** Register an idempotent `cleanup()` closure per client (clearing `heartbeat`, removing `downloadWorker` listeners, decrementing `perClient`, and ending `res`), call it from both `_req.on('close')` and `closeAllDownloadEventClients()`, guard every `res.write` with `if (res.writableEnded || res.destroyed) return;`, and call `heartbeat.unref?.()`.
- **Implementation Considerations:** Add unit tests covering abrupt disconnect and `closeAllDownloadEventClients()`.

---

### [AUD-107] `Orchestrator.reportBan` Drops Async Rotation Promise & `emergencyRotate` Desynchronizes Session Fingerprint
- **Finding ID:** `AUD-107`
- **Title:** `Orchestrator.reportBan` Drops Async Rotation Promise and `emergencyRotate` Desynchronizes Session Fingerprint
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/extensions/features/Orchestrator.ts` (`reportBan`, `emergencyRotate`, L164–L195)
  - `apps/extensions/features/SessionManager.ts` (`rotateSession`, L212–L233)
- **Description:** `reportBan()` calls `this.emergencyRotate(context)` without `await` or `.catch()`, discarding both the rotated `AntiDetectionContext` and any rejection. Inside `emergencyRotate()`, `L183` generates `newFingerprint`, `L185` calls `sessionManager.rotateSession(newProxy?.url || null)` (which reuses the *old* session's fingerprint rather than `newFingerprint`), and `L187` rotates `newProfile` independently without regenerating `newFingerprint` from `newProfile`.
- **Root Cause:** Fire-and-forget async call in `reportBan()`, and mismatched parameter ordering between `rotateSession()` and `generateFingerprint()`.
- **Impact:** Unhandled promise rejections on rotation failures, and post-rotation requests where `newSession.fingerprint`, `newFingerprint`, and `newProfile.userAgent` contradict each other — increasing anti-bot detection rates.
- **Recommended Solution:** Rotate `newProfile` first, generate `newFingerprint = fingerprintManager.generateFingerprint(newProfile)`, pass `newFingerprint` into `rotateSession(proxyUrl, newFingerprint)` (and pass `context.proxy?.url` to `ProxyManager.rotateOnDetection` — `AUD-029`), and either `await`/return or `.catch()` the rotation promise inside `reportBan()`.
- **Implementation Considerations:** Keep the new `fingerprint` parameter optional on `rotateSession` for backward compatibility.

---

### [AUD-108] Premature Window Close in `openSourceBrowser` Hangs `closed` Promise and Leaks Session Listeners
- **Finding ID:** `AUD-108`
- **Title:** Premature Window Close in `openSourceBrowser` Hangs `closed` Promise and Leaks Session Listeners and `windowsBySource` Entry
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/desktop/src/main/source-browser.ts` (`runWindow`, L425–L434, L454–L460)
- **Description:** `runWindow` inserts `windowsBySource.set(source.source_key, win)` (`L425`), attaches `rewriteIdentityHeaders(ses, identity)` (`L427`), and then awaits `disguiseWindow(win, identity, hidden)` (`L428`, which awaits `win.loadURL('about:blank')`). Only *after* `disguiseWindow` resolves does it register `win.once('closed', ...)` (`L430`, `L454`).
- **Root Cause:** Asynchronous `await` occurs between `BrowserWindow` creation and registering the `closed` cleanup listener.
- **Impact:** If the user or OS closes the window while `disguiseWindow` is awaiting `loadURL`/CDP setup, the `closed` event fires before listeners attach — causing `await closed` (`L459`) to hang forever, locking `openWindows.get(sourceId)` permanently until app restart, retaining a destroyed window in `windowsBySource`, and leaking `will-download` / `webRequest` listeners on the persistent session partition.
- **Recommended Solution:** Create the `closed` promise and attach cleanup handlers immediately after `new BrowserWindow(...)` before any `await`, and bail out cleanly if `win.isDestroyed()` after `disguiseWindow` resolves.
- **Implementation Considerations:** Ensure `stopDisguise()` is idempotent whether invoked before or after `disguiseWindow` completes.

---

### [AUD-109] Service Worker `cache-assets` Handler Calls `new URL()` Unguarded, Aborting Entire Batch on One Malformed URL
- **Finding ID:** `AUD-109`
- **Title:** Service Worker `cache-assets` Message Handler Calls `new URL()` Without `try/catch`, Aborting Batch on Malformed URL
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/public/sw.js` (`message` listener `cache-assets`, L98–L113, specifically L106)
- **Description:** Inside the `cache-assets` message handler, `data.urls.filter((url) => typeof url === 'string' && new URL(url).origin === self.location.origin)` (`L106`) invokes `new URL(url)` without a `try/catch`.
- **Root Cause:** Assumed every string element in `data.urls` is a valid absolute URL.
- **Impact:** A single relative or malformed string in `data.urls` throws a synchronous `TypeError`, rejecting `event.waitUntil(...)` and aborting offline caching for every valid static asset in that batch.
- **Recommended Solution:** Wrap URL parsing in a helper `isSameOriginUrl(raw)` that returns `false` on `try/catch` failure (or resolves relative to `self.location.origin`).
- **Implementation Considerations:** Cover this edge case in the new Service Worker test suite (`AUD-120`).

---

### [AUD-110] Overly Strict `!rel.startsWith('..')` Containment Checks Reject Legitimate Filenames Beginning With `..`
- **Finding ID:** `AUD-110`
- **Title:** Overly Strict `!rel.startsWith('..')` Checks Reject Legitimate Filenames Beginning With `..`
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/services/download.service.ts` (`isPathInside`, L183–L186)
  - `apps/server/src/services/downloadRestore.service.ts` (`isWithin`, L80–L83)
  - `apps/server/src/services/suwayomi/engine/unpack.ts` (`checkLinks`, L59)
- **Description:** All three helpers test path containment using `!rel.startsWith('..')` instead of `rel !== '..' && !rel.startsWith('..' + path.sep)`.
- **Root Cause:** Hand-rolled containment checks duplicated across three files instead of sharing the correct predicate already implemented in `downloadPathPolicy.ts:L5–L11`.
- **Impact:** Legitimate manga titles or folder names whose sanitized form begins with `..` (e.g., `...And Then`) are falsely rejected as path-traversal attacks during downloads, restores, or archive inspection.
- **Recommended Solution:** Extract and share one canonical `isContainedPath(base, target)` utility using `rel !== '..' && !rel.startsWith(\`..\${path.sep}\`) && !path.isAbsolute(rel)`.
- **Implementation Considerations:** Preserve `rel !== ''` where the base directory itself must be disallowed.

---

### [AUD-111] `SessionManager.saveToStorage` Concurrent Writes Race on Shared PID-Only `.tmp` File
- **Finding ID:** `AUD-111`
- **Title:** `SessionManager.saveToStorage` Concurrent Writes Race on Shared PID-Only `.tmp` File
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/extensions/features/SessionManager.ts` (`saveToStorage`, L235–L252)
- **Description:** `saveToStorage()` writes serialized sessions to `${filePath}.${process.pid}.tmp` and atomically renames it over `sessions.json`. Overlapping calls (e.g., periodic autosave colliding with `shutdown()` or manual save) write to and rename the exact same temporary filename concurrently.
- **Root Cause:** Temporary filename lacks a unique per-write nonce and writes are not serialized.
- **Impact:** Concurrent saves can fail with `ENOENT` on `fs.rename()` or leave truncated JSON.
- **Recommended Solution:** Append `crypto.randomUUID()` to the temp filename and/or serialize `saveToStorage()` through a promise chain, cleaning up the temp file on failure.
- **Implementation Considerations:** None.

---

### [AUD-112] `childMemory.residentBytes` Fails Silently on Non-English Windows Locales
- **Finding ID:** `AUD-112`
- **Title:** `childMemory.residentBytes` Silently Fails on Non-English Windows Locales, Disabling 1 GB Sandbox Watchdog
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/extensions/sandbox/childMemory.ts` (`residentBytes`, L22–L30)
  - `apps/extensions/sandbox/spawnSandboxedSource.ts` (memory watchdog, L607–L615)
- **Description:** On Windows, `residentBytes()` parses `tasklist /FI "PID eq ..." /FO CSV /NH` using the hardcoded English unit regex `/\"([\d.,\s]+) K\"/`. Localized Windows installations emit localized units (e.g., `Ko` in French, `КБ` in Russian), causing the regex to return `null`.
- **Root Cause:** Locale-dependent `tasklist` string matching.
- **Impact:** The 1 GB resident-memory sandbox watchdog silently stops enforcing memory ceilings on non-English Windows systems.
- **Recommended Solution:** Parse the last CSV field (`/"([^"]+)"\s*$/`) and strip non-digits regardless of localized suffix (treating the value as kilobytes), or query `WorkingSetSize` via PowerShell/WMI.
- **Implementation Considerations:** Preserve `timeout: 5000` and `windowsHide: true`.

---

### [AUD-113] `scripts/release-notes.mjs` Crashes With Unhandled `TypeError` When Windows Installer Is Missing
- **Finding ID:** `AUD-113`
- **Title:** `scripts/release-notes.mjs` Crashes With Unhandled `TypeError` If Windows Installer Artifact Is Absent
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `scripts/release-notes.mjs` (`renderNotes`, L33–L38)
- **Description:** Line 37 directly accesses `files.find((file) => file.name === installer).sha256` without verifying that `.find()` returned a match.
- **Root Cause:** Unchecked nullable `.find()` dereference.
- **Impact:** If installer artifact naming drifts or a Linux-only release directory is passed, the release script aborts with an opaque `TypeError: Cannot read properties of undefined (reading 'sha256')`.
- **Recommended Solution:** Check `const win = files.find(...)` and throw a clear error naming the expected `installer` filename alongside the actual filenames found.
- **Implementation Considerations:** None.

---

### [AUD-114] `findFreePort()` Has TOCTOU Race Condition on Desktop Server Startup
- **Finding ID:** `AUD-114`
- **Title:** `findFreePort()` Has TOCTOU Port-Claim Race Condition on Desktop Server Startup
- **Status:** Potential Risk
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/desktop/src/main/servers.ts` (`findFreePort`, `listenOnce`, L67–L92; `startServers`, L250–L252)
- **Description:** `findFreePort()` binds a temporary TCP server on `127.0.0.1:0`, closes it, and passes that port to the child API/web process. Another local process can claim the port in the window before the child calls `listen()`. Additionally, `if (apiPort === webPort) apiPort = await findFreePort();` retries only once.
- **Root Cause:** Ephemeral probe-then-close pattern without retry on `EADDRINUSE`.
- **Impact:** Rare intermittent cold-start failures when another process claims the probed port during launch.
- **Recommended Solution:** Convert the equality check to a loop (`while (apiPort === webPort)`) and add a single automatic retry in `startServers()` if a child exits immediately with `EADDRINUSE`.
- **Implementation Considerations:** Because Next.js standalone requires `PORT` via environment variable upfront, retry-on-`EADDRINUSE` works uniformly for both API and web servers.

---

### [AUD-115] `ServerStatus` Health Re-Check Lacks `AbortController` and Leaves Button Enabled While In-Flight
- **Finding ID:** `AUD-115`
- **Title:** `ServerStatus` Health Re-Check Lacks `AbortController` and Leaves `"Re-check"` Button Enabled While In-Flight
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/settings/about-panel.tsx` (`ServerStatus`, L52–L108)
- **Description:** `ServerStatus.check()` invokes `getHealth()` without an `AbortController` and does not disable the `"Re-check"` button while `health.state === 'checking'`.
- **Root Cause:** Missing in-flight guard and unmount abort controller.
- **Impact:** Rapid clicks launch overlapping health requests that can settle out of order or update state after component unmount.
- **Recommended Solution:** Store an `AbortController` ref (aborted on unmount and before each new check) and pass `disabled={health.state === 'checking'}` to the `"Re-check"` button.
- **Implementation Considerations:** None.

---

### [AUD-116] `ExtensionsPanel` Leaves `Remove` Button Enabled While `busy` and Uses Non-Destructive Error Toasts
- **Finding ID:** `AUD-116`
- **Title:** `ExtensionsPanel` Leaves `Remove` Trigger Enabled While Repository Is `busy` and Uses Non-Destructive Error Toasts
- **Status:** Confirmed Bug
- **Category:** Edge Cases, Validation, Error Handling, and Failure Scenarios
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/settings/extensions-panel.tsx` (`ExtensionsPanel`, L60–L82, L198–L229)
- **Description:** (1) The `Remove` trigger (`L208`) omits `disabled={busy}` (only `Refresh` is disabled while `busy`), allowing a user to initiate deletion while a refresh or delete is already running. (2) Error toasts in `handleRefreshRepo` (`L66`) and `handleDeleteRepo` (`L78`) omit `variant: 'destructive'`.
- **Root Cause:** Minor oversights during settings panel refactoring.
- **Impact:** Possible concurrent refresh/delete race on the same extension repository, and inconsistent visual styling for failure notifications.
- **Recommended Solution:** Add `disabled={busy}` to the `Remove` button and pass `variant: 'destructive'` to both error toasts.
- **Implementation Considerations:** Pair with dead-code cleanup in the same file (`AUD-125`).

---

## 14. Testing Coverage, Reliability, and Deployment Readiness

### [AUD-117] `.github/workflows/release.yml` Omits `ONNXRUNTIME_NODE_INSTALL: skip`, Risking Linux Release Build Failures
- **Finding ID:** `AUD-117`
- **Title:** `.github/workflows/release.yml` Omits `ONNXRUNTIME_NODE_INSTALL: skip`, Risking Linux Release Build Failures
- **Status:** Confirmed Bug
- **Category:** Testing Coverage, Reliability, and Deployment Readiness
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `.github/workflows/release.yml` (`linux-appimage`, L34–L80)
  - `.github/workflows/ci.yml` (L28–L32)
  - `.github/workflows/nightly-smoke.yml` (L16–L20)
- **Description:** Both `ci.yml` and `nightly-smoke.yml` define `ONNXRUNTIME_NODE_INSTALL: skip` at workflow level with an explicit comment explaining that without it `onnxruntime-node` downloads its multi-hundred-MB CUDA build from NuGet during Linux `npm ci`, which previously timed out and broke runs. `.github/workflows/release.yml` omits this env var entirely, so `linux-appimage` (`ubuntu-latest`) triggers that NuGet download on every release build.
- **Root Cause:** Workflow-level `env:` fix applied to `ci.yml` and `nightly-smoke.yml` was not mirrored to `release.yml`.
- **Impact:** Tag release builds on Linux can time out or fail during `npm ci`, blocking both the Linux AppImage and the downstream `windows-installer` job (which has `needs: [ci, linux-appimage]`).
- **Recommended Solution:** Add top-level `env: ONNXRUNTIME_NODE_INSTALL: skip` to `.github/workflows/release.yml`.
- **Implementation Considerations:** None; CPU ONNX runtime binaries are used and CUDA binaries are unneeded.

---

### [AUD-118] `.github/workflows/release.yml` Executes `--publish always` on Manual `workflow_dispatch` Non-Tag Runs
- **Finding ID:** `AUD-118`
- **Title:** `.github/workflows/release.yml` Runs `--publish always` on Manual `workflow_dispatch` Non-Tag Runs
- **Status:** Confirmed Bug
- **Category:** Testing Coverage, Reliability, and Deployment Readiness
- **Severity/Priority:** High
- **Affected Files/Components:**
  - `.github/workflows/release.yml` (`linux-appimage` L7–L10, L65–L80; `windows-installer` L120–L142)
- **Description:** `release.yml` triggers on both `push: tags: ['v*']` and manual `workflow_dispatch`. While the tag-verification and draft-creation steps carry `if: startsWith(github.ref, 'refs/tags/')`, the `Package and upload to a draft release` steps (`--publish always`) in both `linux-appimage` (`L75–L79`) and `windows-installer` (`L132–L141`) lack that guard.
- **Root Cause:** Missing conditional guard separating tag-release publishing from manual dry-run packaging.
- **Impact:** Triggering `Release` manually from `main` to test packaging invokes `electron-builder --publish always` against the version in `apps/desktop/package.json`, unexpectedly creating or mutating a GitHub Release.
- **Recommended Solution:** Pass `--publish never` when `!startsWith(github.ref, 'refs/tags/')` (uploading build artifacts via `actions/upload-artifact` instead), or gate the `--publish always` steps with `if: startsWith(github.ref, 'refs/tags/')`.
- **Implementation Considerations:** Keeping dry-run packaging working via `--publish never` + `upload-artifact` makes manual release verification safe and repeatable.

---

### [AUD-119] Real-SQLite Server Integration Test Coverage Gaps Across Core Stateful Routes
- **Finding ID:** `AUD-119`
- **Title:** Real-SQLite Server Integration Test Coverage Gaps Across Core Stateful Routes (`auth`, `download`, `history`, `tracker`, `notificationChannel`, etc.)
- **Status:** Architectural Weakness
- **Category:** Testing Coverage, Reliability, and Deployment Readiness
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/tests/integration/` (14 files) vs `apps/server/src/routes/` (25 route modules)
- **Description:** While `prismaMock`-backed unit tests are extensive, real-SQLite integration tests (`apps/server/tests/integration/`) cover only 13 feature areas and omit:
  - `auth.route.ts` (registration, login, session/device lifecycle, cookie flags, logout against real SQLite)
  - `download.route.ts` & `download-events.route.ts` (durable queue, concurrent enqueue, SSE teardown)
  - `history.route.ts` (tombstones, sync watermark interaction)
  - `extensionRepository.route.ts` (repo CRUD, `installed_extension` cascade)
  - `tracker.route.ts` & `notificationChannel.route.ts` (encrypted secrets at rest, unique constraints)
  - `updateLog.route.ts`, `source.route.ts`, `sourceNetwork.route.ts`, `animeEngine.route.ts`, `suwayomi.route.ts`, `torrent.route.ts`
- **Root Cause:** Integration tests were created selectively for sync, restore, overrides, and links rather than across all stateful persistence routes.
- **Impact:** SQLite-specific unique-constraint violations (`AUD-047`), foreign-key cascades, encryption-at-rest round-trips (`AUD-105`), and transaction edge cases in auth, downloads, history, trackers, and alerts are not validated against a real SQLite engine in CI.
- **Recommended Solution:** Add real-SQLite integration tests prioritizing `auth`, `download`, `history`, `tracker`, and `notificationChannel`, plus route-to-OpenAPI contract parity (`AUD-054`).
- **Implementation Considerations:** Use isolated per-test temp SQLite files or retain `fileParallelism: false` in `vitest.integration.config.ts` to avoid SQLite lock contention in CI.

---

### [AUD-120] Missing Frontend Unit Test Coverage for Service Worker, Command Palette, and Error Boundaries
- **Finding ID:** `AUD-120`
- **Title:** Missing Frontend Unit Test Coverage for Service Worker Cache Lifecycle, Command Palette Routing, and Error Boundaries
- **Status:** Architectural Weakness
- **Category:** Testing Coverage, Reliability, and Deployment Readiness
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/public/sw.js` & `apps/web/src/lib/service-worker.ts` (0 test files)
  - `apps/web/src/components/command-palette.tsx` & `apps/web/src/components/command-palette-dialog.tsx` (0 test files)
  - `apps/web/src/app/error.tsx`, `apps/web/src/app/global-error.tsx`, `apps/web/src/components/route-error.tsx` (0 test files)
- **Description:** Despite 244 frontend test files covering offline library, progress outbox, proxy, session resources, and splash gating, zero Vitest specs cover Service Worker registration/cache eviction, Command Palette routing/actions, or application error boundaries.
- **Root Cause:** These components and workers evolved without corresponding test suites.
- **Impact:** High-severity regressions — including the `v1` vs `v2` Service Worker account-leak bug (`AUD-065`), malformed URL batch abort (`AUD-109`), and broken anime routing in Command Palette (`AUD-017`) — shipped undetected.
- **Recommended Solution:** Add Vitest suites for: (1) `service-worker.ts` verifying prefix-based cleanup of `pm-data-*`/`pm-images-*`/`pm-chapters-*` caches, (2) `command-palette-dialog.tsx` verifying `titleHref` routing for both manga and anime titles, and (3) `route-error.tsx`/`global-error.tsx` verifying offline/retry recovery UI.
- **Implementation Considerations:** Stub `globalThis.caches` in jsdom for `service-worker.ts` tests.

---

### [AUD-121] `stage-node-runtime.mjs` Downloads Node Runtime and `SHASUMS256.txt` Without Request Timeout or Pinned Checksums
- **Finding ID:** `AUD-121`
- **Title:** `stage-node-runtime.mjs` Downloads Node.js Runtime and `SHASUMS256.txt` Without Request Timeout or Pinned Checksums
- **Status:** Potential Risk
- **Category:** Testing Coverage, Reliability, and Deployment Readiness
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/desktop/scripts/stage-node-runtime.mjs` (`download`, `publishedChecksum`, L38–L53)
- **Description:** `stage-node-runtime.mjs` fetches both the Node.js binary archive and `SHASUMS256.txt` dynamically from `https://nodejs.org/dist/v25.9.0` at build time with no `AbortSignal.timeout(...)` and without pinning expected SHA-256 digests in source control.
- **Root Cause:** Dynamic `SHASUMS256.txt` fetch was chosen to avoid manually updating hashes during Node version bumps.
- **Impact:** A stalled upstream connection can hang CI/local builds indefinitely; fetching checksums dynamically from the same origin as the binary defends against transport corruption but not origin/CDN compromise.
- **Recommended Solution:** Pin the expected SHA-256 checksums per `(platform, arch)` for `NODE_VERSION = '25.9.0'` inside `stage-node-runtime.mjs` and pass `signal: AbortSignal.timeout(120_000)` to `fetch()`.
- **Implementation Considerations:** Update the pinned checksum table whenever `NODE_VERSION` is bumped.

---

## 15. Redundant Code, Technical Debt, Dependencies, and Outdated Practices

### [AUD-122] Obsolete `mariadb` Production Dependency and Legacy MariaDB `docker-compose.yml` Still Shipped in `apps/server`
- **Finding ID:** `AUD-122`
- **Title:** Obsolete `mariadb` Production Dependency and Legacy MariaDB `docker-compose.yml` Still Shipped in `apps/server`
- **Status:** Confirmed Bug
- **Category:** Redundant Code, Technical Debt, Dependencies, and Outdated Practices
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/server/package.json` (L44: `"mariadb": "^3.5.5"`)
  - `apps/server/docker-compose.yml` (L1–L35)
  - `apps/server/src/configs/env.ts` (L60–L66, explicitly rejecting MariaDB/MySQL URLs)
- **Description:** Although the server completed its migration from MariaDB to SQLite (`@prisma/adapter-libsql`) and `configs/env.ts:L60–L66` rejects MariaDB/MySQL connection strings, `"mariadb": "^3.5.5"` remains a runtime production dependency in `apps/server/package.json`, and `apps/server/docker-compose.yml` still provisions MariaDB 11 describing it as the project's active Prisma driver stack (`provider = "mysql"`).
- **Root Cause:** Incomplete cleanup following the MariaDB-to-SQLite migration.
- **Impact:** Unnecessary production package bundled into server deployments and Electron desktop installers (increasing install footprint and supply-chain surface), plus misleading contributor setup documentation in `docker-compose.yml`.
- **Recommended Solution:** Confirm whether any one-off migration script under `apps/server/scripts/` still requires `mariadb` (move to a standalone/optional script if so), remove `mariadb` from `apps/server/package.json`, regenerate `package-lock.json`, and remove or archive `apps/server/docker-compose.yml`.
- **Implementation Considerations:** Verify `apps/desktop/scripts/stage-installer.mjs` has no references to `mariadb`.

---

### [AUD-123] Prisma CLI (`^7.9.1`) vs `@prisma/client` & `@prisma/adapter-libsql` (`^7.10.1`) Version Skew
- **Finding ID:** `AUD-123`
- **Title:** Prisma CLI (`^7.9.1`) vs `@prisma/client` and `@prisma/adapter-libsql` (`^7.10.1`) Version Skew
- **Status:** Potential Risk
- **Category:** Redundant Code, Technical Debt, Dependencies, and Outdated Practices
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/package.json` (L29–L30, L60)
- **Description:** `@prisma/client` and `@prisma/adapter-libsql` specify `^7.10.1` in `dependencies`, while `prisma` CLI specifies `^7.9.1` in `devDependencies`.
- **Root Cause:** Partial version bump during Prisma upgrade.
- **Impact:** Prisma expects matching `prisma` and `@prisma/client` versions; minor version skew risks schema-engine/generated-client incompatibilities on fresh installs.
- **Recommended Solution:** Align `prisma` in `devDependencies` to `^7.10.1` and re-run `npm run db:generate` and `test:migrations`.
- **Implementation Considerations:** Also re-check the root `package.json` `effect` override (`L53–L58`) on future Prisma upgrades as noted in its comment.

---

### [AUD-124] Unused `TriggerSyncBody` Type Import in `cache.controller.ts`
- **Finding ID:** `AUD-124`
- **Title:** Unused `TriggerSyncBody` Type Import in `apps/server/src/controllers/cache.controller.ts`
- **Status:** Confirmed Bug
- **Category:** Redundant Code, Technical Debt, Dependencies, and Outdated Practices
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/server/src/controllers/cache.controller.ts` (L10)
- **Description:** `cache.controller.ts:L10` imports `TriggerSyncBody`, which is completely unused in the file (masked because `@typescript-eslint/no-unused-vars` is disabled repo-wide — `AUD-032`).
- **Root Cause:** Leftover import after removing caller-supplied URLs from `triggerSync`.
- **Impact:** Minor dead code; symptom of disabled unused-var linting.
- **Recommended Solution:** Remove the unused `TriggerSyncBody` import.
- **Implementation Considerations:** None.

---

### [AUD-125] Dead `Button` Import and Unused `repositoryId` Prop in `extensions-panel.tsx`
- **Finding ID:** `AUD-125`
- **Title:** Dead `Button` Import and Unused `repositoryId` Prop in `apps/web/src/components/settings/extensions-panel.tsx`
- **Status:** Confirmed Bug
- **Category:** Redundant Code, Technical Debt, Dependencies, and Outdated Practices
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/web/src/components/settings/extensions-panel.tsx` (`ExtensionsPanel`, L21; `ApkRepositoryNote`, L259–L265)
- **Description:** `Button` is imported on `L21` without being referenced anywhere in the module, and `ApkRepositoryNote` (`L261`) declares and receives a `repositoryId: string` prop that is never read (masked by `AUD-032`).
- **Root Cause:** Leftover code after UI refactoring.
- **Impact:** Minor dead code and misleading component prop surface.
- **Recommended Solution:** Delete the unused `Button` import and remove the unused `repositoryId` prop from `ApkRepositoryNote` and its callers.
- **Implementation Considerations:** Pair with `AUD-116` in the same file.

---

## 16. Additional Issues and Improvement Opportunities

### [AUD-126] Inline `<script dangerouslySetInnerHTML>` Boot Scripts Block Strict Nonce-Free CSP
- **Finding ID:** `AUD-126`
- **Title:** Inline `<script dangerouslySetInnerHTML>` Bootstrapping Blocks Prevent Removing `'unsafe-inline'` From CSP
- **Status:** Architectural Weakness
- **Category:** Additional Issues and Improvement Opportunities
- **Severity/Priority:** Medium
- **Affected Files/Components:**
  - `apps/web/src/app/layout.tsx` (`RootLayout`, L52, L56, L61)
  - `apps/web/src/app/global-error.tsx` (L26)
- **Description:** `RootLayout` injects three synchronous inline scripts via `dangerouslySetInnerHTML` (`THEME_INIT_SCRIPT`, `SPLASH_INIT_SCRIPT`, and `libraryPreloadScript()`), and `global-error.tsx:L26` injects a fourth inline theme script. While all four serialize controlled static/internal script strings (not user input), none carry a CSP `nonce` or SHA-256 hash allowlist, directly forcing Electron (`AUD-067`) and any reverse-proxy web deployment to permit `script-src 'unsafe-inline'`.
- **Root Cause:** Blocking pre-paint scripts were inlined directly in JSX rather than served as external `<script src="/boot-*.js">` assets or signed with per-request CSP nonces/hashes.
- **Impact:** Permanently blocks tightening `script-src` to remove `'unsafe-inline'`, leaving the web and Electron renderers vulnerable to inline-script XSS execution if any DOM injection flaw ever occurs.
- **Recommended Solution:** Either serve the static theme/splash boot scripts from static `/public/boot-*.js` files (synchronous `<script src="...">` in `<head>` runs before first paint and satisfies `script-src 'self'`) or compute SHA-256 script hashes / Next.js per-request nonces and remove `'unsafe-inline'` from `apps/desktop/src/main/window.ts` (`AUD-067`).
- **Implementation Considerations:** `libraryPreloadScript()` is small and deterministic; verify pre-paint timing in Electron and SSR to confirm zero FOUC (flash of unstyled theme/splash).

---

### [AUD-127] Stale Untracked Workspace Artifacts (`apps/extensions/coverage/` and Root `debug.log`) Present in Local Working Tree
- **Finding ID:** `AUD-127`
- **Title:** Stale Untracked Workspace Artifacts (`apps/extensions/coverage/` and Root `debug.log`) Present in Working Tree
- **Status:** Potential Risk
- **Category:** Additional Issues and Improvement Opportunities
- **Severity/Priority:** Low
- **Affected Files/Components:**
  - `apps/extensions/coverage/` (stale HTML/JS coverage output including `prettify.js`, `sorter.js`)
  - `debug.log` (8,490 bytes in repository root)
  - `.gitignore` (L75 `coverage/`, L82 `*.log` — properly ignored from Git)
- **Description:** Both `coverage/` and `*.log` are properly listed in `.gitignore` so these files are not tracked by Git. However, stale generated coverage bundles inside `apps/extensions/coverage/` and an 8.5 KB `debug.log` sit in the workspace directory, polluting ad-hoc file/code searches and risking accidental inclusion if any custom staging/copy script walks directories without filtering ignored artifacts.
- **Root Cause:** Lack of a root `clean` script and pre-packaging workspace hygiene check.
- **Impact:** Noisy local searches and minor risk of bloated local test/staging copies.
- **Recommended Solution:** Remove stale local `debug.log` and `apps/extensions/coverage/`, add a root `"clean"` script in `package.json`, and ensure `apps/desktop/scripts/stage-installer.mjs` explicitly excludes `coverage/` and `*.log` when copying workspace trees.
- **Implementation Considerations:** None; purely local hygiene and staging defense-in-depth.

---

## Critical Architectural and System-Wide Concerns

Across all 127 findings, five structural themes carry the highest systemic risk and should guide architectural prioritization:

1. **Dual-Mode Identity Boundary (Desktop Single-User vs. Hosted Multi-User):**
   ProjektManga intentionally supports zero-friction anonymous local desktop usage alongside authenticated multi-user sync. However, anonymous access guards are applied inconsistently across routes (`AUD-056`, `AUD-057`, `AUD-059`), and client-side account-switch teardown is fragmented across IndexedDB, Service Worker Cache Storage (`AUD-065`, `AUD-066`), `localStorage` outbox (`AUD-066`), and module-level memory maps (`AUD-064`). **Architectural Remedy:** Enforce a uniform `requireAccountOrHost` default for *all* mutating routes on the backend and a single centralized `clearAllAccountClientState()` bus on the frontend triggered by both explicit auth actions and passive session transitions.

2. **Untrusted Third-Party Content Isolation Chain:**
   Scraping untrusted manga/anime websites spans Node 25 `--permission` child sandboxes, DoH resolvers, Playwright/Puppeteer headless Chromium instances, and the Electron renderer. Currently, four seams weaken that chain simultaneously: Puppeteer strips Chromium's OS sandbox and site isolation (`AUD-060`) and shares browser cookies (`AUD-061`); `keysFromUrls` can skip post-call child recycling under concurrency (`AUD-062`); DoH endpoints bypass SSRF IP validation (`AUD-063`); and Electron's CSP permits `'unsafe-inline'`, `'unsafe-eval'`, and wildcard `connect-src` (`AUD-067`, `AUD-126`).

3. **Backpressure and Bounded Resource Lifecycles:**
   Both server and web layers contain high-throughput media/AI paths with missing backpressure: 64 MiB concurrent compat-audio buffering ahead of transcode slot checks (`AUD-073` + `AUD-025`), unbounded local OCR/LLM queues without client-abort cancellation (`AUD-074`), unbounded `HostLimiter` queues (`AUD-077`), unvirtualized `LongStripViewer` DOM + per-page `ResizeObserver`s (`AUD-075`), unpooled WebGL2 contexts (`AUD-079`), revoked FIFO blob URLs (`AUD-010`), and N-way parallel history delete bursts (`AUD-076`). Establishing consistent bounded-queue + `AbortSignal` patterns across the backend and virtualization + reference-counted resource pools in the reader will substantially raise stability under heavy usage.

4. **SQLite Durability & Desktop Process Supervision:**
   Running an embedded SQLite database inside a supervised desktop/server architecture requires atomic WAL-aware pre-migration backups (`AUD-045`), cross-process migration locking (`AUD-046`), graceful `prisma.$disconnect()` (`AUD-040`), clean Electron quit lifecycles (`AUD-041`), and process-tree termination on macOS/Linux (`AUD-043`). Fixing these together eliminates the primary causes of database corruption and orphaned processes across upgrades and restarts.

5. **CI/CD & Contract Enforcement Drift:**
   Several High/Medium bugs occurred because invariants exist only by convention rather than automated checks: `release.yml` drifted from `ci.yml` (`AUD-117`, `AUD-118`), `openapi.yaml` drifted from `translate.route.ts` (`AUD-054`), `service-worker.ts` cache names drifted from `public/sw.js` (`AUD-065`), `VALID_SOURCE_ERROR_CODES` drifted from `SourceErrorCode` (`AUD-053`), and ESLint disabled `no-unused-vars` (`AUD-032`). Codifying these invariants into lightweight CI/Vitest contract checks prevents entire classes of regressions permanently.

---

## Missing Features and Recommended New Capabilities

Beyond the 4 explicitly evidenced missing features in Section 11 (`AUD-097` bulk history deletion, `AUD-098` UI i18n localization, `AUD-099` `PATCH /api/auth/me` profile update, `AUD-100` automated test coverage tracking), the audit highlights several high-value platform capabilities that directly close operational gaps:

1. **Automated OpenAPI-to-Express Route Parity Check:** A Vitest suite that enumerates mounted Express routes and fails CI if any route is missing from `apps/server/openapi.yaml` (`AUD-054`).
2. **Centralized Client Storage Lifecycle Manager:** A single registry (building on `onQueryClientClear`) where every offline store (IndexedDB, Cache Storage, `localStorage` outbox, translation/OCR memory caches, episode stream cache) registers a mandatory `clearOnAccountChange()` hook (`AUD-064`, `AUD-065`, `AUD-066`).
3. **Reader Virtualization & Shared GPU/WASM Resource Pool:** Windowed chapter/page rendering in `LongStripViewer` (`AUD-075`), shared WebGL2 enhancer pipeline (`AUD-079`), reference-counted blob URLs (`AUD-010`), and idle-terminating Tesseract WASM worker (`AUD-086`).
4. **Structured Crash Reporting & Recovery UI for Desktop Main Process:** Replacing silent `uncaughtException` swallowing (`AUD-044`) and unhandled startup rejections (`AUD-104`) with bounded log diagnostics (`AUD-083`) and guided recovery.
5. **Cross-Browser Settings & Accessibility Harness:** Playwright tests running on Firefox/WebKit in addition to Chromium (`AUD-087`) plus automated `axe-core` accessibility checks (`AUD-088`–`AUD-096`).

---

## Quick Wins and High-Impact Improvements

The following findings can each be resolved in **under 1 hour** with minimal blast radius while immediately fixing High/Medium security, privacy, CI, or usability defects:

| Priority | Finding ID(s) | Effort | Immediate Impact |
|---|---|---|---|
| 1 | `AUD-065` + `AUD-066` | ~30 min | Eliminates cross-account Service Worker cache & `progress-outbox` leaks (`v1`→regex prefix match + passive cleanup). |
| 2 | `AUD-117` + `AUD-118` | ~15 min | Prevents Linux release CI timeouts and accidental GitHub Release publishing on `workflow_dispatch`. |
| 3 | `AUD-056` + `AUD-059` | ~20 min | Closes unauthenticated remote thumbnail-fetch DoS and anonymous saved-translation tampering. |
| 4 | `AUD-039` | ~15 min | Fixes server-initiated 302 OAuth tracker sign-in redirects in Electron desktop app. |
| 5 | `AUD-104` + `AUD-080` | ~30 min | Fixes Electron startup unhandled rejection on failed local SQLite open and stops infinite 150ms offline IPC polling. |
| 6 | `AUD-058` + `AUD-068` | ~25 min | Fixes `DownloadPathPolicy.containsRealPath` missing root check and `.localhost` / case normalization in `ssrfGuard.ts`. |
| 7 | `AUD-024` + `AUD-052` + `AUD-053` | ~30 min | Fixes `attachUser` middleware order, restores `?first=true` anime stream fetching, and restores `CHALLENGE_REQUIRED` error revival. |
| 8 | `AUD-017` + `AUD-018` + `AUD-020` | ~20 min | Fixes anime routing in Command Palette, Continue Reading skeleton flicker, and stuck Discover Extensions tab. |
| 9 | `AUD-088` + `AUD-090` + `AUD-091` | ~25 min | Fixes keyboard activation of disabled Settings controls (`inert`), mobile history remove button visibility, and Discover focus ring. |
| 10 | `AUD-042` + `AUD-071` + `AUD-009` | ~20 min | Fixes lost tray icon when `closeToTray` is active, cookie-clear attribute parity, and colliding engine update notifications. |

---

## Long-Term Architectural and Technical Recommendations

1. **Adopt TypeScript Project References (`tsc -b`) or a Workspace Task Graph:** Eliminate 5× redundant `@projekt-manga/types` rebuilds (`AUD-101`), cutting `typecheck` and CI times substantially, and standardize `apps/web` to `@projekt-manga/web` (`AUD-038`).
2. **Enforce Strict Nonce/External-Script CSP Across Web & Electron:** Migrate inline boot scripts (`AUD-126`) out of `dangerouslySetInnerHTML`, remove `'unsafe-inline'` and `'unsafe-eval'` from packaged Electron builds (`AUD-067`), and narrow `connect-src` to explicit origins.
3. **Unify Extension Browser Scraping on Isolated Contexts:** Consolidate `playwright.config.ts` and `puppeteer.config.ts` lifecycle patterns — always enforcing OS sandboxing (`AUD-060`), per-request isolated browser contexts (`AUD-061`, `AUD-078`), proxy authentication (`AUD-023`), accurate proxy metrics (`AUD-028`, `AUD-029`), and synchronized fingerprint rotation (`AUD-107`).
4. **Upgrade Server Concurrency & Backpressure Primitives:** Standardize a shared bounded-queue + `AbortSignal` semaphore across `proxyMedia` compat buffering (`AUD-073`), `audioTranscode` (`AUD-025`), `localTranslation` (`AUD-074`), and `HostLimiter` (`AUD-077`).
5. **Harden SQLite Operations & Schema Governance:** Use `VACUUM INTO` / WAL checkpointing + cross-process lockfiles for startup migrations (`AUD-045`, `AUD-046`), add missing composite/unique indexes (`AUD-047`, `AUD-049`), prune `restore_job` payloads (`AUD-048`), and expand real-SQLite integration tests (`AUD-119`) with automated coverage tracking (`AUD-100`).
6. **Re-Engineer Long-Strip Reader Pipeline for 1,000+ Page Sessions:** Combine virtualized chapter/page windowing (`AUD-075`), shared `ResizeObserver`, reference-counted blob leases (`AUD-010`), a pooled WebGL2 shader pipeline (`AUD-079`), and an idle-terminating OCR worker (`AUD-086`).

---

## Prioritized Remediation Roadmap

### Phase 0 — Immediate Security, Privacy & Release Blockers (Days 1–3)
*Goal: Close externally exploitable vulnerabilities, cross-account data leaks, and broken release automation.*
- **Server Auth & SSRF:** `AUD-056`, `AUD-059`, `AUD-057` (gated via `requireAccountOrHost` / `ALLOW_ANONYMOUS_REMOTE`), `AUD-058`, `AUD-063`, `AUD-068`, `AUD-069`, `AUD-071`
- **Multi-Account Client Privacy:** `AUD-064`, `AUD-065`, `AUD-066`
- **Scraping & Sandbox Isolation:** `AUD-060`, `AUD-061`, `AUD-062`, `AUD-023`
- **Release CI Pipeline:** `AUD-117`, `AUD-118`, `AUD-113`

### Phase 1 — High-Impact Functional Bugs, Stability & Data Durability (Week 1–2)
*Goal: Eliminate data loss, crashes, broken OAuth/subtitles, and SQLite migration hazards.*
- **Database Durability:** `AUD-045`, `AUD-046`, `AUD-040`, `AUD-041`, `AUD-043`
- **Desktop Reliability:** `AUD-039`, `AUD-104`, `AUD-080`, `AUD-108`, `AUD-042`, `AUD-044`
- **Player & Reader Data Integrity:** `AUD-011`, `AUD-012`, `AUD-013`, `AUD-014`, `AUD-015`, `AUD-016`, `AUD-001`, `AUD-002`, `AUD-021`
- **Cross-Browser & Critical A11y:** `AUD-087`, `AUD-088`

### Phase 2 — Performance, Backpressure & Scalability (Weeks 2–4)
*Goal: Prevent OOM crashes, head-of-line blocking, and scroll jank under heavy usage.*
- **Server Backpressure:** `AUD-073` + `AUD-025`, `AUD-074`, `AUD-077`, `AUD-106`
- **Reader & Frontend Scaling:** `AUD-075` + `AUD-010` + `AUD-079` + `AUD-086`, `AUD-076` + `AUD-097`
- **Database Schema & Indexing:** `AUD-047`, `AUD-048`, `AUD-049`, `AUD-050`, `AUD-051`
- **Desktop & SW Efficiency:** `AUD-081`, `AUD-082`, `AUD-083`, `AUD-109`, `AUD-078`, `AUD-084`, `AUD-085`

### Phase 3 — Frontend Polish, Accessibility, API Parity & Scraper Fixes (Weeks 4–6)
*Goal: Resolve remaining functional inconsistencies, WCAG gaps, and scraper/contract drift.*
- **Frontend Navigation & UX:** `AUD-003` + `AUD-099`, `AUD-004`, `AUD-005`, `AUD-006`, `AUD-007`, `AUD-008`, `AUD-009`, `AUD-017`, `AUD-018`, `AUD-019`, `AUD-020`, `AUD-022`
- **Accessibility Polish:** `AUD-089`, `AUD-090`, `AUD-091`, `AUD-092`, `AUD-093`, `AUD-094`, `AUD-095`, `AUD-096`
- **Backend, API & Extension Bugs:** `AUD-024`, `AUD-026`, `AUD-027`, `AUD-028`, `AUD-029`, `AUD-030`, `AUD-031`, `AUD-052`, `AUD-053`, `AUD-054`, `AUD-055`, `AUD-105`, `AUD-107`, `AUD-110`, `AUD-111`, `AUD-112`, `AUD-114`, `AUD-115`, `AUD-116`

### Phase 4 — Long-Term Hardening, Testing & Technical Debt Cleanup (Ongoing / Weeks 6–8)
*Goal: Lock in strict CSP, CI coverage, lint enforcement, and monorepo build efficiency.*
- **CSP & Auth Hardening:** `AUD-126` → `AUD-067`, `AUD-070`, `AUD-072`, `AUD-102`, `AUD-103`, `AUD-121`
- **Testing & Quality Gates:** `AUD-119`, `AUD-120`, `AUD-100`, `AUD-032`, `AUD-036`
- **Monorepo & Debt Cleanup:** `AUD-101`, `AUD-122`, `AUD-123`, `AUD-124`, `AUD-125`, `AUD-033`, `AUD-034`, `AUD-035`, `AUD-037`, `AUD-038`, `AUD-127`, `AUD-098`

---

## Finding Dependencies and Cross-References Matrix

| Primary Finding | Related / Dependent Findings | Relationship |
|---|---|---|
| `AUD-067` (Electron permissive CSP) | `AUD-126` (Inline `<script>` boot blocks) | Removing `'unsafe-inline'` in `AUD-067` requires externalizing or nonce/hash-signing the 4 scripts in `AUD-126`. |
| `AUD-073` (Unbounded 64 MiB compat buffering) | `AUD-025` (Transcode drops >4 concurrent), `AUD-014` (Stale `useCompatAudio`) | `AUD-073` and `AUD-025` should share a single bounded semaphore/wait queue; fixing `AUD-014` reduces unnecessary compat traffic. |
| `AUD-075` (`LongStripViewer` unbounded DOM) | `AUD-010` (Revoked blob URLs), `AUD-079` (Per-page WebGL2 contexts) | Virtualizing `LongStripViewer` naturally unmounts off-screen `MangaPage` instances, making `AUD-010` reference counting and `AUD-079` context pooling significantly more effective. |
| `AUD-065` (SW cache `v1` vs `v2`) | `AUD-066` (Passive switch cleanup), `AUD-064` (Translation memory leak), `AUD-120` (Missing SW tests) | All three privacy findings should converge into one centralized client account-cleanup handler verified by `AUD-120`. |
| `AUD-076` (History bulk clear N requests) | `AUD-097` (Missing bulk history API), `AUD-054` (OpenAPI drift) | Implementing `AUD-097` enables `AUD-076` to delete in one transaction; update `openapi.yaml` (`AUD-054`) concurrently. |
| `AUD-003` (Display Name input ignored) | `AUD-099` (Missing `PATCH /api/auth/me`) | Shipping `AUD-099` gives `AUD-003` a proper server-backed profile edit flow. |
| `AUD-045` (WAL hot file copy) | `AUD-046` (No migration lock), `AUD-040` (Missing `prisma.$disconnect()`), `AUD-041` (`app.exit(0)` bypass) | Together govern SQLite WAL integrity across desktop updates, restarts, and schema migrations. |
| `AUD-056`, `AUD-057`, `AUD-059` | `AUD-070` (Public Swagger docs) | Share the unified hosted-deployment access-control boundary (`requireAccountOrHost` / `requireAdmin`). |
| `AUD-023` (Puppeteer proxy auth) | `AUD-060` (Puppeteer sandbox), `AUD-061` (Puppeteer shared cookies) | All reside in `apps/extensions/config/puppeteer.config.ts` and should be remediated in one cohesive PR. |
| `AUD-029` (`ProxyManager` cooldown bug) | `AUD-028` (`getHtmlCached` metrics), `AUD-107` (`Orchestrator.emergencyRotate`) | `AUD-107` invokes `AUD-029` during bans and `AUD-028` feeds skewed latency metrics into `AUD-029`'s `'fastest'` selector. |
| `AUD-032` (ESLint `no-unused-vars` off) | `AUD-124`, `AUD-125`, `AUD-036` | Re-enabling `AUD-032` prevents future dead-code regressions like `AUD-124` and `AUD-125`. |
| `AUD-104` (`seedWhenServerIsUp` unhandled rejection) | `AUD-080` (`useDesktopInitReady` infinite poll / hang) | When `AUD-104` aborts seeding before marking `failed`, `AUD-080` determines whether the renderer loops forever or hangs unready. |
| `AUD-040` (Server shutdown teardown) | `AUD-106` (SSE timer/listener leak) | Clean server shutdown requires `closeAllDownloadEventClients()` to release all intervals/listeners before exit. |
| `AUD-116` (`ExtensionsPanel` busy/toast) | `AUD-125` (`ExtensionsPanel` dead code) | Both sit in `apps/web/src/components/settings/extensions-panel.tsx` and can be fixed in one edit. |

---

## 17. Deep Verification Addendum — Newly Confirmed Findings (`AUD-128`–`AUD-158`) & Full Remediation Ledger

After the initial static audit (`AUD-001`–`AUD-127`), every previously unverified subsystem was explicitly investigated and dynamically executed (full Vitest unit/migration/integration suites, `npm audit --omit=dev`, deep line-by-line backend/frontend/OpenAPI audits, and live local app QA against a disposable SQLite database). That verification confirmed **31 additional concrete findings (`AUD-128`–`AUD-158`)**, which were remediated alongside `AUD-001`–`AUD-127`:

| ID | Severity | Status | Area / Files | Finding & Resolution Summary |
|---|---|---|---|---|
| `AUD-128` | Medium | Upstream-Blocked | `package-lock.json` (`cheerio` → `css-what` 2.0.0–8.0.0) | `npm audit --omit=dev` confirmed moderate ReDoS advisories (`GHSA-4x64-245j-54h4`, `GHSA-2xp8-p559-r942`, `GHSA-9j36-46c5-8qff`). Fixing via `npm audit fix --force` downgrades `cheerio` to `0.22.0`; monitor upstream `cheerio` release bumping `css-what` ≥ 8.0.1. |
| `AUD-129` | Medium | Upstream-Blocked | `package-lock.json` (`puppeteer-extra-plugin-stealth` → `rimraf` → `glob` ≤ 14.0.5) | `npm audit --omit=dev` confirmed moderate CLI command-injection advisory (`GHSA-c6wh-w8c3-cv3g`, CLI-only path not invoked at runtime). `npm audit fix --force` breaks plugin compatibility; track upstream replacement. |
| `AUD-130` | High | **Resolved** | `apps/server/src/services/restore.service.ts` | `getByIdOrThrow` ran outside `try`, `markFailed` wasn't retried, and `progressByJob` leaked entries on error. **Fix:** Wrapped inside `try`, retried `markFailed`, and cleared `progressByJob` in `finally`. |
| `AUD-131` | High | **Resolved** | `apps/server/src/services/backup.service.ts`, `backupStore.ts`, `restore.repository.ts`, `restoreJob.repository.ts` | Account-scoped backups leaked global downloads via `getAllDownloads`; concurrent `updateBackupConfig` / scheduled backup runs overlapped; `backupStore.ts` reused colliding temp filenames; linked titles missed `kind`; `pruneFinished` filtered by `created_at` instead of `updated_at`. **Fix:** Scoped download export, serialized config updates, added scheduler overlap/stop guards, unique temp files with cleanup, preserved `kind: entryKindOf(entry)`, and pruned by `updated_at`. |
| `AUD-132` | High | **Resolved** | `apps/server/src/services/tracker.service.ts`, `trackerAccount.repository.ts` | `getValidAccessToken` upserted tokens after refresh (capable of resurrecting an account disconnected mid-refresh), lacked a 60s expiry buffer and in-lock DB re-read, and concurrent status/score pushes raced per title; pending OAuth state map was uncapped. **Fix:** Switched refresh write to `updateMany` (`updateTokens`), re-read inside refresh lock with 60s buffer, added per-`(user,tracker,manga)` `serializePush` and per-user OAuth state cap (20), plus regression test in `tests/tracker.test.ts`. |
| `AUD-133` | Medium | **Resolved** | `apps/server/src/services/trackers/{httpRetry,mal,anilist,shikimori,mangaupdates}.ts` | `httpRetry` did not classify 401 as `UnauthorizedError`; MAL/AniList/Shikimori lacked positive integer `mediaId` validation; MangaUpdates failed on 404 when clearing score `0`. **Fix:** Added 401 → `UnauthorizedError`, strict positive-integer `mediaId` checks, and 404 tolerance on `updateScore(0)`. |
| `AUD-134` | High | **Resolved** | `apps/server/src/utils/syncMerge.ts`, `repositories/{userChapterState,history}.repository.ts`, `services/sync.service.ts` | `syncMerge` did not retry `updateIfOlder` on concurrent `P2002`; `history.applyIncoming` used non-atomic read-then-write instead of `updateMany` with `last_read < row.last_read`; `sync.service.ts` ran unbatched `shareReadState` per chapter. **Fix:** Added `P2002` retries, atomic `updateMany` guard in `history.applyIncoming`, and per-manga batched `shareReadState`. |
| `AUD-135` | High | **Resolved** | `apps/server/src/services/episodeDownload.service.ts`, `utils/mapConcurrent.ts` | `mapConcurrent` continued spawning workers after first error; episode download ignored child `AbortController`, under-counted cumulative HLS quota across segments, left stale files on abort/start, failed entire streams on single-stream `ValidationError`, skipped validation/retry on demuxed audio, called `detectFfmpeg` repeatedly, lacked remux timeout, and `concatFiles` didn't await `'close'`. **Fix:** Hardened `mapConcurrent` and every HLS/audio/FFmpeg/concat path in `episodeDownload.service.ts`. |
| `AUD-136` | Medium | **Resolved** | `apps/server/src/services/{library,chapter,animeMetadata}.service.ts`, `controllers/chapter.controller.ts`, `repositories/trackerLink.repository.ts` | N+1 tracker link & release-estimate queries in `library.service.ts`; unsequenced status→score tracker pushes; non-numeric `last_page_read` accepted via `Number()` in `chapter.controller.ts`; missing DB `duration_sec` fallback in `setEpisodePosition`; bulk mark dropped `row.source`/`row.chapter_number`. **Fix:** Added batched `getForUserAndMangas` / `resolveEntries` / `getReleaseEstimates`, sequenced status→score pushes, `/^\d+$/` check on `last_page_read`, DB duration fallback, and full bulk-mark field propagation. |
| `AUD-137` | Medium | **Resolved** | `packages/schemas/src/sync.ts`, `packages/api-client/src/manga.ts`, `packages/types/src/api.ts`, `apps/server/openapi.yaml` | Schema & API-client contract drift: `mangaStateRowSchema.score` restricted to `1..10` instead of `0..100`, `deleteManga` typed as `request<boolean>` instead of `request<null>`, `ScraperHealth` missed `detection`, and `openapi.yaml` component schemas drifted from server responses. **Fix:** Aligned all shared schemas, types, API client methods, and `openapi.yaml`. |
| `AUD-138` | Medium | **Resolved** | `apps/server/vitest*.config.ts`, `apps/web/vitest.config.ts`, `apps/server/tests/{extensionRepository,cache}.test.ts` | Vitest emitted `envFile: false` deprecation and native-loader warnings (`__dirname`, missing `.ts` extension); `extensionRepository.test.ts` and `cache.test.ts` made live DNS queries and failed offline. **Fix:** Migrated to `envDir: false` / `import.meta.dirname` / `.ts` extension and mocked `node:dns/promises` so unit tests run 100% hermetic offline. |
| `AUD-139` | High | **Resolved** | `apps/web/src/styles.css` | Programmatic WCAG AA audit confirmed 2.14:1–3.36:1 contrast failures on Frost/Classic destructive & accent tokens plus missing global `:focus-visible` outlines. **Fix:** Adjusted Frost/Classic light/dark palette tokens to meet WCAG AA contrast and added global `:focus-visible` indicator styling. |
| `AUD-140` | Medium | **Resolved** | `apps/web/src/components/nav/nav-button.tsx` | Live QA revealed secondary root cause of `AUD-020`: `NavButton` checked `pathname !== item.to` without checking `window.location.search`, calling `event.preventDefault()` on `/discover?view=extensions` so clicking Discover in the primary nav could never reset query-param subviews. **Fix:** Bypassed `preventDefault()` when `window.location.search !== ''` and `item.to` has no query string; verified live. |
| `AUD-141` | Medium | **Resolved** | `apps/web/src/components/command-palette-dialog.tsx`, `apps/web/src/components/ui/command.tsx` | Live QA confirmed Command Palette `role="dialog"` lacked an accessible name (`aria-label`/`DialogTitle`) and omitted `Bookmarks` from the `Go to` navigation group. **Fix:** Added accessible `DialogTitle` + `aria-label="Command palette"` and `Bookmarks` route; verified live. |
| `AUD-142` | Low | **Resolved** | `apps/web/src/components/discover/{extension-catalog,source-catalog}.tsx`, `apps/web/src/components/downloads/restore-downloads.tsx` | Live QA detected heading hierarchy violations (`<h3>` rendered under `<h4>` on Discover extensions; `<h3>` directly under `<h1>` on Downloads restore banner). **Fix:** Corrected heading levels and verified live. |
| `AUD-143`–`AUD-158` | Low–Medium | **Resolved** | Secondary settings panels (`shortcuts-panel`, `statistics-panel`, `appearance-panel`, `translation-service`, `reader-fields`, `external-backup-import`, `sync-panel`, `torrent-panel`, `extension-engine`, `suwayomi-server`, `anime-engine`, `library-panel`, `alert-channels`, `desktop-privacy-controls`, `automatic-backups`, `trackers-panel`), `discover/preview/**`, `year/client.tsx`, `ui/toast.tsx`, `ui/toaster.tsx`, `field-controls.tsx` | Deep frontend audit resolved 16 additional state, cleanup, `aria-labelledby` wiring (`useFieldLabelId`), error-feedback, and toast/timer issues across secondary settings panels, Discover preview/reader, and Year recap. Verified by 245/245 web test suites (1,251/1,251 tests). |

### Full Remediation Summary (`AUD-001`–`AUD-158`)
- **All `AUD-001`–`AUD-037`, `AUD-039`–`AUD-125`, `AUD-127`, and `AUD-130`–`AUD-158` (154 findings):** **Resolved & Verified** across `packages/*`, `apps/server`, `apps/web`, `apps/desktop`, `apps/extensions`, `eslint.config.mjs`, `scripts/release-notes.mjs`, and `.github/workflows/release.yml`.
- **`AUD-038` (Workspace name `ProjektManga` → `@projekt-manga/web`):** Intentionally retained to avoid churn across existing lockfiles, scripts, and CI workspace filters.
- **`AUD-126` (Inline `<script dangerouslySetInnerHTML>` boot scripts):** Intentionally kept inline to preserve zero-FOUC pre-paint theme/splash/API-preload behavior and existing `splash-gating.test.ts` invariants; Electron CSP (`AUD-067`) was hardened on all other directives (`object-src 'none'`, `base-uri 'self'`, `frame-ancestors 'none'`, narrowed `connect-src`, production `'unsafe-eval'` removal).
- **`AUD-128` & `AUD-129` (`npm audit --omit=dev` transitive moderate advisories):** Documented as upstream-blocked (`cheerio` → `css-what`, `puppeteer-extra-plugin-stealth` → `glob`); auto-fix would downgrade packages to incompatible legacy versions.

---

## Remaining External-Environment Verification Limits

All previously unverified internal code, test suites, dependency audits, schemas, and live UI flows have now been verified and remediated. Only checks that physically require external third-party credentials, external live hosts, or target-OS build runners remain outside local execution:

1. **Live External Third-Party Services & Credentials:** Real OAuth handshakes against AniList, MyAnimeList, Kitsu, Bangumi, MangaUpdates, and Shikimori; live third-party scraping sites; and live external TorrServer/Suwayomi/ONNX/`llama.cpp` model downloads (all internal flows, retry/token-refresh races, SSRF guards, and sandboxes are verified via hermetic unit and integration tests).
2. **Target-OS Release Packaging & Hardware Keychains:** Running Windows NSIS / macOS DMG code-signing / Linux AppImage jobs on GitHub Actions runners and exercising real OS keychain backends (DPAPI / macOS Keychain / libsecret).
3. **Assistive Technology Audio Output & Non-Chromium Engines:** Live NVDA/VoiceOver audio verification and live Firefox/Safari browser runs (all ARIA attributes, keyboard navigation, contrast tokens, and cross-browser hash-sync fallbacks were verified via DOM/Playwright + unit tests).
