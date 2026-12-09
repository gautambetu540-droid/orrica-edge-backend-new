import {
  fingerprintFirestoreRecord,
  isFirestoreRecordEqual,
  type MigrationBatchItem,
  type MigrationCheckpoint,
} from '../scripts/migrate-postgres-to-firestore';

export const APPROVED_JOB_CONFLICT = {
  collection: 'jobs',
  docId: '938cca32-c288-4662-ab9c-a8df956221c8',
  sourceViews: 111,
  minimumPreservedViews: 136,
  sourceUpdatedAt: '2026-12-06T13:50:21.780Z',
  observedFirestoreUpdatedAt: '2026-12-05T09:43:59.357Z',
  matchingFields: 31,
  totalFields: 33,
} as const;

export const ADDITIONAL_APPROVED_JOB_CONFLICT = {
  collection: 'jobs',
  docId: '55591363-90c1-497c-8f6d-edf3b3074071',
  sourceViews: 151,
  preservedViews: 153,
  sourceUpdatedAt: '2026-12-06T14:25:34.766Z',
  observedFirestoreUpdatedAt: '2026-12-05T09:43:59.602Z',
} as const;

export interface ApprovedJobConflictResolution {
  type: 'approved_job_views_preservation';
  collection: 'jobs';
  docId: string;
  backupChecksumSha256: string;
  priorPlannedFingerprint: string;
  observedFingerprint: string;
  matchingFields: number;
  totalFields: number;
  originalSourceViews: number;
  preservedViews: number;
  originalFirestoreUpdatedAt: string;
  appliedUpdatedAt: string;
}

interface ApprovedJobConflictSpec {
  docId: string;
  sourceViews: number;
  minimumPreservedViews: number;
  exactPreservedViews?: number;
  sourceUpdatedAt: string;
  observedFirestoreUpdatedAt: string;
  expectedMatchingFields?: number;
  expectedTotalFields?: number;
}

const APPROVED_JOB_CONFLICT_SPECS: ApprovedJobConflictSpec[] = [
  {
    docId: APPROVED_JOB_CONFLICT.docId,
    sourceViews: APPROVED_JOB_CONFLICT.sourceViews,
    minimumPreservedViews: APPROVED_JOB_CONFLICT.minimumPreservedViews,
    sourceUpdatedAt: APPROVED_JOB_CONFLICT.sourceUpdatedAt,
    observedFirestoreUpdatedAt: APPROVED_JOB_CONFLICT.observedFirestoreUpdatedAt,
    expectedMatchingFields: APPROVED_JOB_CONFLICT.matchingFields,
    expectedTotalFields: APPROVED_JOB_CONFLICT.totalFields,
  },
  {
    docId: ADDITIONAL_APPROVED_JOB_CONFLICT.docId,
    sourceViews: ADDITIONAL_APPROVED_JOB_CONFLICT.sourceViews,
    minimumPreservedViews: ADDITIONAL_APPROVED_JOB_CONFLICT.preservedViews,
    exactPreservedViews: ADDITIONAL_APPROVED_JOB_CONFLICT.preservedViews,
    sourceUpdatedAt: ADDITIONAL_APPROVED_JOB_CONFLICT.sourceUpdatedAt,
    observedFirestoreUpdatedAt: ADDITIONAL_APPROVED_JOB_CONFLICT.observedFirestoreUpdatedAt,
  },
];

const withoutConflictFields = (data: Record<string, unknown>): Record<string, unknown> => {
  return Object.fromEntries(
    Object.entries(data).filter(([key]) => key !== 'views' && key !== 'updatedAt')
  );
};

const isSha256 = (value: string): boolean => /^[a-f0-9]{64}$/.test(value);

const createResolution = (
  sourceItem: MigrationBatchItem,
  firestoreData: Record<string, unknown>,
  backupChecksumSha256: string,
  priorPlannedFingerprint: string | null,
  spec: ApprovedJobConflictSpec
): ApprovedJobConflictResolution => {
  const source = sourceItem.data;
  if (
    sourceItem.collection !== APPROVED_JOB_CONFLICT.collection ||
    sourceItem.docId !== spec.docId ||
    source.views !== spec.sourceViews ||
    !isFirestoreRecordEqual({ updatedAt: source.updatedAt }, { updatedAt: spec.sourceUpdatedAt })
  ) {
    throw new Error('The PostgreSQL source does not match the specifically approved job conflict.');
  }
  const sourceKeys = Object.keys(source);
  const firestoreKeys = Object.keys(firestoreData);
  if (
    sourceKeys.length !== firestoreKeys.length ||
    !sourceKeys.every((key) => Object.prototype.hasOwnProperty.call(firestoreData, key)) ||
    !firestoreKeys.every((key) => Object.prototype.hasOwnProperty.call(source, key))
  ) {
    throw new Error('The approved job conflict has an unexpected field set.');
  }
  if (!isFirestoreRecordEqual(withoutConflictFields(firestoreData), withoutConflictFields(source))) {
    throw new Error('The approved job conflict contains unexpected field changes.');
  }
  const matchingFields = sourceKeys.filter((key) =>
    key !== 'views' &&
    key !== 'updatedAt' &&
    isFirestoreRecordEqual({ [key]: source[key] }, { [key]: firestoreData[key] })
  ).length;
  if (
    (spec.expectedTotalFields !== undefined && sourceKeys.length !== spec.expectedTotalFields) ||
    (spec.expectedMatchingFields !== undefined && matchingFields !== spec.expectedMatchingFields) ||
    matchingFields !== sourceKeys.length - 2 ||
    !Number.isSafeInteger(firestoreData.views) ||
    Number(firestoreData.views) < spec.minimumPreservedViews ||
    (spec.exactPreservedViews !== undefined &&
      Number(firestoreData.views) !== spec.exactPreservedViews) ||
    !isFirestoreRecordEqual(
      { updatedAt: firestoreData.updatedAt },
      { updatedAt: spec.observedFirestoreUpdatedAt }
    )
  ) {
    throw new Error('The approved job conflict has unexpected views or updatedAt values.');
  }
  if (
    !isSha256(backupChecksumSha256) ||
    !priorPlannedFingerprint ||
    !isSha256(priorPlannedFingerprint)
  ) {
    throw new Error('The approved job conflict is not bound to verified SHA-256 fingerprints.');
  }

  const observedFingerprint = fingerprintFirestoreRecord(firestoreData);
  if (!observedFingerprint) {
    throw new Error('The current Firestore job document could not be fingerprinted.');
  }
  return {
    type: 'approved_job_views_preservation',
    collection: APPROVED_JOB_CONFLICT.collection,
    docId: spec.docId,
    backupChecksumSha256,
    priorPlannedFingerprint,
    observedFingerprint,
    matchingFields,
    totalFields: sourceKeys.length,
    originalSourceViews: spec.sourceViews,
    preservedViews: Number(firestoreData.views),
    originalFirestoreUpdatedAt: spec.observedFirestoreUpdatedAt,
    appliedUpdatedAt: spec.sourceUpdatedAt,
  };
};

export const createApprovedJobConflictResolution = (
  sourceItem: MigrationBatchItem,
  firestoreData: Record<string, unknown>,
  backupChecksumSha256: string,
  priorPlannedFingerprint: string | null
): ApprovedJobConflictResolution =>
  createResolution(
    sourceItem,
    firestoreData,
    backupChecksumSha256,
    priorPlannedFingerprint,
    APPROVED_JOB_CONFLICT_SPECS[0]
  );

export const createAdditionalApprovedJobConflictResolution = (
  sourceItem: MigrationBatchItem,
  firestoreData: Record<string, unknown>,
  backupChecksumSha256: string,
  priorPlannedFingerprint: string | null
): ApprovedJobConflictResolution =>
  createResolution(
    sourceItem,
    firestoreData,
    backupChecksumSha256,
    priorPlannedFingerprint,
    APPROVED_JOB_CONFLICT_SPECS[1]
  );

export const applyApprovedJobConflictResolution = (
  sourceItem: MigrationBatchItem,
  resolution: ApprovedJobConflictResolution,
  backupChecksumSha256: string
): MigrationBatchItem => {
  const spec = APPROVED_JOB_CONFLICT_SPECS.find((candidate) => candidate.docId === resolution.docId);
  if (
    !spec ||
    resolution.type !== 'approved_job_views_preservation' ||
    resolution.collection !== APPROVED_JOB_CONFLICT.collection ||
    resolution.backupChecksumSha256 !== backupChecksumSha256 ||
    resolution.originalSourceViews !== spec.sourceViews ||
    resolution.preservedViews < spec.minimumPreservedViews ||
    (spec.exactPreservedViews !== undefined &&
      resolution.preservedViews !== spec.exactPreservedViews) ||
    !Number.isSafeInteger(resolution.preservedViews) ||
    resolution.originalFirestoreUpdatedAt !== spec.observedFirestoreUpdatedAt ||
    resolution.appliedUpdatedAt !== spec.sourceUpdatedAt ||
    resolution.totalFields < 3 ||
    resolution.matchingFields !== resolution.totalFields - 2 ||
    (spec.expectedMatchingFields !== undefined &&
      resolution.matchingFields !== spec.expectedMatchingFields) ||
    (spec.expectedTotalFields !== undefined &&
      resolution.totalFields !== spec.expectedTotalFields) ||
    !isSha256(resolution.priorPlannedFingerprint) ||
    !isSha256(resolution.observedFingerprint) ||
    sourceItem.collection !== APPROVED_JOB_CONFLICT.collection ||
    sourceItem.docId !== spec.docId ||
    (sourceItem.data.views !== spec.sourceViews &&
      sourceItem.data.views !== resolution.preservedViews) ||
    !isFirestoreRecordEqual(
      { updatedAt: sourceItem.data.updatedAt },
      { updatedAt: spec.sourceUpdatedAt }
    )
  ) {
    throw new Error('Approved job conflict resolution does not match the verified backup or allowlist.');
  }
  if (sourceItem.data.views === resolution.preservedViews) return sourceItem;
  return {
    ...sourceItem,
    data: { ...sourceItem.data, views: resolution.preservedViews },
  };
};

export const createAmendedReconciliationCheckpoint = (
  checkpoint: MigrationCheckpoint,
  priorPlanChecksumSha256: string,
  amendedPlanChecksumSha256: string,
  timestamp: string
): MigrationCheckpoint => {
  if (
    checkpoint.status !== 'IN_PROGRESS' ||
    checkpoint.lastSuccessfulBatch !== -1 ||
    checkpoint.counterWritten ||
    checkpoint.reconciliationPlanChecksumSha256 !== priorPlanChecksumSha256 ||
    !isSha256(amendedPlanChecksumSha256)
  ) {
    throw new Error('Checkpoint cannot be safely rebound; completed work or incompatible plan state exists.');
  }
  return {
    ...checkpoint,
    reconciliationPlanChecksumSha256: amendedPlanChecksumSha256,
    supersedesReconciliationPlanChecksumSha256: priorPlanChecksumSha256,
    updatedAt: timestamp,
  };
};
