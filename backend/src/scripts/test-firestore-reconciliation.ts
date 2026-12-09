import assert from 'node:assert/strict';
import {
  applyPlanConflictResolutionToSourceItems,
  buildReconciliationPlan,
  type ExistingDocument,
} from './reconcile-postgres-to-firestore';
import {
  DEFAULT_CHUNK_SIZE,
  fingerprintFirestoreRecord,
  type MigrationBatchItem,
  type MigrationCheckpoint,
} from './migrate-postgres-to-firestore';
import {
  ADDITIONAL_APPROVED_JOB_CONFLICT,
  APPROVED_JOB_CONFLICT,
  createAdditionalApprovedJobConflictResolution,
  applyApprovedJobConflictResolution,
  createAmendedReconciliationCheckpoint,
  createApprovedJobConflictResolution,
} from '../migration/approvedJobConflict';
import { calculateManualFirestoreQuotaBudget } from '../migration/manualFirestoreQuota';

const user = (docId: string, name: string): MigrationBatchItem => ({
  collection: 'users',
  docId,
  data: { id: docId, name },
});

const lock = (docId: string, ownerId: string): MigrationBatchItem => ({
  collection: '_uniqueLocks',
  docId,
  data: {
    collection: 'users',
    docId: ownerId,
    field: 'email',
    value: `${ownerId}@example.test`,
  },
});

const testIncrementalActionsAndLockConflicts = (): void => {
  const batches = [
    user('missing', 'New'),
    user('changed', 'PostgreSQL'),
    user('same', 'Same'),
    lock('new-lock', 'missing'),
    lock('conflicted-lock', 'changed'),
  ];
  const existing = new Map<string, ExistingDocument>([
    ['users/changed', { exists: true, data: { id: 'changed', name: 'Old' } }],
    ['users/same', { exists: true, data: { id: 'same', name: 'Same' } }],
    ['_uniqueLocks/conflicted-lock', {
      exists: true,
      data: { collection: 'users', docId: 'another-user', field: 'email', value: 'elsewhere' },
    }],
  ]);
  const plan = buildReconciliationPlan(
    batches,
    existing,
    { currentSeq: 9, prefix: 'OE-CAND-', backupChecksumSha256: 'old' },
    4,
    'new-checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.deepEqual(plan.inserts.map((item) => item.docId), ['missing']);
  assert.deepEqual(plan.updates.map((item) => item.docId), ['changed']);
  assert.deepEqual(plan.skipped.map((item) => item.docId), ['same']);
  assert.equal(plan.lockInserts.length, 1);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].type, 'unique_lock_owned_by_another_record');
  assert.equal(plan.counter.nextSeq, 9);
  assert.equal(plan.counter.action, 'update');
};

const testDuplicateSourceIdsAreBlocked = (): void => {
  const plan = buildReconciliationPlan(
    [user('duplicate', 'One'), user('duplicate', 'Two')],
    new Map(),
    undefined,
    0,
    'checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].type, 'duplicate_source_document_id');
  assert.equal(plan.inserts.length, 1);
};

const testVerifiedStaleDocumentsAndLocksArePlannedForDeletion = (): void => {
  const sourceUser: MigrationBatchItem = {
    collection: 'users',
    docId: 'current',
    data: { id: 'current', name: 'Current', email: 'new@example.test' },
  };
  const expectedLock: MigrationBatchItem = {
    collection: '_uniqueLocks',
    docId: 'users__email__new@example.test',
    data: {
      collection: 'users',
      docId: 'current',
      field: 'email',
      value: 'new@example.test',
    },
  };
  const plan = buildReconciliationPlan(
    [sourceUser, expectedLock],
    new Map<string, ExistingDocument>([
      ['users/current', { exists: true, data: { id: 'current', name: 'Current', email: 'new@example.test' } }],
      ['users/removed', { exists: true, data: { id: 'removed', name: 'Removed' } }],
      ['_uniqueLocks/users__email__old@example.test', {
        exists: true,
        data: {
          collection: 'users',
          docId: 'current',
          field: 'email',
          value: 'old@example.test',
        },
      }],
    ]),
    { currentSeq: 4, prefix: 'OE-CAND-' },
    4,
    'checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.deepEqual(
    plan.staleDocuments.map(({ collection, docId, reason }) => ({ collection, docId, reason })),
    [
      { collection: 'users', docId: 'removed', reason: 'stale_document' },
      {
        collection: '_uniqueLocks',
        docId: 'users__email__old@example.test',
        reason: 'stale_unique_lock',
      },
    ]
  );
  assert.equal(plan.conflicts.length, 0);
};

const testStaleRecordsWithUnverifiedIdentityAreBlocked = (): void => {
  const plan = buildReconciliationPlan(
    [user('current', 'Current')],
    new Map<string, ExistingDocument>([
      ['users/removed', { exists: true, data: { id: 'different', name: 'Removed' } }],
    ]),
    undefined,
    0,
    'checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.equal(plan.staleDocuments.length, 0);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].type, 'stale_document_identity_mismatch');
};

const approvedJobSource = (): MigrationBatchItem => ({
  collection: APPROVED_JOB_CONFLICT.collection,
  docId: APPROVED_JOB_CONFLICT.docId,
  data: {
    ...Object.fromEntries(
      Array.from({ length: 31 }, (_, index) => [
        index === 0 ? 'id' : `field${index}`,
        index === 0 ? APPROVED_JOB_CONFLICT.docId : `value${index}`,
      ])
    ),
    views: APPROVED_JOB_CONFLICT.sourceViews,
    updatedAt: APPROVED_JOB_CONFLICT.sourceUpdatedAt,
  },
});

const testApprovedJobConflictPreservesViewsAndRejectsUnexpectedChanges = (): void => {
  const sourceItem = approvedJobSource();
  const priorPlannedFingerprint = 'b'.repeat(64);
  const backupChecksumSha256 = 'a'.repeat(64);
  const firestoreData = {
    ...sourceItem.data,
    views: APPROVED_JOB_CONFLICT.minimumPreservedViews,
    updatedAt: APPROVED_JOB_CONFLICT.observedFirestoreUpdatedAt,
  };
  const resolution = createApprovedJobConflictResolution(
    sourceItem,
    firestoreData,
    backupChecksumSha256,
    priorPlannedFingerprint
  );
  assert.equal(resolution.matchingFields, 31);
  assert.equal(resolution.totalFields, 33);
  assert.equal(resolution.preservedViews, 136);
  const effective = applyApprovedJobConflictResolution(
    sourceItem,
    resolution,
    backupChecksumSha256
  );
  assert.equal(effective.data.views, 136);
  assert.equal(effective.data.updatedAt, APPROVED_JOB_CONFLICT.sourceUpdatedAt);
  assert.deepEqual(
    applyApprovedJobConflictResolution(effective, resolution, backupChecksumSha256),
    effective,
    'Applying the approved views preservation repeatedly must be idempotent'
  );

  const higherViewsResolution = createApprovedJobConflictResolution(
    sourceItem,
    { ...firestoreData, views: 140 },
    backupChecksumSha256,
    priorPlannedFingerprint
  );
  assert.equal(higherViewsResolution.preservedViews, 140);

  assert.throws(
    () => createApprovedJobConflictResolution(
      sourceItem,
      { ...firestoreData, field1: 'unexpected update' },
      backupChecksumSha256,
      priorPlannedFingerprint
    ),
    /unexpected field changes/
  );
  assert.throws(
    () => createApprovedJobConflictResolution(
      sourceItem,
      { ...firestoreData, unexpectedField: true },
      backupChecksumSha256,
      priorPlannedFingerprint
    ),
    /unexpected field set/
  );
  assert.throws(
    () => createApprovedJobConflictResolution(
      sourceItem,
      { ...firestoreData, views: 135 },
      backupChecksumSha256,
      priorPlannedFingerprint
    ),
    /unexpected views or updatedAt/
  );
  assert.throws(
    () => createApprovedJobConflictResolution(
      sourceItem,
      { ...firestoreData, updatedAt: '2026-12-05T10:00:00.000Z' },
      backupChecksumSha256,
      priorPlannedFingerprint
    ),
    /unexpected views or updatedAt/
  );
  assert.equal(
    resolution.observedFingerprint,
    fingerprintFirestoreRecord(firestoreData),
    'Amended plan fingerprint must be computed from the observed Firestore document'
  );

  const actionPlan = {
    schemaVersion: 2 as const,
    targetProject: 'rojgarai-4df11',
    databaseId: '(default)',
    backupChecksumSha256,
    scanReads: 1,
    actions: [{
      kind: 'upsert' as const,
      collection: resolution.collection,
      docId: resolution.docId,
      observedFingerprint: resolution.observedFingerprint,
    }],
    approvedConflictResolution: resolution,
    counter: {
      action: 'skip' as const,
      expected: {},
      previousSeq: 1231,
      nextSeq: 1231,
      observedFingerprint: null,
    },
    planChecksumSha256: 'c'.repeat(64),
  };
  const sourceItems = new Map([[`${sourceItem.collection}/${sourceItem.docId}`, sourceItem]]);
  const resolvedItems = applyPlanConflictResolutionToSourceItems(
    actionPlan,
    sourceItems,
    backupChecksumSha256
  );
  assert.equal(resolvedItems.get(`${sourceItem.collection}/${sourceItem.docId}`)?.data.views, 136);
  assert.equal(sourceItems.get(`${sourceItem.collection}/${sourceItem.docId}`)?.data.views, 111);
  assert.throws(
    () => applyPlanConflictResolutionToSourceItems(actionPlan, sourceItems, 'd'.repeat(64)),
    /not bound to the verified backup/
  );
};

const testSupplementalApprovedJobConflictIsStrictAndFingerprintBound = (): void => {
  const sourceItem: MigrationBatchItem = {
    collection: ADDITIONAL_APPROVED_JOB_CONFLICT.collection,
    docId: ADDITIONAL_APPROVED_JOB_CONFLICT.docId,
    data: {
      id: ADDITIONAL_APPROVED_JOB_CONFLICT.docId,
      title: 'Supplemental conflict fixture',
      views: ADDITIONAL_APPROVED_JOB_CONFLICT.sourceViews,
      updatedAt: ADDITIONAL_APPROVED_JOB_CONFLICT.sourceUpdatedAt,
    },
  };
  const firestoreData = {
    ...sourceItem.data,
    views: ADDITIONAL_APPROVED_JOB_CONFLICT.preservedViews,
    updatedAt: ADDITIONAL_APPROVED_JOB_CONFLICT.observedFirestoreUpdatedAt,
  };
  const backupChecksumSha256 = 'a'.repeat(64);
  const resolution = createAdditionalApprovedJobConflictResolution(
    sourceItem,
    firestoreData,
    backupChecksumSha256,
    'b'.repeat(64)
  );
  assert.equal(resolution.matchingFields, 2);
  assert.equal(resolution.totalFields, 4);
  assert.equal(resolution.preservedViews, 153);

  const effective = applyApprovedJobConflictResolution(
    sourceItem,
    resolution,
    backupChecksumSha256
  );
  assert.equal(effective.data.views, 153);
  assert.equal(effective.data.updatedAt, ADDITIONAL_APPROVED_JOB_CONFLICT.sourceUpdatedAt);
  assert.deepEqual(
    applyApprovedJobConflictResolution(effective, resolution, backupChecksumSha256),
    effective
  );

  assert.throws(
    () => createAdditionalApprovedJobConflictResolution(
      sourceItem,
      { ...firestoreData, title: 'Unexpected title change' },
      backupChecksumSha256,
      'b'.repeat(64)
    ),
    /unexpected field changes/
  );
  assert.throws(
    () => createAdditionalApprovedJobConflictResolution(
      sourceItem,
      { ...firestoreData, views: 154 },
      backupChecksumSha256,
      'b'.repeat(64)
    ),
    /unexpected views or updatedAt/
  );

  const primarySource = approvedJobSource();
  const primaryFirestore = {
    ...primarySource.data,
    views: APPROVED_JOB_CONFLICT.minimumPreservedViews,
    updatedAt: APPROVED_JOB_CONFLICT.observedFirestoreUpdatedAt,
  };
  const primaryResolution = createApprovedJobConflictResolution(
    primarySource,
    primaryFirestore,
    backupChecksumSha256,
    'c'.repeat(64)
  );
  const combinedPlan = {
    schemaVersion: 3 as const,
    targetProject: 'rojgarai-4df11',
    databaseId: '(default)',
    backupChecksumSha256,
    scanReads: 2,
    actions: [
      {
        kind: 'upsert' as const,
        collection: primaryResolution.collection,
        docId: primaryResolution.docId,
        observedFingerprint: primaryResolution.observedFingerprint,
      },
      {
        kind: 'upsert' as const,
        collection: resolution.collection,
        docId: resolution.docId,
        observedFingerprint: resolution.observedFingerprint,
      },
    ],
    approvedConflictResolution: primaryResolution,
    additionalApprovedConflictResolutions: [resolution],
    counter: {
      action: 'skip' as const,
      expected: {},
      previousSeq: 1231,
      nextSeq: 1231,
      observedFingerprint: null,
    },
    planChecksumSha256: 'd'.repeat(64),
  };
  const combinedSources = new Map([
    [`${primarySource.collection}/${primarySource.docId}`, primarySource],
    [`${sourceItem.collection}/${sourceItem.docId}`, sourceItem],
  ]);
  const resolved = applyPlanConflictResolutionToSourceItems(
    combinedPlan,
    combinedSources,
    backupChecksumSha256
  );
  assert.equal(
    resolved.get(`${primarySource.collection}/${primarySource.docId}`)?.data.views,
    APPROVED_JOB_CONFLICT.minimumPreservedViews
  );
  assert.equal(
    resolved.get(`${sourceItem.collection}/${sourceItem.docId}`)?.data.views,
    ADDITIONAL_APPROVED_JOB_CONFLICT.preservedViews
  );
  assert.equal(sourceItem.data.views, ADDITIONAL_APPROVED_JOB_CONFLICT.sourceViews);
};

const testAmendedCheckpointMustRemainCompatibleAndUnstarted = (): void => {
  const checkpoint: MigrationCheckpoint = {
    migrationVersion: '2026-12-06.v1',
    backupChecksumSha256: 'a'.repeat(64),
    firebaseProjectId: 'rojgarai-4df11',
    databaseId: '(default)',
    chunkSize: DEFAULT_CHUNK_SIZE,
    totalBatches: 2,
    totalDocs: 628,
    lastSuccessfulBatch: -1,
    counterWritten: false,
    candidateMaxSeq: 1231,
    status: 'IN_PROGRESS',
    updatedAt: '2026-12-09T08:13:11.617Z',
    reconciliationPlanChecksumSha256: 'b'.repeat(64),
  };
  const amended = createAmendedReconciliationCheckpoint(
    checkpoint,
    'b'.repeat(64),
    'c'.repeat(64),
    '2026-12-09T08:30:00.000Z'
  );
  const amendedAgain = createAmendedReconciliationCheckpoint(
    amended,
    'c'.repeat(64),
    'd'.repeat(64),
    '2026-12-09T08:40:00.000Z'
  );
  assert.equal(amended.lastSuccessfulBatch, -1);
  assert.equal(amended.counterWritten, false);
  assert.equal(amended.reconciliationPlanChecksumSha256, 'c'.repeat(64));
  assert.equal(amended.supersedesReconciliationPlanChecksumSha256, 'b'.repeat(64));
  assert.equal(amended.totalBatches, checkpoint.totalBatches);
  assert.equal(amended.totalDocs, checkpoint.totalDocs);
  assert.equal(amendedAgain.lastSuccessfulBatch, -1);
  assert.equal(amendedAgain.reconciliationPlanChecksumSha256, 'd'.repeat(64));
  assert.equal(amendedAgain.supersedesReconciliationPlanChecksumSha256, 'c'.repeat(64));
  assert.throws(
    () => createAmendedReconciliationCheckpoint(
      { ...checkpoint, lastSuccessfulBatch: 0 },
      'b'.repeat(64),
      'c'.repeat(64),
      '2026-12-09T08:30:00.000Z'
    ),
    /cannot be safely rebound/
  );
  assert.throws(
    () => createAmendedReconciliationCheckpoint(
      { ...checkpoint, counterWritten: true },
      'b'.repeat(64),
      'c'.repeat(64),
      '2026-12-09T08:30:00.000Z'
    ),
    /cannot be safely rebound/
  );
  assert.throws(
    () => createAmendedReconciliationCheckpoint(
      checkpoint,
      'd'.repeat(64),
      'c'.repeat(64),
      '2026-12-09T08:30:00.000Z'
    ),
    /cannot be safely rebound/
  );
};

const testManualQuotaFallbackRequiresFreshConfirmedUsageAndReservesTraffic = (): void => {
  const now = new Date('2026-12-08T16:45:00.000Z');
  const base = {
    projectId: 'rojgarai-4df11',
    sparkFreeConfirmed: true,
    currentDailyWindowConfirmed: true,
    verifiedAt: now.toISOString(),
    usage: { reads: 13_000, writes: 500, deletes: 10 },
    productionTrafficReserve: { reads: 13_000, writes: 1_000, deletes: 1_000 },
  };
  const result = calculateManualFirestoreQuotaBudget(base, now);
  assert.equal(result.source, 'operator-confirmed-firebase-console');
  assert.equal(result.billingApiChecked, false);
  assert.deepEqual(result.availableAfterTrafficReserve, {
    reads: 24_000,
    writes: 18_500,
    deletes: 18_990,
  });

  assert.throws(
    () => calculateManualFirestoreQuotaBudget({ ...base, verifiedAt: '2026-12-08T16:30:00.000Z' }, now),
    /no more than 10 minutes old/
  );
  assert.throws(
    () => calculateManualFirestoreQuotaBudget({ ...base, sparkFreeConfirmed: false }, now),
    /confirm in Firebase console/
  );
  assert.throws(
    () => calculateManualFirestoreQuotaBudget({ ...base, currentDailyWindowConfirmed: false }, now),
    /current daily quota window/
  );
  assert.throws(
    () => calculateManualFirestoreQuotaBudget({
      ...base,
      productionTrafficReserve: { ...base.productionTrafficReserve, reads: 12_999 },
    }, now),
    /reads production traffic reserve/
  );
  assert.throws(
    () => calculateManualFirestoreQuotaBudget({
      ...base,
      usage: { ...base.usage, reads: 50_001 },
    }, now),
    /reads usage/
  );
  assert.throws(
    () => calculateManualFirestoreQuotaBudget({
      ...base,
      usage: { reads: 30_000, writes: 500, deletes: 10 },
      productionTrafficReserve: { reads: 30_000, writes: 1_000, deletes: 1_000 },
    }, now),
    /Insufficient Spark headroom/
  );
};

testIncrementalActionsAndLockConflicts();
testDuplicateSourceIdsAreBlocked();
testVerifiedStaleDocumentsAndLocksArePlannedForDeletion();
testStaleRecordsWithUnverifiedIdentityAreBlocked();
testApprovedJobConflictPreservesViewsAndRejectsUnexpectedChanges();
testSupplementalApprovedJobConflictIsStrictAndFingerprintBound();
testAmendedCheckpointMustRemainCompatibleAndUnstarted();
testManualQuotaFallbackRequiresFreshConfirmedUsageAndReservesTraffic();
console.log('Firestore reconciliation planner tests passed.');
