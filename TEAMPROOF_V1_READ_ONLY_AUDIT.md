# TeamProof — V1 Read-Only Audit Report

> **Audit Mode:** Strictly Read-Only (`MongoClient` read queries only; zero writes/updates/deletes)  
> **Source Database:** `teamproof` (V1 Atlas)  
> **Safety:** Zero emails, names, password hashes, connection strings, or file contents exposed.

---

## 1. Entity Counts (`teamproof`)

| Collection | Record Count | Migration Action |
| :--- | :---: | :--- |
| `users` | `4` | Migrate (preserve `_id`, normalized email, `argon2id` hash; init `sessionVersion: 0`) |
| `projects` | `1` | Migrate (preserve `_id`, metadata, owner; backfill `taskCounter` & `leaderMembership`) |
| `memberships` | `4` | Migrate (preserve `_id`, roles, active statuses) |
| `milestones` | `0` | Eligible (0 records present) |
| `tasks` | `5` | Migrate (preserve `_id`, `taskIdStr`, assignee, status) |
| `evidences` | `3` | Migrate (preserve `_id`, provenance; **attachment resolution required**, see Section 4) |
| `evidencereviews` | `3` | Migrate (preserve `_id`, reviewer, decision, comment) |
| `activities` | `18` | Migrate (preserve audit log) |
| `notifications` | `14` | Migrate (preserve recipient, read state, metadata) |
| `githubactivities` | `2` | Migrate (preserve historical provenance; unbound to V2 partial unique index) |
| `githubinstallations` | `1` | **Excluded** (V1 GitHub App installation; await dedicated V2 GitHub App decision) |
| `sessions` | `1` | **Excluded** (incompatible raw session tokens; users establish fresh V2 sessions) |

---

## 2. Student Account & Password Continuity Check

| Masked Account | ID Prefix | Role | Email Domain | Hash Algorithm | Duplicate Email |
| :--- | :--- | :--- | :--- | :--- | :---: |
| `Student_1` | `6b06f8...` | `student` | `chitkara.edu.in` | `argon2id` | No |
| `Student_2` | `6b06f9...` | `student` | `chitkara.edu.in` | `argon2id` | No |
| `Student_3` | `6b06fa...` | `student` | `chitkara.edu.in` | `argon2id` | No |
| `Student_4` | `6b06fa...` | `student` | `chitkara.edu.in` | `argon2id` | No |

- **Total Users:** `4` | **Duplicate Normalized Emails:** `0` | **Argon2id Hashes:** `4 / 4` (100% compatible with V2 `argon2.verify()`).

---

## 3. Referential Integrity & Orphan Check

| Relationship Check | Orphan Count |
| :--- | :---: |
| Projects missing owner | `0` |
| Memberships missing user or project | `0` |
| Tasks missing project | `0` |
| Tasks missing assignee | `0` |
| Milestones missing project | `0` |
| Evidence missing project or contributor | `0` |
| Evidence missing linked task | `0` |
| EvidenceReviews missing evidence or reviewer | `0` |

All foreign keys across the 4 student accounts and their project are **100% intact**.

---

## 4. Attachment Inventory & V2 Structural Screening (`apps/api/uploads/`)

| Evidence ID | Ext | Basename Regex | Exists on Disk | Symlink | Size (Bytes) | `<= 10 MB` | SHA-256 Prefix | V2 Structural Check | Finding |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- | :---: | :--- |
| `EV-01` | `.pdf` | Pass | Yes | No | `1,293` | Yes | `99a438edf964...` | **FAIL** | Missing `%PDF-` header / `%%EOF` trailer (non-PDF content saved with `.pdf` extension). |
| `EV-02` | `.pdf` | Pass | Yes | No | `135,307` | Yes | `d3b0b795cabc...` | **FAIL** | Missing `%PDF-` header / `%%EOF` trailer. |
| `EV-03` | `.pdf` | Pass | Yes | No | `617,587` | Yes | `ec5ee5df0180...` | **FAIL** | Valid PDF header/trailer, but contains V2-disallowed `/ObjStm`/`/EmbeddedFiles` or active action tokens (`/OpenAction`/`/JS`). |

### Required Resolution Before Real Cutover
- Because V2 enforces strict structural screening in `apps/api/src/services/attachment.js`, the migration tool **stops and flags** `EV-01`, `EV-02`, and `EV-03` by default rather than silently dropping attachments or bypassing V2 security.
- Before real cutover, the operator must either:
  1. Replace/re-export those 3 files as V2-compliant static PDFs/PNGs, **or**
  2. Explicitly authorize migrating `EV-01`–`EV-03` metadata with `fileUrl` cleared (preserving title, description, external links, and reviews).
