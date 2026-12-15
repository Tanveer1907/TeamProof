# TeamProof 2.0 — Complete Historical Handover & Context Reference

> **Status:** Knowledge-Transfer Context Document  
> **Target Branch:** `main` (`8d97844727552c3f12be668426928a3766d5d871`, PR #3 merged)  
> **Handover Branch:** `kartikyawork`  
> **Previous Developer:** Kartikya Sokhal  
> **Purpose:** Self-contained historical context and architectural reference for TeamProof 2.0 development.

---

## 1. Boundaries of the Current Assignment

This document was created strictly as a **knowledge-transfer assignment**, not a development, setup, or deployment assignment. During this handover step:

- No repository cloning, pulling, branching, or pushing was performed.
- No dependencies were installed and no servers or databases were started.
- No application source code, `.env` files, or external integrations (Gemini, GitHub, email) were modified or configured.
- No historical backups, private credentials, or omitted local files were searched for or reconstructed.

All future code inspection, environment setup, verification, and feature development require separate explicit authorization from the current human owner.

---

## 2. Original TeamProof 1.0 Context

TeamProof 1.0 was built as an evidence-based academic project collaboration and contribution assessment platform (MERN monorepo: `apps/web`, `apps/api`, `packages/shared`) to address three core problems in student group projects:

1. **The Free-Rider Problem:** Eliminating ambiguity around who actually contributed to a team deliverable.
2. **Misleading Git Metrics:** Avoiding grading based purely on raw commit counts or lines of code.
3. **Invisibility of Non-Code Work:** Giving equal weight to research, system architecture, UI/UX design, documentation, and testing alongside software development.

TeamProof 1.0 established the baseline workspace:
- Argon2id authentication with HTTP-only cookie sessions.
- Project creation, role-based memberships (`owner`, `member`, `faculty_reviewer`), milestones, and 4-column Kanban task boards.
- Evidence submissions (`EV-*`) with file attachments, external links, and peer review enforcing **no self-verification**.
- GitHub App webhook integration, repository activity tracking, and contributor mapping.
- Faculty Review Workspace with human-controlled evaluation and light/charcoal-emerald dark themes.

---

## 3. Motivation for Version 2.0 & Ultimate Product Vision

Following the first academic evaluation, TeamProof 2.0 was developed to evolve the platform from a project-centric task/evidence tracker into a **person-first, evidence-backed contribution, verification, and durable recognition system** while preserving the academic workspace workflows.

### Ultimate Product Vision
- **Person-First Contribution Passport:** Every contributor owns a private, cross-project record of verified work with provenance, review status, and durable recognition.
- **Truthful Attribution & Accountability:** Official contributions are issued by project leaders, confirmed/acknowledged/disputed by members, and independently confirmed for leaders—preventing both free-riding and credit theft.
- **Human-Centered Academic Judgment:** AI assists with bounded, cited context and draft summaries, while **human faculty and peers retain full authority** over evaluations and grades.
- **Domain Parity:** Software engineers, researchers, and designers each have first-class workflows (GitHub intelligence, versioned research/design journals, and artifact revision tracking).
- **Privacy & Controlled Disclosure:** Contributors control selective sharing, expiry, and revocation of their verified Passport entries.

---

## 4. Architecture & Technology Stack

TeamProof 2.0 preserves the JavaScript ES Modules monorepo structure:

- **`apps/web`** — React 18, JSX, Vite, Tailwind CSS, React Router DOM, Axios, TanStack Query, React Hook Form, Zod, Lucide React, plus dedicated page stylesheets and original UI animations.
- **`apps/api`** — Node.js (Express.js, ES Modules), MongoDB / Mongoose, Argon2id, HTTP-only cookie sessions, Multer, Zod validation, Vitest & Supertest.
- **`packages/shared`** — Shared runtime constants, enums, and validation definitions.

---

## 5. Completed Post-Evaluation Development (Reported Functionality)

The following modules and capabilities were reportedly implemented during the Version 2.0 development cycle on `kartikyawork` (to be independently verified in the exported codebase once inspection is authorized):

### 5.1 Core Application
- Authentication, user accounts, project creation, team management, tasks, milestones, evidence submission, notifications, and faculty access.

### 5.2 Individual Contribution Passport
- Private individual profile (`/passport`) with cross-project contribution history and evidence history.
- Membership-aware access ensuring users only see projects where they hold active membership.
- Durable authorized recognition and contribution confirmation states.
- Individual-centric dashboard views and paginated API endpoints.

### 5.3 Project DNA
- Structured project context, requirements, and objectives.
- Approved immutable versions (`ProjectDNA`) with version history.
- Project-specific contextual retrieval and cited extracts.

### 5.4 Contribution Engine & Leadership Succession
- Leader-issued official contributions (`Attribution`).
- Member confirmation, recognition requests, and correction requests.
- Independent confirmation of leader contributions.
- Voluntary leadership succession: transfer offers, recipient acceptance, and atomic authority handoff with full audit history.

### 5.5 AI Intelligence
- **Providers:** Gemini integration adapter, Apple Foundation Models integration, and a deterministic local fallback.
- **Guardrails:** Project-scoped AI context, structured output validation, and evidence-reference validation (preventing fabricated citations).
- **Coverage:** Fourteen assistant review purposes reportedly tested on synthetic data.

### 5.6 Software Contribution Intelligence (GitHub)
- GitHub fixture ingestion and signed source provenance (`GitHubReceipt`).
- Deduplication, related activity grouping, and generated-change detection.
- Local source-diff analysis and read-only GitHub adapter.
- Evidence-linked contribution suggestions (`GitHubSuggestion`, `GitHubReview`).

### 5.7 Research & Design Functionality
- Versioned research journals and versioned design journals (`ArtifactRevision`, `ArtifactJournal`).
- Cited changes, context-aware AI assistance, and domain-specific contribution workflows.

### 5.8 Trust & Human Evaluation
- Formal disputes and conflict-aware faculty mediation.
- Independent review workflows.
- Human-controlled evaluation with configurable weighted rubrics.
- Separate individual and project assessments with private evaluation revision histories.

### 5.9 Privacy & Reporting
- Selective contribution disclosure (`PassportShare`), sharing approval, sharing expiry, and permission withdrawal/revocation.
- Confidential faculty reports, individual contribution reports, project reports, and redacted print views.
- Account-data export and guarded account deletion.

### 5.10 UI/UX & Animation Direction
- Preserved TeamProof emerald/charcoal branding and refined light/dark themes.
- Professional landing page with interactive Passport preview.
- Original animations, smooth transitions, dashboard refinements, and responsive layouts.

### 5.11 Security
- Session credential hashing and explicit session invalidation.
- Stronger password requirements and tokenized password recovery workflows.
- Upload validation and protected evidence downloads (`O_NOFOLLOW`, single-link checks, active membership and session re-verification).
- Cross-account isolation and cross-project authorization.
- Fail-closed malware-scanning architecture (`malwareScanner.js`).
- Dependency remediation (0 matching npm advisories reported).

### 5.12 Database Engineering
- Bounded pagination across endpoints.
- Database-backed coordination and multi-process concurrency improvements.
- Interrupted project creation recovery and interrupted leadership recovery.
- Idempotent project creation and attachment reconciliation.

---

## 6. Historical Testing & Performance Results (Previous Environment)

> [!IMPORTANT]
> The metrics below belong to the **previous developer's local release-candidate environment**. They must **not** be presented as reproduced on the current owner's machine until independently verified after authorized setup.

| Verification Category | Historical Reported Result |
|---|---|
| Full API regression | 270 / 270 (passed twice) |
| Focused integration suite | 258 / 258 |
| Chromium browser journeys | 22 / 22 |
| HTTP acceptance | 4 / 4 |
| Assistant regression | 19 / 19 |
| Additional Node checks | 9 / 9 |
| Responsive captures | 102 / 102 |
| Sampled accessible control names | 215 / 215 |
| Production builds | Passed |
| Matching npm dependency advisories | 0 |
| Documentation references | 493 |
| Missing evidence files | 0 |
| Orphaned evidence files | 0 |

- Genuine Gemini generation was reportedly verified across all 14 assistant purposes using controlled synthetic test data.
- Historical local checkpoints (such as `41a1c45`, `f4739e8`, `8f26329`, `91208f6`, `636d3ce`, `71b71c9`, `ea1c80a`, `4f461e5`, `eda92ec`, `63b1ac4`, `4751a03`, `568ec5a`, `be65224`) and previous developer local workspace paths are **historical references only** and must not be checked out, restored, or configured in the current workspace.

### 6.2 Independently Verified Current Results (`main` @ `8d97844`)
- `node scripts/check.mjs`: Passed (`teamproof_v2_dev` on `127.0.0.1:27292`).
- `npm run build`: Passed (`packages/shared`, `apps/api`, `apps/web`).
- `npm test`: **36 / 36** test files passed, **270 / 270** tests passed.
- `node scripts/smoke.mjs`: Passed.
- Live E2E API & IDOR checks: **13 / 13** passed.
- Chrome Headless CDP Browser QA: **16 / 16** routes verified across 4 viewports with **20** screenshots in `docs/testing/screenshots/`.

---

## 7. Repository Contents and Intentionally Excluded Historical Materials

The previous developer (Kartikya Sokhal) has confirmed that **only the main TeamProof 2.0 application codebase was pushed** to GitHub (`kartikyawork`), and the wider internal development workspace was deliberately excluded.

### Expected in the Source-Only Export
- Frontend (`apps/web`) and backend (`apps/api`) source code, shared package (`packages/shared`), models, routes, controllers, services, middleware, React components, CSS/animations, AI and GitHub adapters, package manifests, lockfiles, build config, runtime scripts, automated tests, `.gitignore`, and sanitized config examples.

### Intentionally Excluded (Do Not Search For or Treat as Missing Defects)
- **Historical Documentation:** Astra/Antigravity reports, AI handoff files (`AI_HANDOFF.md`, `PROJECT_STATE.md`, `DEVELOPMENT_RECORD.md`, `MASTER_EXECUTION_PLAN.md`, `FINAL_PRODUCT_SPECIFICATION.md`, `ULTIMATE_PRODUCT_VISION.md`, `AGENTS.md`, `NON_NEGOTIABLE_RULES.md`, `NEXT_TASK.md`, `RELEASE_SPRINT.md`, `SPRINT_SECURITY.md`, `ASSISTANT.md`, `GITHUB_READ_ONLY.md`, `PRODUCTION_READINESS.md`, `CASE_STUDY.md`, `DEMO_AND_VIVA.md`), brainstorming docs, internal ADRs, and academic slides.
- **Backup & Recovery Materials:** TeamProof 1.0/2.0 backups, MongoDB dumps, encrypted recovery archives, manifests, backup keys, and old local runtime directories.
- **Visual Development Artifacts:** The 102 historical responsive screenshots, before/after comparisons, animation recordings, ZIP review packages, and generated browser artifacts.
- **Private Configuration & Credentials:** Real `.env` files, Gemini API keys, GitHub App private keys/secrets, webhook secrets, MongoDB credentials, session/auth secrets, email credentials, certificates, and passwords.
- **Local Data:** Previous developer's MongoDB records, registered accounts, project/contribution records, uploaded evidence, evaluations, and AI conversation history.
- **Internal Git History:** Previous developer's full local Git history, intermediate checkpoints, private branches, and agent worktrees.

---

## 8. Independent Credential & Remaining Production Requirements

### 8.1 Independent Credential Policy
All external credentials must be configured **independently** by the current human owner when authorized. Never search for, extract, or reuse the previous developer's keys or accounts:
- **Gemini API:** Reuse the existing Gemini adapter with the new owner's independently authorized API key.
- **MongoDB:** Configure an independent local or hosted MongoDB instance.
- **Session & Webhook Secrets:** Generate fresh cryptographic secrets locally.
- **GitHub App / OAuth & Email:** Configure independent V2 GitHub App credentials and authorized transactional email credentials when needed.

### 8.2 Remaining External & Production Requirements (Post-Cycle Backlog)
- Live GitHub synchronization using a dedicated V2 GitHub App.
- Transactional email delivery through an authorized provider.
- Actual malware scanner installation and verification in the host environment.
- Independent encrypted disaster recovery.
- Authorization for Gemini processing of real project data.
- Hosted production database and private evidence storage.
- HTTPS configuration, monitoring, distributed security controls, and production-scale reliability testing.
- Safari, Firefox, physical mobile device, and comprehensive assistive-technology testing.
- Public deployment and real-world product validation.

---

## 9. Local V2 Setup, Environment & Commands

### 9.1 Isolated Local Configuration (No Secrets Committed)
- TeamProof 2.0 isolates its local runtime from TeamProof 1.0's `.env` and Atlas DB using `.env.v2` (mode `0600`, gitignored) and `.local/v2-runtime/` (`data/`, `uploads/`, `test-uploads/`):
  - `MONGODB_URI=mongodb://127.0.0.1:27292/teamproof_v2_dev`
  - `MONGODB_TEST_URI=mongodb://127.0.0.1:27292/teamproof_v2_test`
  - `PORT=5092`, `CLIENT_URL=http://127.0.0.1:5192`, `GITHUB_MODE=fixture`
  - `GITHUB_WEBHOOK_SECRET` and `FIXTURE_PASSWORD` generated locally as independent 32-byte hex values.
- Never commit `.env`, `.env.v2`, `apps/api/.env`, or `.local/` to Git.

### 9.2 Build, Test & Run Commands
- **Check isolated V2 DB & storage:** `node scripts/check.mjs`
- **Build shared + API + web:** `npm run build`
- **Run full automated suite (36 files):** `npm test`
- **Seed synthetic V2 demo data:** `npm run seed`
- **Start isolated V2 MongoDB (`27292`):** `mongod --bind_ip 127.0.0.1 --port 27292 --nounixsocket --dbpath ".local/v2-runtime/data"`
- **Start V2 API (`5092`) & Web (`5192`):** `npm run dev`
- **Run end-to-end smoke check:** `node scripts/smoke.mjs`

---

## 10. Future Onboarding & Repository Verification Checklist

When the current owner separately authorizes setup and verification:

1. Verify the active commit on the target branch (`kartikyawork` or merged `main`) directly from Git.
2. Inspect `package.json` files, lockfiles, and `packages/shared` + `apps/api` + `apps/web` directory structure.
3. Inspect `.env.example` and configure independent local `.env` variables, database targets, and fresh secrets.
4. Install dependencies using the repository's existing package manager and lockfile.
5. Verify all core source files, models, routes, and frontend pages exist (preserving existing modules rather than rewriting them).
6. Run production builds (`npm run build`) and automated tests (`npm test`) in the new environment.
7. Start backend and frontend locally, initialize synthetic data if required, and verify core workflows end-to-end.
8. Distinguish between genuine code defects vs. unconfigured external credentials before planning next development priorities.

---

## Current Verified State (December 15, 2026)

- **Branch:** `migration/v1-to-v2-assessment` (`221613a` + 8 uncommitted GitHub integration files, PR #5 open targeting `main`).
- **V1 → V2 Atlas Migration:** Executed into `teamproof_v2` (4 student accounts, 1 project, 4 memberships, 5 tasks, 3 evidences with dummy attachment references cleared, 3 reviews, 18 activities, 14 notifications, 2 historical GitHub activities).
- **Live GitHub Integration Restored:** Local V2 supports `GITHUB_MODE=live` with the existing `teamproof` App (`5904331`, Installation `185391120`), paginated commit/PR/issue sync (`29` commits, `5` PRs in `Tanveer1907/TeamProof`), owner-only contributor mapping via `GET /api/v1/projects/:projectId/members`, author summary/filtering, and signed webhook idempotency (PR review events `pull_request_review` remain unimplemented).
- **Latest Verification:** `node scripts/check.mjs` passed; `npm run build` exited `0`; `npm test` passed **37/37** files and **276/276** tests (`32.98s`, fixture mode); headless Chrome CDP Browser QA passed across `1440×900`, `768×1024`, and `390×844` with `0` console errors and `0` horizontal overflow.
