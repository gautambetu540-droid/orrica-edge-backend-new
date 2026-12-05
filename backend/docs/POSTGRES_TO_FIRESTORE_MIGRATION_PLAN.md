# Orrica Edge Backend — PostgreSQL + Prisma to Firebase Firestore Safe Migration Plan

## 1. Executive Summary & Compatibility Guarantees

- **Current Primary Datastore:** PostgreSQL via Prisma ORM (`prisma/schema.prisma`, `src/prisma/client.ts`), running on Express (`src/server.ts`) deployed to Render with CORS support for the Vercel frontend (`https://orricaedge.com`, `https://www.orricaedge.com`, `*.vercel.app`).
- **Completed Foundation (Phase 0):**
  - Installed `firebase-admin` (`^14.5.1`).
  - Added environment-driven configuration in `src/config/index.ts` and `src/config/firebase.ts` using `FIREBASE_SERVICE_ACCOUNT` and `FIREBASE_PROJECT_ID`.
  - Integrated non-blocking initialization in `src/server.ts` plus safe diagnostics in `/health`, `/api/health`, `/health/ready`, and `/health/firebase`.
  - **PostgreSQL & Prisma remain untouched and active** until full backfill, shadow dual-write, parity validation, and cutover testing complete.

---

## 2. Existing Architecture Inventory

### 2.1 PostgreSQL + Prisma Models (`prisma/schema.prisma` — 27 Models, 18 Enums)

| Domain | Prisma Models | Key Relations & Constraints | PostgreSQL-Specific Features |
| :--- | :--- | :--- | :--- |
| **Auth & RBAC** | `User`, `RefreshToken`, `RecruiterPermission` | `User` self-relations (`TeamLeaderRecruiters`, `SubAdminRecruiters`), unique `email` & `recruiterId`, `1:1` `RecruiterPermission` | `permissions` (`String[]`), `preferences` & `mfaBackupCodes` (`Json`), encrypted `mfaSecret` |
| **Clients & Jobs** | `Client`, `Job` | `Client 1:N Job`, `User 1:N Job` (`CreatedJobs`), `User M:N Job` (`RecruiterJobs`) | Unique `jobCode` & `slug`, `skills`/`languages` (`String[]`), `salaryMin/Max` (`Decimal`), `hiringProcess`/`faqs`/`applicationQuestions` (`Json`), `@@index([status, department, location])` |
| **Candidates & ATS** | `Candidate`, `Application`, `CandidateActivity`, `CandidateTimeline`, `CandidateStageTransition` | Unique `phone`, `email`, `candidateCode`; `@@unique([jobId, candidateId])` on `Application`; multi-FK links to `User` (`sourcingRecruiterId`, `teamLeaderId`, `ownerRecruiterId`, `createdById`, `archivedById`) & `Client` | Atomic `candidate_code_seq` SQL sequence (`src/utils/codeGenerators.ts`), `groupBy` (`status`, `location`, `noticePeriodDays`), `Decimal(4,1)` / `Decimal(10,2)`, `String[]` (`assignedRecruiterIds`, `skills`, `tags`), `$transaction` across 15+ handlers |
| **Interviews & Assessments** | `Interview`, `Assessment`, `AssessmentAttempt` | `Application 1:N Interview`; `Assessment 1:N AssessmentAttempt`; `Candidate 1:N AssessmentAttempt` | `questions` & `answers` (`Json`), `percentage` (`Decimal(5,2)`), aggregated into `/api/v1/admin/portal-data` & `/api/v1/dashboard/*` |
| **Commercial & Ops** | `Payout`, `ReplacementCase`, `Invoice` | Links `User`, `Candidate`, `Client`, `Job`; unique `invoiceNumber` | `Decimal(10,2)` financial fields |
| **Content & Comms** | `BlogPost`, `Inquiry`, `RecruiterApplication`, `Notification`, `EmailTemplate`, `EmailLog`, `AuditLog` | Unique `BlogPost.slug`, `EmailTemplate.templateKey`; `AuditLog` & `Notification` linked to `User` | Resend email logs, audit diffs (`oldValue`/`newValue` `Json`) |
| **Forms & Public** | `UniversalForm`, `UniversalFormSubmission`, `ContactInquiry`, `EmployerRequirement` | `UniversalForm 1:N UniversalFormSubmission`; optional `Candidate` link; unique `slug` | `fields` & `payload` (`Json`), dynamic schema auto-bootstrapped in `server.ts` |

### 2.2 Schema Bootstrap & Raw SQL Dependencies

- `src/scripts/bootstrap-db.ts` executes idempotent DDL on startup (`CREATE TYPE`, `ALTER TABLE`, `CREATE INDEX`, `candidate_code_seq`).
- `prisma.$transaction` is used across `application.controller.ts`, `candidate.controller.ts`, `candidate.archive.ts`, `candidate.import.ts`, `interview.controller.ts`, `recruiter.controller.ts`, `recruiter-application.controller.ts`, `team-leader.controller.ts`, `universal-form.controller.ts`, `user.controller.ts`, `admin-portal.controller.ts`, `candidateStatus.service.ts`, and `notification.service.ts`.
- `src/utils/codeGenerators.ts` uses `SELECT nextval('candidate_code_seq')` when PostgreSQL is active, with in-memory fallback.

### 2.3 Authentication, RBAC & Business Logic

- **JWT + MFA Middleware (`src/middlewares/auth.middleware.ts`):**
  - Accepts `Authorization: Bearer <token>`, `oe_auth_token` / `token` / `accessToken` cookies, and `x-access-token` header.
  - Enforces 9 roles (`SUPER_ADMIN`, `ADMIN`, `SUB_ADMIN`, `TEAM_LEADER`, `RECRUITER`, `FREELANCE_RECRUITER`, `EMPLOYER`, `CLIENT`, `CANDIDATE`), MFA pending states (`SETUP_REQUIRED`, `CHALLENGE_REQUIRED`), `RecruiterPermission` module flags, and `SubAdminSectionKey` scoping (`src/utils/subAdminScoping.ts`).
  - Keep existing JWT auth intact during database migration so Vercel frontend auth tokens, cookies, MFA (`src/services/mfaCrypto.service.ts`), and role checks remain 100% unchanged.
- **File Uploads (`src/services/storage.service.ts`):**
  - Stores resumes/avatars in AWS S3 (`AWS_S3_BUCKET_NAME`) or local `./uploads` fallback (`fileUrl` stored as string). Collection migration preserves `resumeUrl` and `avatarUrl` strings unchanged.
- **Dashboards & Reports (`src/controllers/dashboard.controller.ts`, `admin-portal.controller.ts`, `team-calling.service.ts`, `sub-admin-selection.controller.ts`):**
  - Heavily rely on `count`, `_count`, and `groupBy` (`status`, `location`, `noticePeriodDays`, `stage`, `reviewStatus`) plus admin portal payloads containing `assessments`, flattened `questions`, `attempts`, `candidates`, `jobs`, `recruiters`, and `auditLogs`.

---

## 3. PostgreSQL to Firestore Target Data Model

To avoid Firestore `1 MB` document limits and unbounded array growth while supporting fast indexed queries:

### 3.1 Root Collections vs. Subcollections

| PostgreSQL Table | Firestore Path | Document ID | Notes & Denormalization |
| :--- | :--- | :--- | :--- |
| `users` | `users/{userId}` | Existing UUID | Embed `recruiterPermission` object directly on user doc for single-read auth middleware checks |
| `refresh_tokens` | `refreshTokens/{tokenId}` | Existing UUID | Indexed by `tokenHash`/`token` and `userId`; TTL policy on `expiresAt` |
| `clients` | `clients/{clientId}` | Existing UUID | Preserve `companyName`, `status`, `billingDetails` |
| `jobs` | `jobs/{jobId}` | Existing UUID | Denormalize `clientSummary` (`id`, `companyName`) and `createdBySummary`; store numeric `salaryMin`/`salaryMax` as JS `number` |
| `candidates` | `candidates/{candidateId}` | Existing UUID | Preserve `candidateCode`, `isArchived`, `assignedRecruiterIds`, `skills`, `tags`; store normalized `emailLower`, `phoneNormalized`, and summary counts (`applicationsCount`, `assessmentAttemptsCount`) |
| `applications` | `applications/{applicationId}` | Existing UUID | Also use deterministic composite uniqueness guard or doc check on `${jobId}_${candidateId}`; denormalize lightweight `jobSummary`, `candidateSummary`, `recruiterSummary` |
| `interviews` | `interviews/{interviewId}` | Existing UUID | Include `applicationId`, `candidateId`, `jobId` for direct filtering without SQL joins |
| `Assessment` | `assessments/{assessmentId}` | Existing UUID | Keep `questions` array when small; move >100-question banks to `assessments/{id}/questions/{qId}` if needed |
| `assessment_attempts` | `assessmentAttempts/{attemptId}` | Existing UUID | Indexed by `candidateId` + `assessmentId` + `submittedAt` |
| `candidate_activities` | `candidates/{candidateId}/activities/{activityId}` (or root `candidateActivities` for cross-candidate calling reports) | Existing UUID | Use root `candidateActivities` if cross-recruiter date-range calling reports (`team-calling.service.ts`) query across all candidates |
| `candidate_timelines` | `candidates/{candidateId}/timelines/{timelineId}` | Existing UUID | Ordered by `createdAt DESC` |
| `candidate_stage_transitions` | `candidateStageTransitions/{transitionId}` | Existing UUID | Root collection for dashboard funnel reporting by `toStage` & `changedAt` |
| `payouts`, `replacement_cases`, `invoices` | `payouts/{id}`, `replacementCases/{id}`, `invoices/{id}` | Existing UUID | Convert `Decimal` to integer minor units or validated JS `number` |
| `blog_posts`, `inquiries`, `recruiter_applications`, `notifications`, `email_templates`, `email_logs`, `audit_logs` | Matching camelCase root collections | Existing UUID | Enforce unique `slug` (`blog_posts`) and `templateKey` (`email_templates`) |
| `universal_forms`, `universal_form_submissions`, `contact_inquiries`, `employer_requirements` | `universalForms/{id}`, `universalFormSubmissions/{id}`, `contactInquiries/{id}`, `employerRequirements/{id}` | Existing UUID | Preserve `payload` map and `emailStatus` |
| `candidate_code_seq` (PG sequence) | `_counters/candidate_code` | Fixed key | Updated inside `db.runTransaction(...)` atomically allocating `OE-CAND-XXXX` |
| Uniqueness locks | `_uniqueLocks/{type}_{normalizedValue}` | Deterministic key | Enforces unique `users.email`, `candidates.phone`, `candidates.email`, `candidates.candidateCode`, `jobs.slug`, `jobs.jobCode`, `applications.(jobId,candidateId)` inside Firestore transactions |
| Dashboard metrics cache | `_statsSnapshots/dashboard_summary` | Fixed keys | Stores pre-aggregated counts updated via transactional `FieldValue.increment()` or periodic aggregator instead of full-collection scans |

### 3.2 Key Firestore Constraints to Handle in Repositories

1. **No SQL `JOIN` or `Prisma.groupBy`:**
   - Replace `include` joins with denormalized summary fields + batched `db.getAll(...refs)` lookups.
   - Replace `groupBy` (`getCandidates`, `getDashboardStats`, `fetchTeamCallingSummary`) with Firestore aggregation queries (`collection.count().get()`, `AggregateField.sum()`) plus incremental rollup counters (`_statsSnapshots/*`).
2. **Case-Insensitive Search & `OR` Filters:**
   - Store lowercase normalized fields (`emailLower`, `fullNameLower`, `cityLower`) and `searchTokens` array for `array-contains` matching where needed.
   - Deploy `firestore.indexes.json` composite indexes before switching reads (especially `candidates(isArchived, ownerRecruiterId, createdAt)` and `applications(jobId, stage, appliedAt)`).
3. **`Decimal` & `DateTime` Conversion:**
   - Explicit mapper helpers (`toFirestoreTimestamp`, `fromFirestoreTimestamp`, `toNumberOrNull`) so REST API JSON contracts sent to Vercel (`ISO-8601` strings, numeric salaries/scores) match existing frontend TypeScript interfaces byte-for-byte.

---

## 4. Safe Zero-Downtime 5-Phase Migration Plan

### Phase 0 — Firebase Admin SDK Foundation (Completed)
- Install `firebase-admin`, add `FIREBASE_SERVICE_ACCOUNT` and `FIREBASE_PROJECT_ID` handling in `src/config/firebase.ts`.
- Keep PostgreSQL/Prisma active; add non-breaking `/health` telemetry and `/health/firebase` probe.
- Run `npm run test:firebase` + `npm run lint` + `npm test`.

### Phase 1 & 2 Tooling (Implemented Non-Destructively — PostgreSQL Primary Remains Active)
- Store routing guard in `src/repositories/dataStoreConfig.ts` (`DATA_STORE_MODE=postgres` default).
- Canonical 27-collection schema & serializer in `src/migration/firestoreSchema.ts`.
- Composite & single-field index manifest in `firestore.indexes.json` and least-privilege Admin-SDK-only rules in `firestore.rules`.
- Read-only PostgreSQL snapshot tool in `src/scripts/backup-postgres.ts` (`npm run backup:postgres` -> gitignored `backups/`).
- Idempotent dry-run + Spark quota estimator + gated backfill script in `src/scripts/migrate-postgres-to-firestore.ts` (`npm run migrate:firestore:dry-run`) requiring both `--apply` and `FIRESTORE_MIGRATION_APPLY=true` to write.
   1. Seed `_counters/candidate_code` to `max(candidateCode sequence)` in PostgreSQL.
   2. Export all 27 tables in dependency order (`clients`, `users`, `recruiter_permissions`, `jobs`, `candidates`, `applications`, `interviews`, `assessments`, `assessment_attempts`, timelines/activities, commercial/forms/CMS).
   3. Commit in Firestore `WriteBatch` chunks of `<= 400` ops with `set(..., { merge: true })` so retries are safe.
   4. Run the dry-run Spark quota & referential integrity auditor across all 27 collections before writing.

### Phase 3 — Shadow Dual-Write & Live Parity Verification
- Enable `DATA_STORE_MODE=dual` (PostgreSQL remains source of truth for reads; mutations persist to PostgreSQL first and replicate to Firestore with retry/dead-letter logging on failures so user requests never fail due to shadow sync).
- Run parity checks comparing PostgreSQL vs. Firestore counts for active candidates, archived candidates, jobs, applications, assessment attempts, and dashboard summaries.

### Phase 4 — Controlled Feature-Flag Read Cutover
- Add per-domain read toggles (`FIRESTORE_READ_DOMAINS=blogs,jobs,publicForms,...`):
  1. Public read-heavy domains (`blogs`, `jobs`, `seo`)
  2. Public write domains (`inquiries`, `publicForms`, `universalForms`)
  3. Core ATS (`candidates`, `applications`, `interviews`, `assessments`, `assessmentAttempts`)
  4. Team management & analytics (`recruiters`, `teamLeader`, `subAdmin`, `dashboard`, `teamCalling`)
  5. Authentication & tokens (`auth`, `users`, `mfa`, `notifications`, `auditLogs`)
- Run end-to-end API smoke suite against staging/Render after each cutover wave.

### Phase 5 — Stabilization Soak & Final Prisma Retirement
- Maintain PostgreSQL hot-standby dual-write (read from Firestore, mirror writes to PostgreSQL as instant rollback insurance) for a minimum 7–14 day production soak window.
- Decommission Prisma and PostgreSQL (`DATABASE_URL`) **only after** zero parity drift, zero error spikes, and explicit sign-off.

---

## 5. Rollback Strategy

- **Instant Runtime Rollback:** Set `DATA_STORE_MODE=postgres` (or remove domain from `FIRESTORE_READ_DOMAINS`) in Render Environment Variables and redeploy/restart. Zero code rollback needed during Phases 1–4.
- **No Destructive Changes Until Sign-Off:** Existing PostgreSQL tables, `prisma/schema.prisma`, `prisma/migrations/`, and `src/prisma/client.ts` stay intact throughout Phases 0–4.

---

## 6. Render & Vercel Production Environment Checklist

1. In Render Dashboard -> **Environment**, add:
   - `FIREBASE_PROJECT_ID`: your Firebase project ID (matches `project_id` in the service account JSON).
   - `FIREBASE_SERVICE_ACCOUNT`: single-line JSON string (or Base64-encoded JSON) of your downloaded Firebase Service Account JSON file.
   - `FIREBASE_REQUIRED`: keep `false` during Phase 0–2, set `true` once Firestore is active in production.
2. Never commit `*-firebase-adminsdk-*.json` or `serviceAccount*.json` files to Git (`.gitignore` already excludes them).
3. Verify live connectivity on Render after deploy via `GET /health/firebase` or `GET /api/health?probeFirebase=true`.
4. Vercel frontend requires **no API URL or payload schema changes** because Express endpoints (`/api/*`, `/api/v1/*`) remain backward-compatible.
