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

If Cloud Monitoring returns 403, use the manual Firebase Console fallback instead. It makes no Google API or Firestore requests. In Firebase Console, confirm project `rojgarai-4df11` is still on Spark and read current daily-window usage for reads, writes, and deletes. Enter exact values or conservative upper bounds, round uncertain values up, and check the console within 10 minutes of each operation. If the console only shows approximate usage or the daily-window figures are unclear, stop rather than guess.

The fallback requires explicit plan/window confirmations and reserves at least 13,000 reads, 1,000 writes, and 1,000 deletes for production traffic; each reserve must also be at least that operation's observed usage. Increase reserves if forecast production traffic needs more. The checker subtracts these reserves and fails if there is no remaining migration headroom. It explicitly reports that Cloud Billing was not checked; verify Spark status in Firebase Console yourself.

```sh
npm run quota:firestore -- --manual-console --project=rojgarai-4df11 --operator-confirmed-spark-free --operator-confirmed-current-daily-window --reads-used=<verified-read-upper-bound> --writes-used=<verified-write-upper-bound> --deletes-used=<verified-delete-upper-bound> --verified-at=<UTC-ISO-timestamp> --reserve-reads=<at-least-max-of-13000-and-reads-used> --reserve-writes=<at-least-max-of-1000-and-writes-used> --reserve-deletes=<at-least-max-of-1000-and-deletes-used>
```

Use the raw `remaining` counts from this output as the operation budgets below, not `availableAfterTrafficReserve`; the reconciliation and parity commands independently account for the traffic reserves and parity reads.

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

Recheck quota immediately before the scan using the manual-console command above if Monitoring is still 403ing:

```sh
npm run quota:firestore -- --manual-console --project=rojgarai-4df11 --operator-confirmed-spark-free --operator-confirmed-current-daily-window --reads-used=<verified-read-upper-bound> --writes-used=<verified-write-upper-bound> --deletes-used=<verified-delete-upper-bound> --verified-at=<UTC-ISO-timestamp> --reserve-reads=<at-least-max-of-13000-and-reads-used> --reserve-writes=<at-least-max-of-1000-and-writes-used> --reserve-deletes=<at-least-max-of-1000-and-deletes-used>
```

Replace `<backup-file>` and the three quota placeholders with the fresh backup path and verified remaining values. Use a new plan filename if the chosen one already exists:

```sh
npm run reconcile:firestore:dry-run -- --from-backup=backups/pg-backup-2026-12-08T16-29-17-582Z.json --project=rojgarai-4df11 --read-budget=<remaining-reads> --write-budget=<remaining-writes> --delete-budget=<remaining-deletes> --traffic-read-reserve=<at-least-max-of-13000-and-reads-used> --traffic-write-reserve=<at-least-max-of-1000-and-writes-used> --traffic-delete-reserve=<at-least-max-of-1000-and-deletes-used> --writes-paused-confirmed --plan-file=backups/firestore-reconciliation-plan.json
```

The local backup path above is the fresh backup currently present in this workspace; the command verifies its checksum, PostgreSQL source, model counts, and age before any Firestore scan. Use it only if it is the same backup confirmed in Codespaces and production writes were already paused when it was taken.

The dry-run performs the single paginated scan of managed Firestore collections and `_uniqueLocks`, compares IDs and serialized values, and writes a mode-0600 local plan only. It refuses to overwrite an existing plan. The plan contains fingerprints, not document payloads. It identifies incremental mutations, verified stale records/locks, and the candidate counter. Review all stale IDs and the exact deletion count. It estimates final parity reads and includes a 10% retry-safety buffer and production traffic reserves before reporting `fitsBudgets=true`. Any integrity/lock conflict, stale identity mismatch, unavailable quota, or `fitsBudgets=false` blocks apply. If a valid plan already exists, do not run dry-run; use that plan only after validating its binding to this backup, project, database, and checksum.

After inspecting the summary, verify console usage again; the scan has consumed reads. Apply only if current remaining quota still covers the remaining plan, final parity, retry buffer, and traffic reserves. Apply uses the saved plan and does not rescan collections:

```sh
npm run quota:firestore -- --manual-console --project=rojgarai-4df11 --operator-confirmed-spark-free --operator-confirmed-current-daily-window --reads-used=<verified-read-upper-bound> --writes-used=<verified-write-upper-bound> --deletes-used=<verified-delete-upper-bound> --verified-at=<UTC-ISO-timestamp> --reserve-reads=<at-least-max-of-13000-and-reads-used> --reserve-writes=<at-least-max-of-1000-and-writes-used> --reserve-deletes=<at-least-max-of-1000-and-deletes-used>
FIRESTORE_MIGRATION_APPLY=true npm run reconcile:firestore:apply -- --from-backup=backups/pg-backup-2026-12-08T16-29-17-582Z.json --project=rojgarai-4df11 --read-budget=<current-remaining-reads> --write-budget=<current-remaining-writes> --delete-budget=<current-remaining-deletes> --traffic-read-reserve=<verified-traffic-read-reserve> --traffic-write-reserve=<verified-traffic-write-reserve> --traffic-delete-reserve=<verified-traffic-delete-reserve> --writes-paused-confirmed --approve-stale-deletes=<reviewed-stale-count> --plan-file=backups/firestore-reconciliation-plan.json
```

On interruption or a quota stop, do not rerun dry-run or create a fresh plan. Recheck quota and resume the same checkpoint and plan:

```sh
npm run quota:firestore -- --manual-console --project=rojgarai-4df11 --operator-confirmed-spark-free --operator-confirmed-current-daily-window --reads-used=<verified-read-upper-bound> --writes-used=<verified-write-upper-bound> --deletes-used=<verified-delete-upper-bound> --verified-at=<UTC-ISO-timestamp> --reserve-reads=<at-least-max-of-13000-and-reads-used> --reserve-writes=<at-least-max-of-1000-and-writes-used> --reserve-deletes=<at-least-max-of-1000-and-deletes-used>
FIRESTORE_MIGRATION_APPLY=true npm run reconcile:firestore:apply -- --resume --from-backup=backups/pg-backup-2026-12-08T16-29-17-582Z.json --project=rojgarai-4df11 --read-budget=<current-remaining-reads> --write-budget=<current-remaining-writes> --delete-budget=<current-remaining-deletes> --traffic-read-reserve=<verified-traffic-read-reserve> --traffic-write-reserve=<verified-traffic-write-reserve> --traffic-delete-reserve=<verified-traffic-delete-reserve> --writes-paused-confirmed --approve-stale-deletes=<reviewed-stale-count> --plan-file=backups/firestore-reconciliation-plan.json
```

The same backup checksum, plan file, chunk size, target project, and database are required. No checkpoint is permission to bypass a source, lock, counter, or quota conflict.

### Approved job-views conflict amendment

For the specifically approved job `938cca32-c288-4662-ab9c-a8df956221c8`, the PostgreSQL backup has 111 views and the verified Firestore document has 136 views, with the PostgreSQL `updatedAt` newer. Do not edit the plan JSON or fingerprint by hand. After a fresh quota check and confirmation that production and external writers remain paused, create a new amended plan and checkpoint:

```sh
npm run reconcile:firestore:amend-approved-job-conflict -- --from-backup=backups/pg-backup-2026-12-09T08-10-09-590Z.json --project=rojgarai-4df11 --plan-file=backups/firestore-reconciliation-plan-20261209.json --checkpoint=backups/reconciliation-checkpoint-rojgarai-4df11-_default_-5068a62b0574-de9bb12817f6.json --read-budget=<verified-remaining-reads> --traffic-read-reserve=<at-least-max-of-13000-and-reads-used> --writes-paused-confirmed
```

This performs one read of the target job, verifies the exact 33-field shape and allows differences only in `views` and `updatedAt`, preserves the current view count if it is at least 136, and records the observed fingerprint in a separately checksummed plan. It does not write Firestore. The original plan and checkpoint remain unchanged. The amendment is allowed only while the original checkpoint has no completed batches and the candidate counter has not been written; the new checkpoint preserves the original batch geometry and is bound to the amended plan.

Resume with the exact amended paths printed by the command, and keep the original 7 stale-deletion review/approval:

```sh
FIRESTORE_MIGRATION_APPLY=true npm run reconcile:firestore:apply -- --resume --from-backup=backups/pg-backup-2026-12-09T08-10-09-590Z.json --project=rojgarai-4df11 --read-budget=<current-remaining-reads> --write-budget=<current-remaining-writes> --delete-budget=<current-remaining-deletes> --traffic-read-reserve=<verified-traffic-read-reserve> --traffic-write-reserve=<verified-traffic-write-reserve> --traffic-delete-reserve=<verified-traffic-delete-reserve> --writes-paused-confirmed --approve-stale-deletes=7 --plan-file=<amended-plan-path> --checkpoint=<amended-checkpoint-path>
```

The apply transaction re-reads and fingerprints the job before writing; any change after amendment aborts that batch. The effective value preserves Firestore's verified view count while using the PostgreSQL `updatedAt`. Final parity must use the amended plan:

```sh
npm run verify:firestore:parity -- --from-backup=backups/pg-backup-2026-12-09T08-10-09-590Z.json --project=rojgarai-4df11 --read-budget=<remaining-reads> --traffic-read-reserve=<verified-traffic-read-reserve> --writes-paused-confirmed --plan-file=<amended-plan-path>
```

## One final complete parity verification

With writes still paused, check quota one more time and supply the verified remaining read count:

```sh
npm run quota:firestore -- --manual-console --project=rojgarai-4df11 --operator-confirmed-spark-free --operator-confirmed-current-daily-window --reads-used=<verified-read-upper-bound> --writes-used=<verified-write-upper-bound> --deletes-used=<verified-delete-upper-bound> --verified-at=<UTC-ISO-timestamp> --reserve-reads=<at-least-max-of-13000-and-reads-used> --reserve-writes=<at-least-max-of-1000-and-writes-used> --reserve-deletes=<at-least-max-of-1000-and-deletes-used>
npm run verify:firestore:parity -- --from-backup=backups/pg-backup-2026-12-08T16-29-17-582Z.json --project=rojgarai-4df11 --read-budget=<remaining-reads> --traffic-read-reserve=<verified-traffic-read-reserve> --writes-paused-confirmed
```

The parity gate compares every expected document and lock, collection counts, and the candidate counter. It reserves 10% retry headroom plus the stated production read reserve before starting. Do not deploy or unpause writes unless it reports `missing=0`, `mismatched=0`, `countDifferences=0`, `counterMatches=true`, and `passed=true`. A failed or budget-blocked verification means stop and investigate; do not repeat collection scans unnecessarily.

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
