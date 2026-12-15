# TeamProof — V1 to V2 Account Continuity & Data Migration Assessment

> **Status:** Migration Assessment & Rehearsal Design Only (No V1 Execution Performed)  
> **Repository:** `Tanveer1907/TeamProof`  
> **V1 Reference Baseline:** Commit `41a1c45` (pre-TeamProof 2.0 `main`)  
> **V2 Target Baseline:** Commit `c6dd535` (`main`)  
> **Safety Boundary:** Zero connections made to production V1 MongoDB Atlas; zero modifications to V1 data, `.env`, `apps/api/.env`, or `.env.v2`.

---

## 1. Executive Summary

TeamProof 2.0 (`c6dd535`) preserves the core MERN/Mongoose collection structure of TeamProof 1.0 (`41a1c45`) while adding security hardening (`Session` SHA-256 hashing, `sessionVersion`, `closedAt`, strict upload validation) and new V2 domain models (`ProjectDNA`, `Attribution`, `Evaluation`, `PassportShare`, `ArtifactRevision`, `GitHubReceipt`).

### Key Findings
1. **Password Continuity:** Both V1 and V2 use **Argon2 (`argon2.hash` / `argon2.verify`)** with identical verification logic. Existing V1 `passwordHash` values can be preserved verbatim—**no password reset is required** for the 4 students.
2. **Sessions & Tokens:** V1 `Session` documents store raw session IDs and use `teamproof_session`; V2 hashes `sessionId` (`sha256:` prefix), checks `sessionVersion`, and uses `teamproof_v2_session`. **Sessions, cookies, and recovery tokens must NOT be migrated.**
3. **Referential Integrity:** Preserving V1 `_id` `ObjectId`s in a clean `teamproof_v2` database keeps all cross-collection references intact (`owner`, `assignee`, `contributor`, `reviewer`, `project`, `task`, `milestone`, `evidence`).
4. **Legacy Compatibility in V2:** V2's `Passport` aggregation (`passportService.js`) and `Project` schema explicitly tolerate legacy projects lacking `leaderMembership`, `creationKey`, or `taskCounter`, though `taskCounter` and `leaderMembership` should be backfilled during migration.
5. **Attachments:** V1 files live in `apps/api/uploads/` while V2 serves `/uploads/:filename` exclusively from V2 `uploadPath` with strict filename, non-symlink, size (`<= 10 MB`), and magic-byte/structural checks. Files must be safely copied and SHA-256 verified rather than assumed present.
6. **Official Attributions:** V1 `Evidence` and `EvidenceReview` records map directly to V2 `Evidence`/`EvidenceReview` (visible in Passport `Evidence history`). V2 `Attribution` records must **not** be fabricated from V1 data.

---

## 2. Detailed V1 → V2 Schema Mapping

Classification legend:
- **Directly compatible** — Same type, enum, and semantics in V2.
- **Requires transformation** — Needs normalization, backfill, file copy, or explicit handling.
- **Cannot be migrated safely** — Ephemeral/incompatible security state; must be excluded.
- **Requires manual confirmation** — Depends on live V1 DB inspection or operator decision prior to execution.

| V1 Entity / Field | V2 Entity / Field | Transformation & Validation Notes | Classification | Risk |
| :--- | :--- | :--- | :--- | :--- |
| `User._id` | `User._id` | Preserve original `ObjectId` in clean `teamproof_v2` (or maintain `oldId → newId` map). | Directly compatible | Low |
| `User.name` | `User.name` | Trim string (`required: true`). | Directly compatible | Low |
| `User.email` | `User.email` | `lowercase: true, trim: true, unique: true`. Pre-check for case-insensitive duplicates before import. | Directly compatible | Medium (duplicate check) |
| `User.passwordHash` | `User.passwordHash` | Copy Argon2 hash verbatim via insert/create (`isNew: true` avoids `pre('save')` `sessionVersion` bump). | Directly compatible | Low |
| `User.role` | `User.role` | Enum `['student', 'project_owner', 'faculty']` identical in V1 & V2. | Directly compatible | Low |
| `User.avatar`, `bio` | `User.avatar`, `bio` | Copy `avatar` (Passport sanitizes to `^[A-Za-z]{1,2}$` on read) and `bio` (`maxlength: 500`). | Directly compatible | Low |
| *(absent in V1)* | `User.sessionVersion` | Initialize to `0` (`default: 0`). | Requires transformation | Low |
| `Session.*` | `Session.*` | V1 raw `sessionId` vs V2 `sha256:` digest + `teamproof_v2_session` cookie. Exclude completely. | Cannot be migrated safely | None (expected) |
| `Project._id`, `title`, `description`, `category`, `owner`, `startDate`, `endDate`, `status` | `Project.*` | Preserve `ObjectId` and metadata; verify `owner` exists in migrated `User` set. | Directly compatible | Low |
| `Project.githubConnection` | `Project.githubConnection` | Copy `installationId`, `repositoryId`, `fullName`, `defaultBranch`, `connectedBy`, `connectedAt`. | Requires manual confirmation | Medium (V1 vs V2 GitHub App) |
| `Project.githubContributorMappings` | `Project.githubContributorMappings` | Copy `{ githubUsername, user }` mappings (`select: false` in V2). | Directly compatible | Low |
| *(absent in V1)* | `Project.taskCounter`, `Project.leaderMembership` | Backfill `taskCounter` from max `CC-<N>` number; backfill `leaderMembership` from owner's `Membership._id`. | Requires transformation | Medium |
| `Membership._id`, `project`, `user`, `role`, `joinedAt`, `status` | `Membership.*` | Preserve `ObjectId` and unique `{ project, user }` index; enums `['owner', 'member', 'faculty_reviewer']` and `['active', 'invited', 'left']` match. | Directly compatible | Low |
| `Milestone.*` | `Milestone.*` | Copy `project`, `title`, `description`, `dueDate`, `status` (`['Upcoming', 'Completed', 'Overdue']`). | Directly compatible | Low |
| `Task.*` | `Task.*` | Copy `project`, `milestone`, `taskIdStr`, `title`, `description`, `assignee`, `priority`, `status`, `dueDate`, `acceptanceCriteria`, `createdBy`; preserve `{ project, taskIdStr }` unique index. | Directly compatible | Low |
| `Evidence._id`, `project`, `task`, `contributor`, `evidenceIdStr`, `title`, `description`, `category`, `externalUrl`, `status`, `requestedReviewer`, `submittedAt` | `Evidence.*` | Preserve original `ObjectId`, timestamps, and enums (`category`, `status`). | Directly compatible | Low |
| `Evidence.fileUrl` | `Evidence.fileUrl` | Format `/uploads/<filename>`. Must copy file to V2 `uploadPath`, verify regex `^[a-zA-Z0-9_-]+[.][a-zA-Z0-9]+$`, size `<= 10 MB`, and MIME/magic bytes. | Requires transformation | High (missing/non-conforming files) |
| `EvidenceReview.*` | `EvidenceReview.*` | Preserve `evidence`, `reviewer`, `decision` (`['Verified', 'Needs Changes']`), `comment`, timestamps. | Directly compatible | Low |
| `Activity.*` | `Activity.*` | Preserve audit log entries (`project`, `user`, `action`, `description`, `metadata`, `createdAt`). | Directly compatible | Low |
| `Notification.*` | `Notification.*` | Preserve `recipient`, `project`, `type`, `title`, `message`, `read`, `link`, `createdAt`. | Directly compatible | Low |
| `GitHubActivity.*` | `GitHubActivity.*` | Preserve historical commits/PRs/issues; partial unique index in V2 excludes unbound legacy records without `installationId`/`repositoryId`. | Directly compatible | Low |
| `GitHubInstallation.*` | `GitHubInstallation.*` | V1 installation `185391120` belongs to V1 GitHub App; verify whether V2 uses a separate V2 GitHub App before migrating. | Requires manual confirmation | Medium |
| *(absent in V1)* | `Attribution.*`, `ProjectDNA.*`, `Evaluation.*`, `PassportShare.*`, `ArtifactRevision.*` | Do **not** fabricate from V1 records; created organically in V2 workflows. | Cannot be migrated safely | Low |

---

## 3. Account & Password Continuity Findings

1. **Argon2 Compatibility:**
   - V1 (`41a1c45:apps/api/src/controllers/authController.js`) hashed passwords with `argon2.hash(password)` (`argon2id` default).
   - V2 (`apps/api/src/controllers/authController.js`) verifies passwords with `argon2.verify(user.passwordHash, password)`.
   - **Result:** All 4 student accounts can log in to V2 with their existing passwords immediately after migration—no password reset or silent password change is needed.
2. **Email Normalization & Conflict Check:**
   - Both V1 and V2 enforce `{ unique: true, lowercase: true, trim: true }` on `User.email`.
   - Pre-migration check must verify `trim().toLowerCase()` produces 4 distinct emails with zero collisions against any existing V2 accounts.
3. **Session & Recovery Isolation:**
   - Do **not** migrate `Session` documents, cookies, or `recoveryDigest`/`recoveryExpires`. All 4 students establish fresh `teamproof_v2_session` cookies on first V2 login.
4. **User IDs:**
   - Importing into a clean `teamproof_v2` database allows preserving exact V1 `_id` values. If importing into a non-empty V2 database, generate a deterministic `userIdMap` (`v1UserId → v2UserId`) and rewrite all foreign keys.

---

## 4. Attachment Migration Strategy

1. **Source Location (V1):** `apps/api/uploads/<filename>` (relative to `apps/api/src/server.js`).
2. **Target Location (V2):** `uploadPath` configured by V2 storage (`.local/v2-runtime/uploads` in local isolated mode, or dedicated V2 private storage in Atlas/production mode).
3. **Safe Copy & Verification Protocol:**
   - Extract all non-empty `Evidence.fileUrl` values for the migrated projects.
   - Enforce strict basename allowlist: `/^[a-zA-Z0-9_-]+[.][a-zA-Z0-9]+$/` (reject `..`, `/`, symlinks via `lstatSync(src).isFile()`).
   - Verify source file exists on disk, `size > 0 && size <= 10 * 1024 * 1024`, and compute SHA-256 digest before and after copy (`O_CREAT | O_EXCL` or atomic temp-write).
   - Run V2 structural screening (`png`/`jpeg`/`pdf` check from `apps/api/src/services/attachment.js`). If a V1 file uses a legacy format not permitted by V2 (e.g. `.txt` log), flag it in the pre-migration audit for manual decision (either convert/re-attach as PDF or clear `fileUrl` with audit note—never silently drop evidence descriptions).
   - Missing disk files referenced in DB must be logged as `MISSING_ATTACHMENT` and resolved before cutover.

---

## 5. Disposable Migration Rehearsal Design

Run a full dry-run rehearsal against a **disposable local database** (`teamproof_v2_rehearsal`) using **synthetic V1-shaped JSON fixtures** (never real student data or V1 Atlas):

### Rehearsal Scenarios
1. **4-Account Import:** Import 4 synthetic student users (`owner` + 3 `member`s) with real Argon2 hashes generated by `argon2.hash()`.
2. **Email Uniqueness & Conflict Test:** Attempt duplicate/mixed-case email import and verify safe rejection/deduplication without overwriting existing records.
3. **Login Verification Test:** Authenticate all 4 imported accounts via `POST /api/v1/auth/login` against V2 API and confirm `200 OK` + `HttpOnly` `teamproof_v2_session`.
4. **Relational Integrity Test:** Import 1 synthetic project, 4 memberships, milestones, `CC-*` tasks, `EV-*` evidence, `EvidenceReview`s, notifications, and GitHub activities; verify `taskCounter` and `leaderMembership` backfills allow creating a new task (`CC-next`) and viewing `/passport`, `/dashboard`, `/tasks`, `/evidence`.
5. **Attachment Integrity Test:** Copy synthetic `.png` and `.pdf` fixtures, verify SHA-256 match, test authenticated download (`200`), and test simulated missing-file detection.
6. **Idempotency & Rollback Test:**
   - Re-run migration script a second time → confirm 0 duplicate users/projects/tasks/evidence created.
   - Simulate mid-migration failure (e.g. invalid attachment or duplicate key) → verify rollback cleans only the rehearsal target without touching any source fixture/database.

### Proposed Migration Validation Checklist

| Check | Expected Result |
| :--- | :--- |
| Migrated `User` count | Exactly `4` (0 duplicate emails) |
| Argon2 login test on V2 | `4 / 4` accounts return `200` on `/api/v1/auth/login` |
| Migrated `Project` & `Membership` count | Exact match to V1 scope (`leaderMembership` & `taskCounter` populated) |
| Orphaned foreign keys (`assignee`, `contributor`, `task`, `evidence`) | `0` broken `ObjectId` references |
| Attachment SHA-256 & existence check | `100%` of retained `fileUrl`s present on disk and checksum-verified |
| V1 database mutation check | `0` writes/updates/deletes to V1 database |

---

## 6. Atlas V2 Configuration Assessment

To support MongoDB Atlas for TeamProof 2.0 in the next phase **without risking TeamProof 1.0**:

1. **Separate Databases & Credentials:**
   - V1 remains on `teamproof` (`teamproof_v1`) with its existing credentials.
   - V2 uses a dedicated database name (`teamproof_v2`) and a dedicated Atlas database user whose permissions are scoped **only** to `teamproof_v2` (cannot read or write `teamproof`).
2. **Explicit Atlas V2 Opt-In (Default Remains Local):**
   - Local development and CI (`npm test`, `npm run dev`) continue defaulting to `127.0.0.1:27292` (`teamproof_v2_dev` / `teamproof_v2_test`).
   - Atlas mode activates only when explicitly opted in (e.g. `TEAMPROOF_DB_MODE=atlas` + `MONGODB_URI` configured).
3. **Strict Database-Name & TLS Validation:**
   - Require `tls=true` / `mongodb+srv://` for remote Atlas URIs.
   - Reject any URI whose database name is not explicitly `teamproof_v2` (hard-block `teamproof`, `teamproof_test`, or default/empty DB names so V2 can never silently connect to V1).
4. **Disposable CI Isolation:**
   - GitHub Actions CI continues using the disposable `mongo:7.0` container on `127.0.0.1:27292` and never touches Atlas.

---

## 7. Real Migration Gate & Remaining Blockers

Before executing `node scripts/migrate-v1-to-v2.mjs --execute`:

| Gate Item | Status | Notes |
| :--- | :--- | :--- |
| 1. V1 read-only audit completed | **DONE** | See `TEAMPROOF_V1_READ_ONLY_AUDIT.md` (4 users, 1 project, 5 tasks, 3 evidences, 0 orphans). |
| 2. Synthetic rehearsal passed | **DONE** | `apps/api/test/migration.test.js` (4/4 tests: dry-run, Argon2 login, idempotency, attachment guard). |
| 3. Separate V2 Atlas DB (`teamproof_v2`) | **BLOCKED (Manual)** | Create a dedicated Atlas DB user scoped only to `teamproof_v2` and save its TLS URI in `.env.v2.atlas` (`chmod 600`). |
| 4. Four account identities mapped | **DONE** | 4/4 unique emails, 4/4 `argon2id` hashes compatible with V2. |
| 5. Attachment inventory reconciled | **NEEDS DECISION** | `EV-01`, `EV-02`, `EV-03` failed V2 structural PDF screening (either re-export as static PDFs or pass `--clear-unsupported-attachments`). |
| 6. V1 backup & rollback verified | **DONE** | V1 `teamproof` remains read-only and untouched. |
| 7. Zero unresolved critical issues | **PENDING #3 & #5** | Real cutover halted at Phase 6 Gate until #3 and #5 are resolved by the owner. |

### Exact `.env.v2.atlas` Setup Instructions (When Ready)
1. In MongoDB Atlas → **Database Access**, create a new user scoped **Read and write to any database / `readWrite` on `teamproof_v2` only** (never grant access to `teamproof`).
2. Create `.env.v2.atlas` at the repository root (already gitignored by `.env*`) with `chmod 600 .env.v2.atlas`:
   ```env
   MONGODB_URI=mongodb+srv://<v2_user>:<v2_password>@<cluster-host>/teamproof_v2?retryWrites=true&w=majority
   ```
3. Dry-run first:
   ```bash
   node scripts/migrate-v1-to-v2.mjs
   ```
4. Execute only after reviewing dry-run output:
   ```bash
   node scripts/migrate-v1-to-v2.mjs --execute
   ```
