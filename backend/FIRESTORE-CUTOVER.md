# Production Firestore cutover

Target: Firebase project `rojgarai-4df11`, default database. Keep PostgreSQL intact as the rollback source. Never enable Blaze or billing for this procedure.

## Offline validation

From `backend/`, run the local checks. These commands do not connect to Firestore:

```sh
npm run build:firestore
npm run test:firestore-reconciliation
npm run test:production-write-pause
```

Keep all credentials and backup files out of Git. Do not remove `DATABASE_URL`, JWT secrets, MFA secrets, or PostgreSQL.

## Spark quota and write pause

Configure `FIREBASE_PROJECT_ID=rojgarai-4df11` and `FIREBASE_SERVICE_ACCOUNT` in the trusted local shell. Check Spark status and remaining daily quota:

```sh
npm run quota:firestore
```

This queries Cloud Billing and Cloud Monitoring APIs, not Firestore documents. It fails closed if billing is enabled, metrics are unavailable, or remaining usage cannot be calculated. Cloud Monitoring can lag; keep a quota reserve and do not proceed on uncertain or insufficient headroom.

In Render, set `PRODUCTION_WRITES_PAUSED=true` while leaving `DATA_STORE_MODE=postgres`. Wait for every production instance to restart. The middleware returns HTTP 503 for all non-safe HTTP methods, while GET/HEAD/OPTIONS and health endpoints remain available. Startup schema bootstrap and data repairs are also skipped while paused. Stop any Render cron jobs or other out-of-process PostgreSQL/Firestore writers separately; the HTTP pause cannot stop them.

Confirm the pause without sending a mutating application request:

```sh
curl --fail https://orrica-edge-backend-new.onrender.com/health/live
curl --silent --show-error --include -X POST https://orrica-edge-backend-new.onrender.com/health/live
```

The second request must return HTTP 503 and `PRODUCTION_WRITES_PAUSED`. If not, stop and do not take the final snapshot.

## Fresh backup and one reconciliation scan

With production and background writes paused, take one fresh repeatable-read PostgreSQL backup:

```sh
npm run backup:postgres
```

Use the exact `backups/pg-backup-<timestamp>.json` path printed by the command. Confirm its checksum, 27 model counts, restrictive file permissions, and age under 24 hours. Do not print or share backup contents.

Recheck quota immediately before the scan:

```sh
npm run quota:firestore
```

Replace `<backup-file>` and the three quota placeholders with the fresh backup path and verified remaining values. Use a new plan filename if the chosen one already exists:

```sh
npm run reconcile:firestore:dry-run -- --from-backup=backups/pg-backup-<timestamp>.json --project=rojgarai-4df11 --read-budget=<remaining-reads> --write-budget=<remaining-writes> --delete-budget=<remaining-deletes> --writes-paused-confirmed --plan-file=backups/firestore-reconciliation-plan.json
```

This performs the single paginated scan of the managed Firestore collections and `_uniqueLocks`, compares IDs and serialized values, and writes a mode-0600 local plan only. The plan includes fingerprints for optimistic concurrency checks, not document payloads. It identifies missing/mismatched documents, unchanged documents, verified stale root records/locks, and the monotonic candidate counter. Review the reported stale IDs before authorizing their deletion. Any integrity/lock conflict, stale identity mismatch, unavailable quota, or `fitsBudgets=false` blocks apply.

After inspecting the summary, check quota again; the scan has consumed reads. Apply only if current remaining quota covers the planned action reads, writes, deletes, and your reserve. Apply uses the saved plan and does not rescan collections:

```sh
FIRESTORE_MIGRATION_APPLY=true npm run reconcile:firestore:apply -- --from-backup=backups/pg-backup-<timestamp>.json --project=rojgarai-4df11 --read-budget=<current-remaining-reads> --write-budget=<current-remaining-writes> --delete-budget=<current-remaining-deletes> --writes-paused-confirmed --approve-stale-deletes=<reviewed-stale-count> --plan-file=backups/firestore-reconciliation-plan.json
```

On interruption or a quota stop, do not rerun dry-run or create a fresh plan. Recheck quota and resume the same checkpoint and plan:

```sh
FIRESTORE_MIGRATION_APPLY=true npm run reconcile:firestore:apply -- --resume --from-backup=backups/pg-backup-<timestamp>.json --project=rojgarai-4df11 --read-budget=<current-remaining-reads> --write-budget=<current-remaining-writes> --delete-budget=<current-remaining-deletes> --writes-paused-confirmed --approve-stale-deletes=<reviewed-stale-count> --plan-file=backups/firestore-reconciliation-plan.json
```

The same backup checksum, plan file, chunk size, target project, and database are required. No checkpoint is permission to bypass a source, lock, counter, or quota conflict.

## One final complete parity verification

With writes still paused, check quota one more time and supply the verified remaining read count:

```sh
npm run quota:firestore
npm run verify:firestore:parity -- --from-backup=backups/pg-backup-<timestamp>.json --project=rojgarai-4df11 --read-budget=<remaining-reads>
```

The parity gate compares every expected document and lock, collection counts, and the candidate counter. Do not deploy or unpause writes unless it reports `passed: true`. A failed or budget-blocked verification means stop and investigate; do not repeat collection scans unnecessarily.

## Render deployment

Do not set `DATA_STORE_MODE=firestore` until reconciliation and final parity pass. Then configure the Render service:

- Root directory: `backend`
- Build command: `npm ci && npm run build:firestore`
- Start command: `npm start`
- Keep `DATABASE_URL` and PostgreSQL running.
- Set `DATA_STORE_MODE=firestore`
- Set `FIREBASE_REQUIRED=true`
- Keep `PRODUCTION_WRITES_PAUSED=true` during deploy and smoke checks.
- Keep `FIREBASE_PROJECT_ID=rojgarai-4df11` and the existing service-account secret.
- Leave `FIRESTORE_MIGRATION_APPLY` unset/false in Render.

After deployment, verify readiness and one approved read-only production path while the pause remains on:

```sh
curl --fail https://orrica-edge-backend-new.onrender.com/health/ready
```

Only after those checks pass, set `PRODUCTION_WRITES_PAUSED=false` in Render and confirm the restart completed. PostgreSQL remains preserved for rollback.

## Rollback

If parity or the paused smoke check fails, keep writes paused, set `DATA_STORE_MODE=postgres` and `FIREBASE_REQUIRED=false`, then deploy/restart and verify `/health/ready` before reopening writes.

If Firestore has accepted writes after reopening, first pause writes again. Do not switch to PostgreSQL until Firestore-only changes have been safely reconciled back to PostgreSQL and verified; otherwise rollback can lose data. Never delete either datastore or enable billing as a workaround.
