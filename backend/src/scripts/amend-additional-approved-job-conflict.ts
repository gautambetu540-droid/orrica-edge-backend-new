import fs from 'fs';
import path from 'path';
import {
  ADDITIONAL_APPROVED_JOB_CONFLICT,
  APPROVED_JOB_CONFLICT,
  createAdditionalApprovedJobConflictResolution,
  createAmendedReconciliationCheckpoint,
} from '../migration/approvedJobConflict';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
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
  const currentPlanPath = argValue('--plan-file');
  const currentCheckpointPath = argValue('--checkpoint');
  if (!backupPath || !currentPlanPath || !currentCheckpointPath) {
    throw new Error(
      'Required: --from-backup=<verified-backup> --plan-file=<existing-amended-plan> ' +
      '--checkpoint=<existing-compatible-checkpoint>.'
    );
  }
  const readBudget = requiredCount('--read-budget', 50_000);
  const trafficReadReserve = requiredCount('--traffic-read-reserve', 50_000);
  if (trafficReadReserve < MIN_TRAFFIC_READ_RESERVE) {
    throw new Error(`--traffic-read-reserve must be at least ${MIN_TRAFFIC_READ_RESERVE}.`);
  }
  const estimatedReads = 1;
  const retrySafetyReads = Math.ceil(estimatedReads * 0.1);
  if (estimatedReads + retrySafetyReads + trafficReadReserve > readBudget) {
    throw new Error(
      `The single-document amendment requires ${estimatedReads} read, ${retrySafetyReads} retry-safety read, ` +
      `and ${trafficReadReserve} reserved reads, but only ${readBudget} remain.`
    );
  }

  const backup = verifyRecentPostgresBackup(backupPath);
  const planned = analyzeAndPlanMigration(backup.tables, 'backup-file', 'APPLY', {
    backupChecksumSha256: backup.checksum,
    lockTimestamp: backup.createdAt,
  });
  if (planned.summary.integrityWarnings.length) {
    throw new Error('Verified PostgreSQL backup has source-integrity warnings; amendment is blocked.');
  }

  const db = verifyFirebaseTarget();
  const databaseId = String((db as unknown as { databaseId?: string }).databaseId || '(default)');
  const planPath = path.resolve(process.cwd(), currentPlanPath);
  const checkpointPath = path.resolve(process.cwd(), currentCheckpointPath);
  const plan = loadReconciliationPlan(planPath, backup.checksum, databaseId);
  const priorResolution = plan.approvedConflictResolution;
  if (
    !priorResolution ||
    plan.schemaVersion !== 2 ||
    priorResolution.docId !== APPROVED_JOB_CONFLICT.docId ||
    plan.additionalApprovedConflictResolutions !== undefined
  ) {
    throw new Error('Only the existing, singly amended job-conflict plan can receive this supplemental amendment.');
  }

  const actionIndex = plan.actions.findIndex(
    (action) =>
      action.collection === FIRESTORE_COLLECTIONS.jobs &&
      action.docId === ADDITIONAL_APPROVED_JOB_CONFLICT.docId
  );
  const action = plan.actions[actionIndex];
  if (!action || action.kind !== 'upsert' || !action.observedFingerprint) {
    throw new Error('The existing plan lacks the fingerprint-protected upsert for the approved job.');
  }
  if (plan.actions.filter((item) => item.kind === 'delete').length !== 7) {
    throw new Error('The existing plan no longer contains exactly the seven previously reviewed stale deletions.');
  }

  const sourceItem = planned.batches.find(
    (item) =>
      item.collection === FIRESTORE_COLLECTIONS.jobs &&
      item.docId === ADDITIONAL_APPROVED_JOB_CONFLICT.docId
  );
  if (!sourceItem) throw new Error('The specifically approved job is missing from the verified backup.');

  const totalBatches = Math.ceil(plan.actions.length / DEFAULT_CHUNK_SIZE);
  const checkpoint = loadAndValidateCheckpoint(checkpointPath, {
    migrationVersion: planned.summary.migrationVersion,
    backupChecksumSha256: backup.checksum,
    firebaseProjectId: TARGET_PROJECT_ID,
    databaseId,
    chunkSize: DEFAULT_CHUNK_SIZE,
    totalBatches,
    totalDocs: plan.actions.length,
    reconciliationPlanChecksumSha256: plan.planChecksumSha256,
  });
  if (
    checkpoint.status !== 'IN_PROGRESS' ||
    checkpoint.lastSuccessfulBatch !== -1 ||
    checkpoint.counterWritten ||
    checkpoint.candidateMaxSeq !== planned.candidateMaxSeq
  ) {
    throw new Error('The existing checkpoint has incompatible or completed migration state.');
  }

  const snapshot = await db
    .collection(FIRESTORE_COLLECTIONS.jobs)
    .doc(ADDITIONAL_APPROVED_JOB_CONFLICT.docId)
    .get();
  if (!snapshot.exists) throw new Error('The approved Firestore job is missing; amendment is blocked.');
  const resolution = createAdditionalApprovedJobConflictResolution(
    sourceItem,
    snapshot.data() || {},
    backup.checksum,
    action.observedFingerprint
  );

  const amendedPlanPath = path.resolve(
    process.cwd(),
    argValue('--amended-plan-file') ||
      `${planPath.replace(/\.json$/i, '')}-additional-job-views.json`
  );
  if (fs.existsSync(amendedPlanPath)) {
    throw new Error(`Supplemental plan already exists: ${amendedPlanPath}. Existing plans are never overwritten.`);
  }
  const amendedActions = plan.actions.map((item, index) =>
    index === actionIndex
      ? { ...item, observedFingerprint: resolution.observedFingerprint }
      : item
  );
  const amendedPayload: Omit<PersistedReconciliationPlan, 'planChecksumSha256'> = {
    schemaVersion: 3,
    targetProject: plan.targetProject,
    databaseId: plan.databaseId,
    backupChecksumSha256: plan.backupChecksumSha256,
    scanReads: plan.scanReads,
    actions: amendedActions,
    counter: plan.counter,
    approvedConflictResolution: priorResolution,
    additionalApprovedConflictResolutions: [resolution],
  };
  const amendedChecksum = planChecksum(amendedPayload);
  const resolvedCheckpointPath = path.resolve(
    process.cwd(),
    argValue('--amended-checkpoint') ||
      defaultReconciliationCheckpointPath(databaseId, backup.checksum, amendedChecksum)
  );
  if (fs.existsSync(resolvedCheckpointPath)) {
    throw new Error(`Supplemental checkpoint already exists: ${resolvedCheckpointPath}. Existing checkpoints are never overwritten.`);
  }
  const amendedCheckpoint = createAmendedReconciliationCheckpoint(
    checkpoint,
    plan.planChecksumSha256,
    amendedChecksum,
    new Date().toISOString()
  );

  const savedPlan = saveReconciliationPlan(amendedPlanPath, amendedPayload);
  saveCheckpointAtomic(resolvedCheckpointPath, amendedCheckpoint);
  console.log(JSON.stringify({
    status: 'SUPPLEMENTAL_AMENDMENT_READY',
    project: TARGET_PROJECT_ID,
    databaseId,
    backupChecksumSha256: backup.checksum,
    supersededPlanChecksumSha256: plan.planChecksumSha256,
    amendedPlanPath,
    amendedPlanChecksumSha256: savedPlan.planChecksumSha256,
    priorCheckpointPath: checkpointPath,
    amendedCheckpointPath: resolvedCheckpointPath,
    preservedCompletedBatches: amendedCheckpoint.lastSuccessfulBatch + 1,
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
    priorApprovedConflictPreserved: priorResolution.docId,
    staleDeletesRetained: 7,
    firestoreReads: 1,
    retrySafetyReads,
  }, null, 2));
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown supplemental conflict amendment error.';
  console.error(`Supplemental approved job-conflict amendment failed: ${message}`);
  process.exitCode = 1;
});
