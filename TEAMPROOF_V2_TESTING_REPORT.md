# TeamProof 2.0 — End-to-End Testing & QA Report

> **Test Date:** December 13, 2026  
> **Repository:** `TeamProof` (`main` @ `8d97844727552c3f12be668426928a3766d5d871`, PR #3 merged)  
> **Environment:** Isolated Local V2 (`teamproof_v2_dev` / `teamproof_v2_test`)

---

## A. Environment

| Component | Verified Value |
| :--- | :--- |
| **Frontend URL** | `http://127.0.0.1:5192/` (Vite v6.4.6 dev server) |
| **API URL** | `http://127.0.0.1:5092` (proxied at `/api` and `/uploads` via Vite) |
| **Database Name & Port** | `teamproof_v2_dev` (runtime) / `teamproof_v2_test` (tests) on `127.0.0.1:27292` |
| **Environment Verification** | `node scripts/check.mjs` → **Passed** (`V2 standalone, storage and development database verified.`) |
| **Atlas & V1 Safety** | `.env` and `apps/api/.env` untouched; zero connections to MongoDB Atlas; TeamProof 1.0 data untouched. |

---

## B. Automated Test Results

| Check | Result | Details |
| :--- | :--- | :--- |
| **`node scripts/check.mjs`** | **Passed** | Standalone storage and `teamproof_v2_dev` connection verified. |
| **`npm run build`** | **Passed** | `packages/shared`, `apps/api` (80 modules), and `apps/web` (`vite build`, 1750 modules in `1.54s`). |
| **`npm test` (`vitest run`)** | **Passed** | **36 / 36** test files passed, **270 / 270** tests passed (`32.81s`). |
| **`node scripts/smoke.mjs`** | **Passed** | Verified `/login` (`200`), `/api/health`, `/api/ready`, origin/CSRF guards, fixture login/logout cookies, protected routes, and authenticated PDF downloads. |
| **Live E2E API & IDOR QA Script** | **Passed** | **13 / 13** live HTTP integration checks passed against `http://127.0.0.1:5192` using fresh synthetic Owner, Member, and Outsider accounts. |

---

## C. Module-wise Results

| Module | Tests Performed | Passed Checks | Failed / Unverified | Bugs Found & Fixed | Remaining Limitations |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **A. Authentication (`/login`, `/register`, `/api/v1/auth`)** | Vitest (`api.test.js`, `recovery.test.js`) + Live E2E + Chrome CDP | Weak password rejected (`400`), synthetic registration (`201`), duplicate email rejected, invalid login (`401`), `HttpOnly` cookie `teamproof_v2_session`, `/auth/me` (`200`), logout invalidation (`401` after), browser login error banner & session persistence. | `/forgot-password` UI submission not clicked in Chrome. | None during this cycle. | Password recovery email uses local/transactional adapter rather than live SMTP. |
| **B. Workspace & Dashboard (`/workspace`, `/dashboard`)** | Vitest (`isolation.test.js`, `authority.test.js`) + Smoke + Live E2E + Chrome CDP | Project creation (`201`), member addition, dashboard overview (`200`), strict outsider `403`, browser rendering, mobile drawer navigation. | Multi-user UI handoff across 2 browser sessions not run. | Fixed `queryFn` console error in `apps/web/src/pages/useProjectSelection.js`. | None. |
| **C. Tasks, Milestones & Evidence (`/tasks`, `/evidence`)** | Vitest (`api.test.js`, `isolation.test.js`, `scan.test.js`) + Live E2E + Chrome CDP | Milestone creation (`201`), task creation/update in API & Chrome, member delete blocked (`403`), valid PNG upload (`201`), invalid `.txt` upload rejected (`400`), no self-verification enforced, teammate verification (`201`), protected download (`401` anon, `404` outsider, `200` member). | Multi-user UI peer review click-through not run. | `attachment.js` updated to recognize `.local/v2-runtime/` for synthetic screening. | Host ClamAV (`clamd.sock`) is not installed; uses synthetic structural screening in local dev/test. |
| **D. Contribution Passport (`/passport`)** | Vitest (`passport.test.js`, `passportPagination.test.js`, `sharing.test.js`, `reports.test.js`) + Live E2E + Chrome CDP | `/passport/me` (`200`), pagination, private-by-default isolation, sharing expiry/revocation, report export/redaction (Vitest), browser rendering (`1440×900`, `390×844`). | Multi-user UI share acceptance not clicked in Chrome. | None. | None. |
| **E. Project DNA (`/dna`)** | Vitest (`dna.test.js`, `context.test.js`) + Live E2E + Chrome CDP | Leader DNA v1 creation (`201`), non-leader DNA write blocked (`403`), immutable version integrity (Vitest), browser rendering. | Multi-user UI DNA revision approval not clicked in Chrome. | None. | None. |
| **F. Contributions & Attribution (`/contributions`)** | Vitest (`attribution.test.js`, `dispute.test.js`, `recognition.test.js`) + Live E2E + Chrome CDP | Attribution retrieval (`200`), confirmation, correction, dispute, and self-approval blocks (Vitest), browser rendering. | Multi-user UI confirmation/dispute not clicked in Chrome. | None. | None. |
| **G. Leadership Succession (`/leadership`)** | Vitest (`leadership.test.js`, `commandRecovery.test.js`, `authority.test.js`) + Live E2E + Chrome CDP | Leadership status (`200`), offer/acceptance/rejection, atomic authority handoff, interrupted transfer recovery (Vitest), browser rendering. | Multi-user UI transfer acceptance not clicked in Chrome. | None. | None. |
| **H. Project Assistant (`/assistant`)** | Vitest (`assistant.test.js`, `questionProvider.test.js`) + Live E2E + Chrome CDP | `GET /assistant` confirms `geminiAvailable: false`, `POST /assistant` with `provider: 'local'` returns `200` deterministic fallback (`generated: false`), citation validation (Vitest), browser query verified. | Live Gemini generation not tested (no `GEMINI_API_KEY` configured). | None. | Requires independently configured `GEMINI_API_KEY` for live AI generation. |
| **I. Artifact Journals (`/evidence/:id/journal`)** | Vitest (`artifactJournal.test.js`, `sourceReview.test.js`, `sourceSuggestion.test.js`) + Live E2E | Research & Planning evidence journal retrieval (`200`), revision history, source review/suggestions (Vitest). | Journal UI modal editing not clicked in Chrome. | None. | None. |
| **J. Faculty Evaluation (`/faculty`)** | Vitest (`evaluation.test.js`, `facultySummary.test.js`) + Live E2E + Chrome CDP | Student blocked from submitting faculty evaluation (`400`/`403`), outsider blocked from `/faculty-workspace` (`403`), weighted rubrics and revision history (Vitest), student view verified in Chrome. | Faculty-role browser rubric submission not clicked in Chrome. | None. | None. |
| **K. GitHub (`/github`)** | Vitest (`github.test.js`, `githubFixtures.test.js`, `githubReadOnly.test.js`, `githubPilot.test.js`, `githubStore.test.js`, `githubSync.test.js`) + Live E2E + Chrome CDP | Fixture mode verified: `/api/v1/github/callback` returns `503`, `/api/v1/github/webhook` returns `503` without live mode, `/github/status` returns `200`, fixture UI verified in Chrome. | Live GitHub App sync intentionally disabled. | None. | Live GitHub App webhook/sync requires V2 GitHub App configuration. |

---

## D. Security Results

| Security Control | Executed Verification | Finding | Severity |
| :--- | :--- | :--- | :--- |
| **HTTP-Only Cookies & Session Invalidation** | Smoke test + Live E2E | `teamproof_v2_session` issued with `HttpOnly`; revoked immediately on `/auth/logout` (`401` on subsequent `/auth/me`). | Passed |
| **CSRF / Origin / Cross-Site Protection** | Smoke test + Live E2E | Requests with `Origin: http://evil.example.com` or `http://localhost:5173` rejected (`403`); `Sec-Fetch-Site: cross-site` rejected (`403`). | Passed |
| **Security Headers & Cache Control** | Live E2E | `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and `Cache-Control: private, no-store` verified on responses. | Passed |
| **IDOR & Cross-Project Isolation** | Vitest (`isolation.test.js`) + Live E2E | Outsider receives `403` across project, tasks, evidence, DNA, leadership, GitHub, and faculty-workspace endpoints; `404` on foreign `/uploads/:filename`. | Passed |
| **File Upload Validation & Path Traversal** | Live E2E + Vitest (`scan.test.js`) | `.txt` upload rejected (`400`); `/uploads/..%2f..%2f.env` blocked; anonymous download denied (`401`). | Passed |
| **Malware Scanner Fail-Closed** | Vitest (`scan.test.js`) | Unit/integration tests verify fail-closed `503` when daemon is required and unavailable. | Passed (Synthetic) |

**Browser-verified security behaviors:** Protected route redirect to `/login`, login error banner rendering, session persistence on reload, and post-logout redirect were verified in headless Chrome (see `TEAMPROOF_V2_BROWSER_QA_REPORT.md`).

---

## E. Browser and Responsive Results

- **Browser Automation Status:** **Executed via Google Chrome (`--headless=new`, CDP on port `9222`).**
- **Routes & Viewports:** All **16** routes verified across `1440×900`, `1366×768`, `768×1024`, and `390×844` with **0** horizontal overflow, **0** console errors (after fixing `useProjectSelection.js`), **0** uncaught exceptions, and **0** failed network requests.
- **Screenshots:** **20** PNG screenshots captured in `docs/testing/screenshots/`.
- **Details:** See `TEAMPROOF_V2_BROWSER_QA_REPORT.md`.

---

## F. Known Limitations

1. **GitHub Live Sync Disabled:** `GITHUB_MODE=fixture` is active; live GitHub App callbacks and webhooks return `503`.
2. **Gemini AI Live Generation:** No `GEMINI_API_KEY` is configured (`geminiAvailable: false`); Project Assistant runs in deterministic local fallback mode.
3. **Production Infrastructure:** Transactional SMTP email, host ClamAV (`clamd.sock`), HTTPS, and hosted MongoDB/storage are not configured in this local environment.
4. **Remaining Untested UI Flows:** Multi-user UI handoffs across two simultaneous browser sessions, `/forgot-password` UI submission, and Safari/Firefox/physical mobile devices were not tested.

---

## G. Final Status

**READY WITH KNOWN LIMITATIONS**

All backend, security, database-isolation, build, smoke, automated regression (`36/36` files, `270/270` tests), live E2E API/IDOR (`13/13`), and headless Chrome browser QA checks (`16/16` routes, `4` viewports, `20` screenshots) passed against the running local stack (`127.0.0.1:5192` / `127.0.0.1:5092` / `127.0.0.1:27292`). Live Gemini/GitHub/ClamAV/SMTP integrations remain in their expected local fixture/fallback modes.
