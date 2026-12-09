import fs from 'fs';
import path from 'path';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import {
  createAmendedReconciliationCheckpoint,
  createApprovedJobConflictResolution,
} from '../migration/approvedJobConflict';
import {
  DEFAULT_CHUNK_SIZE,
  analyzeAndPlanMigration,
  loadAndValidateCheckpoint,
  saveCheckpointAtomic,
} from './migrate-postgres-to-firestore';
import {
  defaultReconciliationCheckpointPath,
  loadReconciliationPlan,
  planChecksum,
  saveReconciliationPlan,
  type PersistedReconciliationPlan,
  verifyFirebaseTarget,
  verifyRecentPostgresBackup,
} from './reconcile-postgres-to-firestore';

const TARGET_PROJECT_ID = 'rojgarai-4df11';
const MIN_TRAFFIC_READ_RESERVE = 13_000;

const argValue = (name: string): string | undefined =>
  process.argv.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);

const requiredCount = (name: string, maximum: number): number => {
  const raw = argValue(name);
  if (raw === undefined || !/^(0|[1-9]\d*)$/.test(raw)) {
    throw new Error(`Required: ${name}=<verified-whole-number>.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > maximum) {
    throw new Error(`${name} must be a safe integer between 0 and ${maximum}.`);
  }
  return value;
};

async function main(): Promise<void> {
  if (!process.argv.includes('--writes-paused-confirmed')) {
    throw new Error('Confirm production and external writers remain paused before amending the plan.');
  }
  if (argValue('--project') !== TARGET_PROJECT_ID) {
    throw new Error(`Required: --project=${TARGET_PROJECT_ID}.`);
  }

  const backupPath = argValue('--from-backup');
  const originalPlanPath = argValue('--plan-file');
  const originalCheckpointPath = argValue('--checkpoint');
  if (!backupPath || !originalPlanPath || !originalCheckpointPath) {
    throw new Error(
      'Required: --from-backup=<verified-backup> --plan-file=<existing-plan> --checkpoint=<existing-checkpoint>.'
    );
  }
  const readBudget = requiredCount('--read-budget', 50_000);
  const trafficReadReserve = requiredCount('--traffic-read-reserve', 50_000);
  if (trafficReadReserve < MIN_TRAFFIC_READ_RESERVE) {
    throw new Error(`--traffic-read-reserve must be at least ${MIN_TRAFFIC_READ_RESERVE}.`);
  }
  const estimatedReads = 1;
  const retrySafetyBuffer = Math.ceil(estimatedReads * 0.1);
  if (estimatedReads + retrySafetyBuffer + trafficReadReserve > readBudget) {
    throw new Error(
      `Conflict-plan amendment needs ${estimatedReads} read plus ${retrySafetyBuffer} retry-safety read ` +
      `and ${trafficReadReserve} reserved production reads, but only ${readBudget} remain.`
    );
  }

  const backup = verifyRecentPostgresBackup(backupPath);
  const planned = analyzeAndPlanMigration(backup.tables, 'backup-file', 'APPLY', {
    backupChecksumSha256: backup.checksum,
    lockTimestamp: backup.createdAt,
  });
  if (planned.summary.integrityWarnings.length) {
    throw new Error('Verified PostgreSQL backup has source-integrity warnings; plan amendment is blocked.');
  }
  const db = verifyFirebaseTarget();
  const databaseId = String((db as unknown as { databaseId?: string }).databaseId || '(default)');
  const planPath = path.resolve(process.cwd(), originalPlanPath);
  const checkpointPath = path.resolve(process.cwd(), originalCheckpointPath);
  const plan = loadReconciliationPlan(planPath, backup.checksum, databaseId);
  if (plan.schemaVersion !== 1 || plan.approvedConflictResolution) {
    throw new Error('Only the original, unamended reconciliation plan can be amended.');
  }
  const action = plan.actions.find(
    (item) => item.collection === FIRESTORE_COLLECTIONS.jobs &&
      item.docId === '938cca32-c288-4662-ab9c-a8df956221c8'
  );
  if (!action || action.kind !== 'upsert' || !action.observedFingerprint) {
    throw new Error('The saved plan does not contain the expected fingerprint-protected job upsert.');
  }
  const staleDeleteCount = plan.actions.filter((item) => item.kind === 'delete').length;
  if (staleDeleteCount !== 7) {
    throw new Error(`Expected exactly 7 previously approved stale deletions; found ${staleDeleteCount}.`);
  }

  const sourceItems = new Map(planned.batches.map((item) => [`${item.collection}/${item.docId}`, item]));
  const sourceItem = sourceItems.get(`${FIRESTORE_COLLECTIONS.jobs}/${action.docId}`);
  if (!sourceItem) throw new Error('The approved job is missing from the verified PostgreSQL backup.');

  const expectedTotalBatches = Math.ceil(plan.actions.length / DEFAULT_CHUNK_SIZE);
  const checkpoint = loadAndValidateCheckpoint(checkpointPath, {
    migrationVersion: planned.summary.migrationVersion,
    backupChecksumSha256: backup.checksum,
    firebaseProjectId: TARGET_PROJECT_ID,
    databaseId,
    chunkSize: DEFAULT_CHUNK_SIZE,
    totalBatches: expectedTotalBatches,
    totalDocs: plan.actions.length,
    reconciliationPlanChecksumSha256: plan.planChecksumSha256,
  });
  if (
    checkpoint.status !== 'IN_PROGRESS' ||
    checkpoint.lastSuccessfulBatch !== -1 ||
    checkpoint.counterWritten
  ) {
    throw new Error('Checkpoint contains completed work and cannot be rebound to an amended plan.');
  }
  if (checkpoint.candidateMaxSeq !== planned.candidateMaxSeq) {
    throw new Error('Checkpoint candidate counter does not match the verified PostgreSQL backup.');
  }

  const snapshot = await db.collection(FIRESTORE_COLLECTIONS.jobs).doc(action.docId).get();
  if (!snapshot.exists) throw new Error('The approved Firestore job is missing; plan amendment is blocked.');
  const resolution = createApprovedJobConflictResolution(
    sourceItem,
    snapshot.data() || {},
    backup.checksum,
    action.observedFingerprint
  );
  const amendedPlanPath = path.resolve(
    process.cwd(),
    argValue('--amended-plan-file') ||
      `${planPath.replace(/\.json$/i, '')}-approved-job-views.json`
  );
  if (fs.existsSync(amendedPlanPath)) {
    throw new Error(`Amended plan already exists: ${amendedPlanPath}. Existing plans are never overwritten.`);
  }

  const amendedActions = plan.actions.map((item) =>
    item.collection === resolution.collection && item.docId === resolution.docId
      ? { ...item, observedFingerprint: resolution.observedFingerprint }
      : item
  );
  const amendedPlanPayload: Omit<PersistedReconciliationPlan, 'planChecksumSha256'> = {
    schemaVersion: 2,
    targetProject: plan.targetProject,
    databaseId: plan.databaseId,
    backupChecksumSha256: plan.backupChecksumSha256,
    scanReads: plan.scanReads,
    actions: amendedActions,
    counter: plan.counter,
    approvedConflictResolution: resolution,
  };
  const amendedPlanChecksumSha256 = planChecksum(amendedPlanPayload);
  const amendedCheckpointPath = path.resolve(
    process.cwd(),
    argValue('--amended-checkpoint') ||
      defaultReconciliationCheckpointPath(
        databaseId,
        backup.checksum,
        amendedPlanChecksumSha256
      )
  );
  if (fs.existsSync(amendedCheckpointPath)) {
    throw new Error(`Amended checkpoint already exists: ${amendedCheckpointPath}. Existing checkpoints are never overwritten.`);
  }
  const amendedCheckpoint = createAmendedReconciliationCheckpoint(
    checkpoint,
    plan.planChecksumSha256,
    amendedPlanChecksumSha256,
    new Date().toISOString()
  );
  const amendedPlan = saveReconciliationPlan(amendedPlanPath, amendedPlanPayload);
  saveCheckpointAtomic(amendedCheckpointPath, amendedCheckpoint);

  console.log(JSON.stringify({
    status: 'AMENDED_PLAN_READY',
    project: TARGET_PROJECT_ID,
    databaseId,
    backupChecksumSha256: backup.checksum,
    originalPlanPath: planPath,
    originalPlanChecksumSha256: plan.planChecksumSha256,
    amendedPlanPath,
    amendedPlanChecksumSha256: amendedPlan.planChecksumSha256,
    originalCheckpointPath: checkpointPath,
    amendedCheckpointPath,
    checkpointPreservedBatches: amendedCheckpoint.lastSuccessfulBatch + 1,
    counterWritten: amendedCheckpoint.counterWritten,
    conflictResolution: {
      collection: resolution.collection,
      docId: resolution.docId,
      matchingFields: resolution.matchingFields,
      totalFields: resolution.totalFields,
      preservedViews: resolution.preservedViews,
      appliedUpdatedAt: resolution.appliedUpdatedAt,
      priorPlannedFingerprint: resolution.priorPlannedFingerprint,
      observedFingerprint: resolution.observedFingerprint,
    },
    staleDeletesRetained: staleDeleteCount,
    firestoreReads: 1,
    retrySafetyReads: retrySafetyBuffer,
  }, null, 2));
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown approved-conflict amendment error.';
  console.error(`Approved job-conflict plan amendment failed: ${message}`);
  process.exitCode = 1;
});
