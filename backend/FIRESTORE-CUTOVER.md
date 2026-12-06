# Production Firestore cutover

Target: Firebase project `rojgarai-4df11`, default database. Keep PostgreSQL as primary until all gates pass.

## Preflight (read-only)

From the backend directory on a trusted machine, configure the existing DATABASE_URL, FIREBASE_PROJECT_ID and FIREBASE_SERVICE_ACCOUNT locally. Never commit credentials or backup files. Preserve JWT and MFA secrets. Use the latest passing migration branch.

```sh
npm ci
npm run build:firestore
npm run test:firebase
```

Verify the target project, existing data, quotas, indexes, security rules and deployment configuration. Do not proceed if the destination contains unexplained or newer documents. Verify a separate restorable PostgreSQL backup. Do not expose backup contents.

## Migration window

Pause all source and destination application writes and background jobs before the final snapshot; maintain that pause until cutover verification. Run:

```sh
npm run backup:postgres
```

Replace BACKUP_PATH below with the actual output file. Store it encrypted with restricted access.

```sh
npm run migrate:firestore:dry-run -- --from-backup=BACKUP_PATH
```

Inspect integrity warnings privately, reconcile missing related records and duplicate keys, and verify recruiter-job relationships and target capacity. Obtain approval for any data reconciliation. Only after the dry run and target inspection are satisfactory, set FIRESTORE_MIGRATION_APPLY=true in the local process environment, then:

```sh
npm run migrate:firestore:dry-run -- --apply --from-backup=BACKUP_PATH
npx tsx src/scripts/verify-firestore-parity.ts --from-backup=BACKUP_PATH --project=rojgarai-4df11
```

If interrupted use the same backup and checkpoint with --resume, not --fresh. A parity failure blocks deployment. Verify recruiter-job assignments separately using the relationship backfill/parity scripts before cutover.

## Deployment

Use build command `npm ci && npm run build:firestore` from backend, start `npm start`, and set DATA_STORE_MODE=firestore only after parity passes. Keep the existing PostgreSQL configuration and database intact. Verify /health/ready reports Firestore connected. Test login/MFA, representative reads, job publishing, applications, candidate changes and role isolation with controlled fixtures. Reopen writes only after sign-off.

## Rollback

Before reopening writes, rollback to the prior deployment and DATA_STORE_MODE=postgres if a gate fails. If Firestore has accepted production writes, stop writes first and reconcile those changes back into PostgreSQL before rollback; switching blindly can lose data. Do not delete either database.
