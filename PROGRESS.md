# TeamProof 2.0 — Progress & Architecture Overview

This document summarizes what was built in **TeamProof 1.0** (`main`) and what has been implemented in **TeamProof 2.0** (`kartikyawork`) so team members and AI assistants can quickly understand the codebase.

---

## 1. What Was Done Earlier (TeamProof 1.0 Baseline)

TeamProof 1.0 established the core MERN monorepo (`apps/api`, `apps/web`, `packages/shared`) for academic project tracking:

- **Authentication & Sessions**: Student registration, login/logout, profile updates, and password changes using `argon2` hashing and HTTP-only cookie sessions (`Session` model).
- **Projects, Teams & Tasks**: Project creation (`Project`), role-based membership (`Membership`: `owner`, `member`, `faculty_reviewer`), milestones (`Milestone`), and task boards (`Task` with `CC-*` IDs, priorities, statuses, and assignees).
- **Contribution Evidence & Reviews**: Evidence submissions (`Evidence` with `EV-*` IDs, local file uploads, external links) and peer/faculty review (`EvidenceReview`) with backend enforcement blocking self-verification.
- **GitHub Integration**: GitHub App installation metadata, webhook handling, repository activity sync (`GitHubActivity`, `GitHubInstallation`), contributor mapping, and activity-to-task/evidence linking.
- **Faculty Review Workspace & Notifications**: Role-restricted faculty view (`/faculty`) with deterministic project summaries, in-app `Notification` polling, and light/dark theme support.

---

## 2. What Is Done in TeamProof 2.0 (`kartikyawork`)

TeamProof 2.0 expands the platform into a person-first, evidence-backed contribution and verification system while preserving the existing academic workspace workflows.

### Backend (`apps/api/src/`)

- **Security, Isolation & Hardening (`server.js`, `config/local.js`, `config/db.js`, `middleware/auth.js`)**:
  - Strict environment and database target validation, loopback-only CORS/origin checks, `Sec-Fetch-Site` cross-site blocking, `Cache-Control: private, no-store`, security headers (`X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`), and `/api/ready` readiness probe.
  - Hardened `/uploads/:filename` file streaming (`O_NOFOLLOW`, single-link check, size limit, active membership and current session re-verification) plus `malwareScanner.js` and `attachment.js`.
  - Verified recipient isolation on `/api/v1/notifications`.
- **Private Contribution Passport (`routes/passportRoutes.js`, `controllers/passportController.js`, `services/passportService.js`)**:
  - `GET /api/v1/passport/me` (and paginated continuations) returning a private, self-only projection of sanitized profile fields, active-membership projects, and the user's own legacy evidence with original provenance and review status.
- **Project DNA Versioning (`models/ProjectDNA.js`, `routes/dnaRoutes.js`, `services/dnaService.js`, `services/contextService.js`)**:
  - Structured, versioned project context and requirements approved by the project leader (`/api/v1/projects/:projectId/dna`).
- **Official Attributions, Confirmation & Recognition (`models/Attribution.js`, `routes/attributionRoutes.js`, `services/attributionService.js`, `services/recognitionService.js`)**:
  - Leader-issued official contribution records, subject acknowledgement/correction/dispute flows, and durable recognition rules (`/api/v1/projects/:projectId/attributions`).
- **Voluntary Leadership Succession (`routes/leadershipRoutes.js`, `services/leadershipService.js`, `services/authority.js`, `services/commandRecovery.js`)**:
  - Leader transfer offers, recipient acceptance, atomic authority handoff, and recovery (`projectMembershipRecovery.js`) at `/api/v1/projects/:projectId/leadership`.
- **Project Assistant & Artifact Journals (`routes/assistantRoutes.js`, `routes/artifactRoutes.js`, `models/ArtifactRevision.js`, `services/assistant*.js`, `services/artifactJournal.js`, `services/journalQuestion.js`)**:
  - Bounded, project-scoped assistant context and cited draft suggestions (with Gemini adapter and local deterministic fallback) plus artifact revision journals for research and design work.
- **Evaluation, Controlled Sharing & Reports (`models/Evaluation.js`, `models/PassportShare.js`, `routes/evaluationRoutes.js`, `routes/sharingRoutes.js`, `routes/reportRoutes.js`)**:
  - Structured human evaluation rubrics, time-bounded/revocable sharing of confirmed Passport entries (`sharingService.js`), and redacted/authorized report exports (`reportService.js`).
- **Account Recovery & Mail (`routes/accountRoutes.js`, `services/recoveryDelivery.js`, `services/transactionalMail.js`)**:
  - Tokenized password recovery and local/transactional mail delivery adapters.
- **Read-Only GitHub Fixtures & Pilot (`models/GitHubReceipt.js`, `services/github*.js`)**:
  - Local fixture-mode GitHub ingestion, identity mapping, receipt tracking, and read-only sync/pilot helpers (live GitHub App operations remain gated in fixture mode).

### Frontend (`apps/web/src/`)

- **New & Updated Pages (`App.jsx`, `layouts/DashboardLayout.jsx`)**:
  - `/workspace` (`WorkspacePage.jsx`) — unified project creation, selection, and team workspace management
  - `/passport` (`PassportPage.jsx`) — private Contribution Passport view with sharing (`SharePanel.jsx`) and report export (`ReportButton.jsx`)
  - `/dna` (`ProjectDnaPage.jsx`, `DnaAssistant.jsx`) — Project DNA versioning and review
  - `/contributions` (`AttributionPage.jsx`) — official contribution issuance, confirmation, and disputes
  - `/leadership` (`LeadershipPage.jsx`) — leadership transfer offers and succession
  - `/assistant` (`AssistantPage.jsx`) — bounded project assistant and source review (`ArtifactJournal.jsx`, `PatchReview.jsx`)
  - `/github` (`GitHubActivityPage.jsx`, `GitHubReview.jsx`, `GitHubSuggestion.jsx`) — GitHub activity and contribution suggestions
  - `/faculty` (`FacultyWorkspacePage.jsx`, `EvaluationPanel.jsx`) — faculty review and evaluation rubrics
  - `/profile` (`ProfilePage.jsx`, `AccountData.jsx`) — account profile and personal data controls

### Testing & Verification (`apps/api/test/`)

- **36 Vitest test files (270 tests)** covering authentication, session/recovery, notification privacy, isolation, Passport pagination, Project DNA, attributions/disputes/recognition, leadership authority/recovery, assistant/source review, GitHub fixtures/sync, evaluation, sharing, and reports.

---

## 3. Quick Map for Contributors & AI Assistants

- **API Entrypoint**: `apps/api/src/server.js` (mounts all `/api/v1/*` routers, `/api/health`, `/api/ready`, `/uploads/:filename`)
- **Web Entrypoint**: `apps/web/src/App.jsx` (defines public and `ProtectedRoute` routes under `DashboardLayout`)
- **Shared Constants**: `packages/shared/src/index.js` (roles, task/evidence/notification enums)
- **Runtime & Build Scripts**: `scripts/init.mjs`, `scripts/check.mjs`, `scripts/release-api.mjs`, `scripts/smoke.mjs`, `scripts/local`
- **Current Environment Notes**:
  - `apps/api/src/config/local.js` is configured for isolated local development (`127.0.0.1` ports `5092`/`5192`/`27292`, `GITHUB_MODE=fixture`, `.env` generated from `.env.example`).
  - Live GitHub App callbacks/sync and production deployment configs are intentionally disabled/excluded in this branch.
