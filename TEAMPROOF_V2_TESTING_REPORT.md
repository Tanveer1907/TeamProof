# TeamProof 2.0 — End-to-End Testing & QA Report

> **Test Date:** December 13, 2026  
> **Repository:** `TeamProof` (`main` @ `5d2467b`, with local V2 runtime compatibility updates)  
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
| **A. Authentication (`/login`, `/register`, `/api/v1/auth`)** | Vitest (`api.test.js`, `recovery.test.js`) + Live E2E | Weak password rejected (`400`), synthetic registration (`201`), duplicate email rejected, invalid login (`401`), `HttpOnly` cookie `teamproof_v2_session`, `/auth/me` (`200`), logout invalidation (`401` after). | Live browser form interaction not run (see Section E). | None during this cycle. | Password recovery email uses local/transactional adapter rather than live SMTP. |
| **B. Workspace & Dashboard (`/workspace`, `/dashboard`)** | Vitest (`isolation.test.js`, `authority.test.js`) + Smoke + Live E2E | Project creation (`201`), member addition, dashboard overview (`200`), strict outsider `403` on project/member endpoints. | Live browser navigation/refresh not run (see Section E). | None during this cycle. | None. |
| **C. Tasks, Milestones & Evidence (`/tasks`, `/evidence`)** | Vitest (`api.test.js`, `isolation.test.js`, `scan.test.js`) + Live E2E | Milestone creation (`201`), task creation/update, member delete blocked (`403`), valid PNG upload (`201`), invalid `.txt` upload rejected (`400`), no self-verification enforced, teammate verification (`201`), protected download (`401` anon, `404` outsider, `200` member). | Live browser drag/UI state not run. | Previously fixed in local setup: `attachment.js` updated to recognize `.local/v2-runtime/` for synthetic screening. | Host ClamAV (`clamd.sock`) is not installed; uses synthetic structural screening in local dev/test. |
| **D. Contribution Passport (`/passport`)** | Vitest (`passport.test.js`, `passportPagination.test.js`, `sharing.test.js`, `reports.test.js`) + Live E2E | `/passport/me` (`200`), pagination, private-by-default isolation, sharing expiry/revocation, report export/redaction (covered by Vitest). | Live browser UI rendering not run. | None. | None. |
| **E. Project DNA (`/dna`)** | Vitest (`dna.test.js`, `context.test.js`) + Live E2E | Leader DNA v1 creation (`201`), non-leader DNA write blocked (`403`), immutable version integrity (Vitest). | Live browser UI rendering not run. | None. | None. |
| **F. Contributions & Attribution (`/contributions`)** | Vitest (`attribution.test.js`, `dispute.test.js`, `recognition.test.js`) + Live E2E | Attribution retrieval (`200`), confirmation, correction, dispute, and self-approval blocks (covered by Vitest). | Live browser UI rendering not run. | None. | None. |
| **G. Leadership Succession (`/leadership`)** | Vitest (`leadership.test.js`, `commandRecovery.test.js`, `authority.test.js`) + Live E2E | Leadership status (`200`), offer/acceptance/rejection, atomic authority handoff, interrupted transfer recovery (covered by Vitest). | Live browser UI rendering not run. | None. | None. |
| **H. Project Assistant (`/assistant`)** | Vitest (`assistant.test.js`, `questionProvider.test.js`) + Live E2E | `GET /assistant` confirms `geminiAvailable: false`, `POST /assistant` with `provider: 'local'` returns `200` deterministic fallback (`generated: false`), citation validation (Vitest). | Live Gemini generation not tested (no `GEMINI_API_KEY` configured). | None. | Requires independently configured `GEMINI_API_KEY` for live AI generation. |
| **I. Artifact Journals (`/evidence/:id/journal`)** | Vitest (`artifactJournal.test.js`, `sourceReview.test.js`, `sourceSuggestion.test.js`) + Live E2E | Research & Planning evidence journal retrieval (`200`), revision history, source review/suggestions (covered by Vitest). | Live browser UI rendering not run. | None. | None. |
| **J. Faculty Evaluation (`/faculty`)** | Vitest (`evaluation.test.js`, `facultySummary.test.js`) + Live E2E | Student blocked from submitting faculty evaluation (`400`/`403`), outsider blocked from `/faculty-workspace` (`403`), weighted rubrics and revision history (Vitest). | Live browser UI rendering not run. | None. | None. |
| **K. GitHub (`/github`)** | Vitest (`github.test.js`, `githubFixtures.test.js`, `githubReadOnly.test.js`, `githubPilot.test.js`, `githubStore.test.js`, `githubSync.test.js`) + Live E2E | Fixture mode verified: `/api/v1/github/callback` returns `503`, `/api/v1/github/webhook` returns `503` without live mode, `/github/status` returns `200`. | Live GitHub App sync intentionally disabled. | None. | Live GitHub App webhook/sync requires V2 GitHub App configuration. |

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

**Unverified in live browser:** Visual DOM rendering of security error banners and client-side redirect behavior in an interactive Chrome session.

---

## E. Browser and Responsive Results

- **Browser Automation Status:** **Not executed (Blocked by environment).**
  - The browser subagent attempted to connect to Google Chrome via Chrome DevTools and failed with `ENOENT: no such file or directory, open '/Users/tanveersingh/Library/Application Support/Google/Chrome/DevToolsActivePort'`.
  - Playwright is not installed in `node_modules` or `~/Library/Caches/ms-playwright/`.
- **Viewports (`1440×900`, `1366×768`, `768×1024`, `390×844`):** Not verified in a live headless/headed browser during this run; no screenshots were captured.
- **To enable live Chrome E2E & screenshot verification:** Open Google Chrome, navigate to `chrome://inspect/#remote-debugging`, enable remote debugging, and re-run the browser QA pass.

---

## F. Known Limitations

1. **GitHub Live Sync Disabled:** `GITHUB_MODE=fixture` is active; live GitHub App callbacks and webhooks return `503`.
2. **Gemini AI Live Generation:** No `GEMINI_API_KEY` is configured (`geminiAvailable: false`); Project Assistant runs in deterministic local fallback mode.
3. **Production Infrastructure:** Transactional SMTP email, host ClamAV (`clamd.sock`), HTTPS, and hosted MongoDB/storage are not configured in this local environment.
4. **Live Browser / Responsive Coverage:** Interactive Chrome DOM, console, and multi-viewport visual checks could not run because Chrome remote debugging was disabled.

---

## G. Final Status

**READY WITH KNOWN LIMITATIONS**

All backend, security, database-isolation, build, smoke, and automated regression checks (`36/36` files, `270/270` tests, `13/13` live E2E API/IDOR checks) passed against the running local stack (`127.0.0.1:5192` / `127.0.0.1:5092` / `127.0.0.1:27292`). Live interactive browser/responsive verification remains unexecuted until Chrome remote debugging is enabled, and live Gemini/GitHub/ClamAV integrations remain in their expected local fixture/fallback modes.
