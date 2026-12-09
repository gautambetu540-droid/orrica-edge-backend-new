import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { Prisma } from '@prisma/client';
import { prisma } from '../prisma/client';
import {
  getFirebaseStatus,
  initializeFirebase,
  parseFirebaseServiceAccount,
  requireFirestoreDb,
} from '../config/firebase';
import {
  FIRESTORE_COLLECTIONS,
  FIRESTORE_SPARK_LIMITS,
  PRISMA_TO_FIRESTORE_MAPPINGS,
  serializeRecordForFirestore,
} from '../migration/firestoreSchema';
import { FIRESTORE_PRODUCTION_TRAFFIC_RESERVE } from '../migration/manualFirestoreQuota';
import {
  analyzeAndPlanMigration,
  fingerprintFirestoreRecord,
  isFirestoreRecordEqual,
  loadAndValidateCheckpoint,
  saveCheckpointAtomic,
  verifyBackupManifest,
  type MigrationBatchItem,
  type MigrationCheckpoint,
} from './migrate-postgres-to-firestore';
import {
  FieldPath,
  type Firestore,
  type QueryDocumentSnapshot,
} from 'firebase-admin/firestore';
import {
  applyApprovedJobConflictResolution,
  createApprovedJobConflictResolution,
  createAmendedReconciliationCheckpoint,
  type ApprovedJobConflictResolution,
} from '../migration/approvedJobConflict';

const TARGET_PROJECT_ID = 'rojgarai-4df11';
const MAX_BACKUP_AGE_HOURS = 24;
const MAX_CHUNK_SIZE = 400;

interface ReconciliationConflict {
  type: string;
  collection: string;
  recordId: string;
  field?: string;
  existingOwnerId?: string;
}

interface ReconciliationPlan {
  inserts: MigrationBatchItem[];
  updates: MigrationBatchItem[];
  skipped: MigrationBatchItem[];
  lockInserts: MigrationBatchItem[];
  lockUpdates: MigrationBatchItem[];
  lockSkipped: MigrationBatchItem[];
  staleDocuments: Array<{
    collection: string;
    docId: string;
    fingerprint: string;
    reason: 'stale_document' | 'stale_unique_lock';
  }>;
  conflicts: ReconciliationConflict[];
  counter: {
    action: 'insert' | 'update' | 'skip';
    expected: Record<string, unknown>;
    previousSeq: number | null;
    nextSeq: number;
    observedFingerprint: string | null;
  };
}

export interface ExistingDocument {
  exists: boolean;
  data?: Record<string, any>;
  fingerprint?: string | null;
}

interface ReconciliationAction {
  kind: 'upsert' | 'delete';
  collection: string;
  docId: string;
  observedFingerprint: string | null;
  reason?: 'stale_document' | 'stale_unique_lock';
}

export interface PersistedReconciliationPlan {
  schemaVersion: 1 | 2 | 3;
  targetProject: string;
  databaseId: string;
  backupChecksumSha256: string;
  scanReads: number;
  actions: ReconciliationAction[];
  approvedConflictResolution?: ApprovedJobConflictResolution;
  additionalApprovedConflictResolutions?: ApprovedJobConflictResolution[];
  counter: {
    action: 'insert' | 'update' | 'skip';
    expected: Record<string, unknown>;
    previousSeq: number | null;
    nextSeq: number;
    observedFingerprint: string | null;
  };
  planChecksumSha256: string;
}

interface ReadDelegate {
  findMany(args?: { where?: { id?: { in: string[] } } }): Promise<Array<Record<string, unknown>>>;
}

const itemKey = (collection: string, docId: string): string => `${collection}/${docId}`;

const verifyLivePostgresSnapshot = async (expectedChecksum: string): Promise<void> => {
  const tables: Record<string, Array<Record<string, unknown>>> = {};
  const tableCounts: Record<string, number> = {};

  await prisma.$transaction(async (transaction) => {
    const delegates = transaction as unknown as Record<string, ReadDelegate>;
    for (const spec of PRISMA_TO_FIRESTORE_MAPPINGS) {
      const delegate = delegates[spec.prismaModel];
      if (!delegate || typeof delegate.findMany !== 'function') {
        throw new Error(`Prisma delegate missing for ${spec.prismaModel}.`);
      }
      const rows = await delegate.findMany();
      tables[spec.prismaModel] = rows.map((row) => serializeRecordForFirestore(row, spec));
      tableCounts[spec.prismaModel] = rows.length;
    }
  }, { isolationLevel: 'RepeatableRead', timeout: 120000 });

  const currentChecksum = crypto
    .createHash('sha256')
    .update(JSON.stringify({ tableCounts, tables }))
    .digest('hex');
  if (currentChecksum !== expectedChecksum) {
    throw new Error('PostgreSQL changed since the verified backup; no Firestore writes were started.');
  }
};

export const verifyRecentPostgresBackup = (
  backupPath: string,
  maxAgeHours = MAX_BACKUP_AGE_HOURS,
  now = new Date()
): {
  checksum: string;
  createdAt: string;
  ageHours: number;
  tables: Record<string, Array<Record<string, any>>>;
} => {
  const { manifest, computedChecksumSha256 } = verifyBackupManifest(backupPath);
  if (manifest.source !== 'postgresql') {
    throw new Error('Backup source must be PostgreSQL.');
  }
  const createdAtMs = Date.parse(manifest.createdAt);
  if (!Number.isFinite(createdAtMs) || createdAtMs > now.getTime()) {
    throw new Error('Backup createdAt is invalid or in the future.');
  }
  const ageHours = (now.getTime() - createdAtMs) / 3_600_000;
  if (ageHours > maxAgeHours) {
    throw new Error(`PostgreSQL backup is stale (${ageHours.toFixed(2)} hours; maximum ${maxAgeHours}).`);
  }
  if (manifest.modelsCount !== PRISMA_TO_FIRESTORE_MAPPINGS.length) {
    throw new Error('Backup model count does not match the current migration schema.');
  }
  for (const spec of PRISMA_TO_FIRESTORE_MAPPINGS) {
    const rows = manifest.tables[spec.prismaModel];
    if (!Array.isArray(rows) || manifest.tableCounts[spec.prismaModel] !== rows.length) {
      throw new Error(`Backup model count is invalid: ${spec.prismaModel}.`);
    }
  }
  return {
    checksum: computedChecksumSha256,
    createdAt: manifest.createdAt,
    ageHours,
    tables: manifest.tables,
  };
};

export const buildReconciliationPlan = (
  batches: MigrationBatchItem[],
  existingDocuments: Map<string, ExistingDocument>,
  existingCounter: Record<string, any> | undefined,
  candidateMaxSeq: number,
  backupChecksumSha256: string,
  databaseId: string,
  lockTimestamp: string,
  existingCounterFingerprint: string | null = null
): ReconciliationPlan => {
  const inserts: MigrationBatchItem[] = [];
  const updates: MigrationBatchItem[] = [];
  const skipped: MigrationBatchItem[] = [];
  const lockInserts: MigrationBatchItem[] = [];
  const lockUpdates: MigrationBatchItem[] = [];
  const lockSkipped: MigrationBatchItem[] = [];
  const staleDocuments: ReconciliationPlan['staleDocuments'] = [];
  const conflicts: ReconciliationConflict[] = [];
  const seenPaths = new Set<string>();

  for (const item of batches) {
    const pathKey = itemKey(item.collection, item.docId);
    if (seenPaths.has(pathKey)) {
      conflicts.push({
        type: 'duplicate_source_document_id',
        collection: item.collection,
        recordId: item.collection === FIRESTORE_COLLECTIONS.uniqueLocks ? String(item.data.docId || '') : item.docId,
      });
      continue;
    }
    seenPaths.add(pathKey);

    const current = existingDocuments.get(pathKey) || { exists: false };
    if (item.collection === FIRESTORE_COLLECTIONS.uniqueLocks) {
      const ownerId = String(item.data.docId || '');
      const currentOwner = String(current.data?.docId || '');
      if (current.exists && (currentOwner !== ownerId || current.data?.collection !== item.data.collection)) {
        conflicts.push({
          type: 'unique_lock_owned_by_another_record',
          collection: String(item.data.collection || ''),
          recordId: ownerId,
          field: String(item.data.field || ''),
          existingOwnerId: currentOwner || 'unknown',
        });
      } else if (!current.exists) {
        lockInserts.push(item);
      } else if (isFirestoreRecordEqual(current.data, item.data)) {
        lockSkipped.push(item);
      } else {
        lockUpdates.push(item);
      }
      continue;
    }

    if (!current.exists) inserts.push(item);
    else if (isFirestoreRecordEqual(current.data, item.data)) skipped.push(item);
    else updates.push(item);
  }

  const sourceDocuments = new Map(
    batches
      .filter((item) => item.collection !== FIRESTORE_COLLECTIONS.uniqueLocks)
      .map((item) => [itemKey(item.collection, item.docId), item])
  );
  const sourceLockPathsByOwner = new Map<string, Set<string>>();
  for (const item of batches.filter((batch) => batch.collection === FIRESTORE_COLLECTIONS.uniqueLocks)) {
    const ownerKey = itemKey(String(item.data.collection || ''), String(item.data.docId || ''));
    const lockPaths = sourceLockPathsByOwner.get(ownerKey) || new Set<string>();
    lockPaths.add(item.docId);
    sourceLockPathsByOwner.set(ownerKey, lockPaths);
  }
  const mappingByCollection = new Map(
    PRISMA_TO_FIRESTORE_MAPPINGS.map((spec) => [spec.firestoreCollection, spec])
  );
  for (const [pathKey, current] of existingDocuments) {
    if (!current.exists || seenPaths.has(pathKey)) continue;
    const separator = pathKey.indexOf('/');
    const collection = pathKey.slice(0, separator);
    const docId = pathKey.slice(separator + 1);
    const fingerprint = current.fingerprint || fingerprintFirestoreRecord(current.data);
    if (!fingerprint) {
      conflicts.push({
        type: 'unverifiable_stale_document',
        collection,
        recordId: docId,
      });
      continue;
    }

    if (collection === FIRESTORE_COLLECTIONS.uniqueLocks) {
      const lockData = current.data;
      const ownerCollection = String(lockData?.collection || '');
      const ownerId = String(lockData?.docId || '');
      const field = String(lockData?.field || '');
      const value = String(lockData?.value || '');
      const ownerSpec = mappingByCollection.get(ownerCollection as (typeof PRISMA_TO_FIRESTORE_MAPPINGS)[number]['firestoreCollection']);
      if (
        !ownerSpec ||
        !ownerId ||
        !ownerSpec.uniqueKeys.includes(field) ||
        !value ||
        docId !== `${ownerCollection}__${field}__${value}`
      ) {
        conflicts.push({
          type: 'unverifiable_stale_unique_lock',
          collection: ownerCollection || collection,
          recordId: ownerId || docId,
          field: field || undefined,
        });
        continue;
      }
      const ownerPath = itemKey(ownerCollection, ownerId);
      if (sourceDocuments.has(ownerPath) && sourceLockPathsByOwner.get(ownerPath)?.has(docId)) {
        conflicts.push({
          type: 'stale_unique_lock_still_required_by_source',
          collection: ownerCollection,
          recordId: ownerId,
          field,
        });
        continue;
      }

      staleDocuments.push({
        collection,
        docId,
        fingerprint,
        reason: 'stale_unique_lock',
      });
      continue;
    }

    if (!mappingByCollection.has(collection as (typeof PRISMA_TO_FIRESTORE_MAPPINGS)[number]['firestoreCollection'])) {
      continue;
    }
    if (String(current.data?.id || '') !== docId) {
      conflicts.push({
        type: 'stale_document_identity_mismatch',
        collection,
        recordId: docId,
      });
      continue;
    }
    staleDocuments.push({
      collection,
      docId,
      fingerprint,
      reason: 'stale_document',
    });
  }

  const previousSeqValue = existingCounter?.currentSeq;
  const previousSeq =
    typeof previousSeqValue === 'number' && Number.isSafeInteger(previousSeqValue) && previousSeqValue >= 0
      ? previousSeqValue
      : null;
  if (existingCounter && previousSeq === null) {
    conflicts.push({
      type: 'invalid_candidate_counter',
      collection: FIRESTORE_COLLECTIONS.counters,
      recordId: 'candidate_code',
      field: 'currentSeq',
    });
  }

  const nextSeq = Math.max(candidateMaxSeq, previousSeq ?? 0);
  const expectedCounter = {
    currentSeq: nextSeq,
    prefix: 'OE-CAND-',
    backupChecksumSha256,
    migrationVersion: '2026-12-06.v1',
    databaseId,
    updatedAt: lockTimestamp,
  };
  const counterFieldsMatch =
    existingCounter !== undefined &&
    Object.entries(expectedCounter).every(([key, value]) => isFirestoreRecordEqual(
      { [key]: existingCounter[key] },
      { [key]: value }
    ));

  return {
    inserts,
    updates,
    skipped,
    lockInserts,
    lockUpdates,
    lockSkipped,
    staleDocuments,
    conflicts,
    counter: {
      action: counterFieldsMatch ? 'skip' : existingCounter ? 'update' : 'insert',
      expected: expectedCounter,
      previousSeq,
      nextSeq,
      observedFingerprint: existingCounterFingerprint,
    },
  };
};

const readCurrentState = async (
  db: Firestore,
  readBudget: number
): Promise<{
  documents: Map<string, ExistingDocument>;
  counter?: Record<string, any>;
  counterFingerprint: string | null;
  reads: number;
}> => {
  const documents = new Map<string, ExistingDocument>();
  const collections = [
    ...new Set([
      ...PRISMA_TO_FIRESTORE_MAPPINGS.map((spec) => spec.firestoreCollection),
      FIRESTORE_COLLECTIONS.uniqueLocks,
    ]),
  ];
  let reads = 0;
  if (readBudget < collections.length + 1) {
    throw new Error(
      `Reconciliation scan needs at least ${collections.length + 1} reads for empty collections and the counter; no scan was started.`
    );
  }

  for (const collectionName of collections) {
    const collection = db.collection(collectionName).orderBy(FieldPath.documentId());
    let cursor: QueryDocumentSnapshot | undefined;
    while (true) {
      const pageSize = Math.min(MAX_CHUNK_SIZE, readBudget - reads - 1);
      if (pageSize < 1) {
        throw new Error('Reconciliation scan reached its Firestore read budget; no writes were started.');
      }
      let query = collection.limit(pageSize);
      if (cursor) query = query.startAfter(cursor);
      const snapshot = await query.get();
      reads += Math.max(snapshot.size, 1);
      if (reads > readBudget) {
        throw new Error('Reconciliation scan exceeded its Firestore read budget; no writes were started.');
      }
      for (const document of snapshot.docs) {
        const data = document.data();
        documents.set(itemKey(collectionName, document.id), {
          exists: true,
          data,
          fingerprint: fingerprintFirestoreRecord(data),
        });
      }
      if (snapshot.size < pageSize) break;
      cursor = snapshot.docs[snapshot.docs.length - 1];
    }
  }

  const counterSnapshot = await db.collection(FIRESTORE_COLLECTIONS.counters).doc('candidate_code').get();
  reads++;
  return {
    documents,
    counter: counterSnapshot.data(),
    counterFingerprint: counterSnapshot.exists
      ? fingerprintFirestoreRecord(counterSnapshot.data())
      : null,
    reads,
  };
};

export const defaultPlanPath = (databaseId: string, backupChecksumSha256: string): string => {
  const safeDb = databaseId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.resolve(
    process.cwd(),
    'backups',
    `firestore-reconciliation-plan-${TARGET_PROJECT_ID}-${safeDb}-${backupChecksumSha256.slice(0, 12)}.json`
  );
};

export const defaultReconciliationCheckpointPath = (
  databaseId: string,
  backupChecksumSha256: string,
  planChecksumSha256: string
): string => {
  const safeDb = databaseId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return path.resolve(
    process.cwd(),
    'backups',
    `reconciliation-checkpoint-${TARGET_PROJECT_ID}-${safeDb}-${backupChecksumSha256.slice(0, 12)}-${planChecksumSha256.slice(0, 12)}.json`
  );
};

export const planChecksum = (plan: Omit<PersistedReconciliationPlan, 'planChecksumSha256'>): string =>
  crypto.createHash('sha256').update(JSON.stringify(plan)).digest('hex');

export const saveReconciliationPlan = (
  planPath: string,
  plan: Omit<PersistedReconciliationPlan, 'planChecksumSha256'>
): PersistedReconciliationPlan => {
  const parentDir = path.dirname(planPath);
  fs.mkdirSync(parentDir, { recursive: true });
  if (fs.existsSync(planPath)) {
    throw new Error(`Reconciliation plan already exists: ${planPath}. Use it for apply or choose a new --plan-file.`);
  }
  const persisted: PersistedReconciliationPlan = {
    ...plan,
    planChecksumSha256: planChecksum(plan),
  };
  const temporaryPath = `${planPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporaryPath, JSON.stringify(persisted, null, 2), {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  fs.renameSync(temporaryPath, planPath);
  return persisted;
};

export const loadReconciliationPlan = (
  planPath: string,
  backupChecksumSha256: string,
  databaseId: string
): PersistedReconciliationPlan => {
  if (!fs.existsSync(planPath)) {
    throw new Error(`Reconciliation plan not found: ${planPath}. Run one --dry-run scan first.`);
  }
  const parsed = JSON.parse(fs.readFileSync(planPath, 'utf8')) as PersistedReconciliationPlan;
  const { planChecksumSha256: suppliedChecksum, ...payload } = parsed;
  if (
    (parsed.schemaVersion !== 1 && parsed.schemaVersion !== 2 && parsed.schemaVersion !== 3) ||
    parsed.targetProject !== TARGET_PROJECT_ID ||
    parsed.databaseId !== databaseId ||
    parsed.backupChecksumSha256 !== backupChecksumSha256 ||
    suppliedChecksum !== planChecksum(payload)
  ) {
    throw new Error('Reconciliation plan integrity, project, database, or backup binding check failed.');
  }
  if (
    (parsed.schemaVersion === 1 &&
      (parsed.approvedConflictResolution !== undefined ||
        parsed.additionalApprovedConflictResolutions !== undefined)) ||
    (parsed.schemaVersion === 2 &&
      (parsed.approvedConflictResolution === undefined ||
        parsed.additionalApprovedConflictResolutions !== undefined)) ||
    (parsed.schemaVersion === 3 &&
      (parsed.approvedConflictResolution === undefined ||
        !Array.isArray(parsed.additionalApprovedConflictResolutions) ||
        parsed.additionalApprovedConflictResolutions.length === 0))
  ) {
    throw new Error('Reconciliation plan amendment metadata is invalid.');
  }
  if (
    !Array.isArray(parsed.actions) ||
    !parsed.counter ||
    !Number.isSafeInteger(parsed.scanReads) ||
    parsed.scanReads < 1
  ) {
    throw new Error('Reconciliation plan structure is invalid.');
  }
  const allowedCollections = new Set<string>([
    ...PRISMA_TO_FIRESTORE_MAPPINGS.map((spec) => spec.firestoreCollection),
    FIRESTORE_COLLECTIONS.uniqueLocks,
  ]);
  const seenPaths = new Set<string>();
  for (const action of parsed.actions) {
    if (
      (action.kind !== 'upsert' && action.kind !== 'delete') ||
      !allowedCollections.has(action.collection) ||
      !action.docId ||
      (action.observedFingerprint !== null &&
        !/^[a-f0-9]{64}$/.test(action.observedFingerprint)) ||
      (action.kind === 'delete' && !action.observedFingerprint) ||
      (action.kind === 'delete' && !action.reason) ||
      (action.kind === 'upsert' && action.reason !== undefined) ||
      (action.reason === 'stale_unique_lock' &&
        action.collection !== FIRESTORE_COLLECTIONS.uniqueLocks) ||
      (action.reason !== undefined &&
        action.reason !== 'stale_document' &&
        action.reason !== 'stale_unique_lock')
    ) {
      throw new Error('Reconciliation plan contains an invalid document action.');
    }
    const key = itemKey(action.collection, action.docId);
    if (seenPaths.has(key)) throw new Error('Reconciliation plan contains duplicate document actions.');
    seenPaths.add(key);
  }
  if (
    !['insert', 'update', 'skip'].includes(parsed.counter.action) ||
    (parsed.counter.observedFingerprint !== null &&
      !/^[a-f0-9]{64}$/.test(parsed.counter.observedFingerprint)) ||
    !Number.isSafeInteger(parsed.counter.nextSeq) ||
    parsed.counter.nextSeq < 0
  ) {
    throw new Error('Reconciliation plan counter state is invalid.');
  }
  return parsed;
};

export const applyPlanConflictResolutionToSourceItems = (
  plan: PersistedReconciliationPlan,
  sourceItems: Map<string, MigrationBatchItem>,
  backupChecksumSha256: string
): Map<string, MigrationBatchItem> => {
  if (plan.schemaVersion === 1) return sourceItems;
  const effectiveItems = new Map(sourceItems);
  const resolutions = [
    plan.approvedConflictResolution,
    ...(plan.additionalApprovedConflictResolutions || []),
  ];
  const seenPaths = new Set<string>();
  for (const resolution of resolutions) {
    if (!resolution || resolution.backupChecksumSha256 !== backupChecksumSha256) {
      throw new Error('Reconciliation plan conflict resolution is not bound to the verified backup.');
    }
    const key = itemKey(resolution.collection, resolution.docId);
    if (seenPaths.has(key)) {
      throw new Error('Reconciliation plan contains duplicate conflict resolutions.');
    }
    seenPaths.add(key);
    const action = plan.actions.find(
      (candidate) =>
        candidate.collection === resolution.collection &&
        candidate.docId === resolution.docId
    );
    const sourceItem = sourceItems.get(key);
    if (
      !action ||
      action.kind !== 'upsert' ||
      action.observedFingerprint !== resolution.observedFingerprint ||
      !sourceItem
    ) {
      throw new Error('Reconciliation plan conflict resolution does not match its upsert action.');
    }
    effectiveItems.set(
      key,
      applyApprovedJobConflictResolution(sourceItem, resolution, backupChecksumSha256)
    );
  }
  return effectiveItems;
};

const createPersistedPlan = (
  reconciliation: ReconciliationPlan,
  sourceBatches: MigrationBatchItem[],
  existingDocuments: Map<string, ExistingDocument>,
  scanReads: number,
  databaseId: string,
  backupChecksumSha256: string,
  counterFingerprint: string | null
): Omit<PersistedReconciliationPlan, 'planChecksumSha256'> => {
  const mutations = [
    ...reconciliation.inserts,
    ...reconciliation.updates,
    ...reconciliation.lockInserts,
    ...reconciliation.lockUpdates,
  ];
  const actions: ReconciliationAction[] = mutations.map((item) => {
    const observed = existingDocuments.get(itemKey(item.collection, item.docId));
    return {
      kind: 'upsert',
      collection: item.collection,
      docId: item.docId,
      observedFingerprint: observed?.exists
        ? observed.fingerprint ?? fingerprintFirestoreRecord(observed.data)
        : null,
    };
  });
  actions.push(...reconciliation.staleDocuments.map((document) => ({
    kind: 'delete' as const,
    collection: document.collection,
    docId: document.docId,
    observedFingerprint: document.fingerprint,
    reason: document.reason,
  })));

  const uniquePaths = new Set(sourceBatches.map((item) => itemKey(item.collection, item.docId)));
  if (uniquePaths.size !== sourceBatches.length) {
    throw new Error('Duplicate source document paths prevent creating a reconciliation plan.');
  }
  return {
    schemaVersion: 1,
    targetProject: TARGET_PROJECT_ID,
    databaseId,
    backupChecksumSha256,
    scanReads,
    actions,
    counter: {
      ...reconciliation.counter,
      observedFingerprint: counterFingerprint,
    },
  };
};

export const verifyFirebaseTarget = (): Firestore => {
  const configuredProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
  if (configuredProjectId && configuredProjectId !== TARGET_PROJECT_ID) {
    throw new Error('FIREBASE_PROJECT_ID does not match the approved target project.');
  }
  const { account } = parseFirebaseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (!account || account.projectId !== TARGET_PROJECT_ID) {
    throw new Error('Firebase service-account project does not match the approved target project.');
  }

  initializeFirebase({ projectId: TARGET_PROJECT_ID, required: true });
  const status = getFirebaseStatus();
  if (status.projectId !== TARGET_PROJECT_ID || status.emulatorHost) {
    throw new Error('Firebase target verification failed; expected the live rojgarai-4df11 project.');
  }
  return requireFirestoreDb();
};

const parseNumberArg = (flag: string, fallback: number, max: number): number => {
  const raw = process.argv.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${flag} must be an integer between 1 and ${max}.`);
  }
  return value;
};

const applyReconciliationBatch = async (
  db: Firestore,
  slice: ReconciliationAction[],
  sourceItems: Map<string, MigrationBatchItem>,
  effectiveSourceItems: Map<string, MigrationBatchItem>,
  writeBudgetRemaining: number,
  deleteBudgetRemaining: number
): Promise<{
  reads: number;
  writes: number;
  deletes: number;
  stoppedForWriteBudget: boolean;
  stoppedForDeleteBudget: boolean;
}> => {
  const upserts = slice.filter((action) => action.kind === 'upsert');
  const expectedDocuments = new Map(
    [...sourceItems.values()]
      .filter((item) => item.collection !== FIRESTORE_COLLECTIONS.uniqueLocks)
      .map((item) => [itemKey(item.collection, item.docId), item])
  );
  const specByCollection = new Map(
    PRISMA_TO_FIRESTORE_MAPPINGS.map((spec) => [spec.firestoreCollection, spec])
  );
  const sourceIdsByModel = new Map<
    string,
    { spec: (typeof PRISMA_TO_FIRESTORE_MAPPINGS)[number]; ids: Set<string> }
  >();

  for (const action of upserts) {
    const item = sourceItems.get(itemKey(action.collection, action.docId));
    if (!item) {
      throw new Error(`Reconciliation upsert is absent from the verified backup: ${action.collection}/${action.docId}.`);
    }
    const collection = item.collection === FIRESTORE_COLLECTIONS.uniqueLocks
      ? String(item.data.collection || '')
      : item.collection;
    const docId = item.collection === FIRESTORE_COLLECTIONS.uniqueLocks
      ? String(item.data.docId || '')
      : item.docId;
    const spec = specByCollection.get(collection as (typeof PRISMA_TO_FIRESTORE_MAPPINGS)[number]['firestoreCollection']);
    if (!spec || !docId) {
      throw new Error(`Cannot bind ${item.collection}/${item.docId} to a PostgreSQL source row.`);
    }
    const group = sourceIdsByModel.get(spec.prismaModel) || { spec, ids: new Set<string>() };
    group.ids.add(docId);
    sourceIdsByModel.set(spec.prismaModel, group);
  }

  return prisma.$transaction(async (transaction) => {
    const delegates = transaction as unknown as Record<string, ReadDelegate>;
    for (const { spec, ids: idSet } of sourceIdsByModel.values()) {
      const ids = [...idSet];
      if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(spec.pgTable)) {
        throw new Error(`Unsafe PostgreSQL table mapping for ${spec.prismaModel}.`);
      }
      await transaction.$queryRaw(Prisma.sql`
        SELECT "id" FROM ${Prisma.raw(`"${spec.pgTable}"`)}
        WHERE "id" IN (${Prisma.join(ids)})
        FOR SHARE
      `);

      const delegate = delegates[spec.prismaModel];
      if (!delegate || typeof delegate.findMany !== 'function') {
        throw new Error(`Prisma delegate missing for ${spec.prismaModel}.`);
      }
      const currentRows = await delegate.findMany({ where: { id: { in: ids } } });
      const currentById = new Map(currentRows.map((row) => [String(row.id || ''), row]));
      for (const id of ids) {
        const expected = expectedDocuments.get(itemKey(spec.firestoreCollection, id));
        const current = currentById.get(id);
        if (!expected || !current || !isFirestoreRecordEqual(
          serializeRecordForFirestore(current, spec),
          expected.data
        )) {
          throw new Error(
            `PostgreSQL source row ${spec.firestoreCollection}/${id} changed since the verified backup; this batch was not written.`
          );
        }
      }
    }

    return db.runTransaction(async (firestoreTransaction) => {
      const snapshots = [];
      for (const action of slice) {
        snapshots.push(await firestoreTransaction.get(
          db.collection(action.collection).doc(action.docId)
        ));
      }

      const pendingUpserts: MigrationBatchItem[] = [];
      const pendingDeletes: ReconciliationAction[] = [];
      for (let index = 0; index < slice.length; index++) {
        const action = slice[index];
        const snapshot = snapshots[index];
        const current = snapshot.data();
        const currentFingerprint = snapshot.exists
          ? fingerprintFirestoreRecord(current)
          : null;

        if (action.kind === 'delete') {
          if (!snapshot.exists) continue;
          if (currentFingerprint !== action.observedFingerprint) {
            throw new Error(
              `Stale Firestore document changed after scan; refusing delete ${action.collection}/${action.docId}.`
            );
          }
          pendingDeletes.push(action);
          continue;
        }

        const sourceItem = sourceItems.get(itemKey(action.collection, action.docId));
        const item = effectiveSourceItems.get(itemKey(action.collection, action.docId));
        if (!sourceItem || !item) {
          throw new Error(`Missing verified source item for ${action.collection}/${action.docId}.`);
        }
        if (snapshot.exists && isFirestoreRecordEqual(current, item.data)) continue;
        if (currentFingerprint !== action.observedFingerprint) {
          throw new Error(
            `Firestore document changed after scan; refusing update ${action.collection}/${action.docId}.`
          );
        }
        if (item.collection === FIRESTORE_COLLECTIONS.uniqueLocks && snapshot.exists) {
          const ownerId = String(item.data.docId || '');
          if (String(current?.docId || '') !== ownerId || current?.collection !== item.data.collection) {
            throw new Error(
              `Unique-lock conflict in ${String(item.data.collection || '')}/${ownerId}; no writes were committed for this batch.`
            );
          }
        }
        pendingUpserts.push(item);
      }

      if (pendingUpserts.length > writeBudgetRemaining) {
        return {
          reads: slice.length,
          writes: 0,
          deletes: 0,
          stoppedForWriteBudget: true,
          stoppedForDeleteBudget: false,
        };
      }
      if (pendingDeletes.length > deleteBudgetRemaining) {
        return {
          reads: slice.length,
          writes: 0,
          deletes: 0,
          stoppedForWriteBudget: false,
          stoppedForDeleteBudget: true,
        };
      }

      for (const item of pendingUpserts) {
        firestoreTransaction.set(db.collection(item.collection).doc(item.docId), item.data);
      }
      for (const action of pendingDeletes) {
        firestoreTransaction.delete(db.collection(action.collection).doc(action.docId));
      }
      return {
        reads: slice.length,
        writes: pendingUpserts.length,
        deletes: pendingDeletes.length,
        stoppedForWriteBudget: false,
        stoppedForDeleteBudget: false,
      };
    });
  }, { isolationLevel: 'ReadCommitted', timeout: 120000 });
};

const applyCandidateCounter = async (
  db: Firestore,
  plan: PersistedReconciliationPlan
): Promise<{ reads: number; writes: number }> => {
  const counterRef = db.collection(FIRESTORE_COLLECTIONS.counters).doc('candidate_code');
  return db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(counterRef);
    const current = snapshot.data();
    const currentFingerprint = snapshot.exists ? fingerprintFirestoreRecord(current) : null;
    const currentFieldsMatch = current !== undefined &&
      Object.entries(plan.counter.expected).every(([key, value]) =>
        isFirestoreRecordEqual({ [key]: current[key] }, { [key]: value })
      );
    if (currentFieldsMatch) return { reads: 1, writes: 0 };
    if (currentFingerprint !== plan.counter.observedFingerprint) {
      throw new Error('Candidate counter changed after the reconciliation scan; refusing to overwrite it.');
    }
    const currentSeq = current?.currentSeq;
    if (
      current &&
      (typeof currentSeq !== 'number' || !Number.isSafeInteger(currentSeq) || currentSeq < 0)
    ) {
      throw new Error('Candidate counter is invalid; refusing to change it.');
    }
    if (Math.max(currentSeq || 0, plan.counter.nextSeq) !== plan.counter.nextSeq) {
      throw new Error('Candidate counter advanced past the reconciliation plan; take a new backup and scan.');
    }
    transaction.set(counterRef, plan.counter.expected, { merge: true });
    return { reads: 1, writes: 1 };
  });
};

const chunkActions = <T>(items: T[], size: number): T[][] => {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
};

const parseBudgetArg = (flag: string, maximum: number): number => {
  const raw = process.argv.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);
  if (raw === undefined) throw new Error(`Required quota guard: ${flag}=<verified-remaining-quota>.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > maximum) {
    throw new Error(`${flag} must be an integer between 0 and ${maximum}.`);
  }
  return value;
};

const parseProductionTrafficReserves = (): {
  reads: number;
  writes: number;
  deletes: number;
} => {
  const reserve = {
    reads: parseBudgetArg('--traffic-read-reserve', FIRESTORE_SPARK_LIMITS.dailyReads),
    writes: parseBudgetArg('--traffic-write-reserve', FIRESTORE_SPARK_LIMITS.dailyWrites),
    deletes: parseBudgetArg('--traffic-delete-reserve', FIRESTORE_SPARK_LIMITS.dailyDeletes),
  };
  for (const key of Object.keys(reserve) as Array<keyof typeof reserve>) {
    if (reserve[key] < FIRESTORE_PRODUCTION_TRAFFIC_RESERVE[key]) {
      throw new Error(
        `--traffic-${key.slice(0, -1)}-reserve must be at least ${FIRESTORE_PRODUCTION_TRAFFIC_RESERVE[key]}.`
      );
    }
  }
  return reserve;
};

const estimateParityReads = (items: MigrationBatchItem[]): number => {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item.collection, (counts.get(item.collection) || 0) + 1);
  const aggregateQueryReads = [
    ...PRISMA_TO_FIRESTORE_MAPPINGS.map((spec) => spec.firestoreCollection),
    FIRESTORE_COLLECTIONS.uniqueLocks,
  ].reduce((sum, collection) => sum + Math.max(1, Math.ceil((counts.get(collection) || 0) / 1000)), 0);
  return items.length + aggregateQueryReads + 1;
};

const recordsByCollection = (items: MigrationBatchItem[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const item of items) counts[item.collection] = (counts[item.collection] || 0) + 1;
  return counts;
};

async function runCli(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const dryRun = process.argv.includes('--dry-run');
  if (apply === dryRun) throw new Error('Specify exactly one of --dry-run or --apply.');
  if (apply && process.env.FIRESTORE_MIGRATION_APPLY !== 'true') {
    throw new Error('--apply also requires FIRESTORE_MIGRATION_APPLY=true.');
  }
  const projectArg = process.argv.find((arg) => arg.startsWith('--project='))?.slice('--project='.length);
  if (projectArg !== TARGET_PROJECT_ID) {
    throw new Error(`Required: --project=${TARGET_PROJECT_ID}.`);
  }
  const backupPath = process.argv.find((arg) => arg.startsWith('--from-backup='))?.slice('--from-backup='.length);
  if (!backupPath) throw new Error('Required: --from-backup=<recent-verified-postgres-backup.json>.');

  const maxBackupAgeHours = parseNumberArg('--max-backup-age-hours', MAX_BACKUP_AGE_HOURS, MAX_BACKUP_AGE_HOURS);
  const chunkSize = parseNumberArg('--chunk-size', MAX_CHUNK_SIZE, MAX_CHUNK_SIZE);
  const readBudget = parseBudgetArg('--read-budget', FIRESTORE_SPARK_LIMITS.dailyReads);
  const writeBudget = parseBudgetArg('--write-budget', FIRESTORE_SPARK_LIMITS.dailyWrites);
  const deleteBudget = parseBudgetArg('--delete-budget', FIRESTORE_SPARK_LIMITS.dailyDeletes);
  const trafficReserve = parseProductionTrafficReserves();
  const resume = process.argv.includes('--resume');
  if (resume && !apply) throw new Error('--resume requires --apply.');
  if (!process.argv.includes('--writes-paused-confirmed')) {
    throw new Error(
      'Confirm the Render write pause and stop external writers with --writes-paused-confirmed before scanning.'
    );
  }

  const backup = verifyRecentPostgresBackup(backupPath, maxBackupAgeHours);
  const planned = analyzeAndPlanMigration(backup.tables, 'backup-file', apply ? 'APPLY' : 'DRY-RUN', {
    backupChecksumSha256: backup.checksum,
    lockTimestamp: backup.createdAt,
  });
  if (planned.summary.integrityWarnings.length) {
    throw new Error(
      `Source integrity checks failed (${planned.summary.integrityWarnings.length} planner warning(s)); reconciliation is blocked.`
    );
  }

  const db = verifyFirebaseTarget();
  const databaseId = firestoreDatabaseId(db);
  const suppliedPlanPath = process.argv.find((arg) => arg.startsWith('--plan-file='))?.slice('--plan-file='.length);
  const planPath = path.resolve(process.cwd(), suppliedPlanPath || defaultPlanPath(databaseId, backup.checksum));
  const sourceItems = new Map(planned.batches.map((item) => [itemKey(item.collection, item.docId), item]));

  if (dryRun) {
    if (fs.existsSync(planPath)) {
      throw new Error(`Reconciliation plan already exists: ${planPath}. Use it for apply or choose a new --plan-file.`);
    }
    const current = await readCurrentState(db, readBudget);
    const reconciliation = buildReconciliationPlan(
      planned.batches,
      current.documents,
      current.counter,
      planned.candidateMaxSeq,
      backup.checksum,
      databaseId,
      backup.createdAt,
      current.counterFingerprint
    );
    if (reconciliation.conflicts.length) {
      console.log(JSON.stringify({
        mode: 'DRY-RUN',
        targetProject: TARGET_PROJECT_ID,
        databaseId,
        scanReads: current.reads,
        conflicts: reconciliation.conflicts,
        planSaved: false,
        writesStarted: false,
      }, null, 2));
      process.exitCode = 1;
      return;
    }

    const planPayload = createPersistedPlan(
      reconciliation,
      planned.batches,
      current.documents,
      current.reads,
      databaseId,
      backup.checksum,
      current.counterFingerprint
    );
    const persistedPlan = saveReconciliationPlan(planPath, planPayload);
    const plannedWrites =
      persistedPlan.actions.filter((action) => action.kind === 'upsert').length +
      (persistedPlan.counter.action === 'skip' ? 0 : 1);
    const plannedDeletes = persistedPlan.actions.filter((action) => action.kind === 'delete').length;
    const applyReadOperations = persistedPlan.actions.length + 1;
    const parityReadOperations = estimateParityReads(planned.batches);
    const readSafetyBuffer = Math.ceil((applyReadOperations + parityReadOperations) * 0.1);
    const totalRequiredReads =
      current.reads +
      applyReadOperations +
      parityReadOperations +
      readSafetyBuffer +
      trafficReserve.reads;
    const fitsBudgets =
      totalRequiredReads <= readBudget &&
      plannedWrites + trafficReserve.writes <= writeBudget &&
      plannedDeletes + trafficReserve.deletes <= deleteBudget;

    console.log(JSON.stringify({
      mode: 'DRY-RUN',
      targetProject: TARGET_PROJECT_ID,
      databaseId,
      backup: {
        createdAt: backup.createdAt,
        ageHours: Number(backup.ageHours.toFixed(2)),
        checksumSha256: backup.checksum,
        integrity: 'verified',
      },
      planFile: planPath,
      planChecksumSha256: persistedPlan.planChecksumSha256,
      plan: {
        inserts: reconciliation.inserts.length,
        updates: reconciliation.updates.length,
        unchanged: reconciliation.skipped.length,
        staleDocumentsToDelete: reconciliation.staleDocuments.length,
        staleByCollection: recordsByCollection(
          reconciliation.staleDocuments.map((item) => ({
            collection: item.collection,
            docId: item.docId,
            data: {},
          }))
        ),
        staleDocumentIds: reconciliation.staleDocuments.map(({ collection, docId, reason }) => ({
          collection,
          id: docId,
          reason,
        })),
        uniqueLocks: {
          inserts: reconciliation.lockInserts.length,
          updates: reconciliation.lockUpdates.length,
          unchanged: reconciliation.lockSkipped.length,
        },
        candidateCounter: {
          action: reconciliation.counter.action,
          previousCurrentSeq: reconciliation.counter.previousSeq,
          nextCurrentSeq: reconciliation.counter.nextSeq,
          fields: reconciliation.counter.expected,
        },
      },
      quotaEstimate: {
        reconciliationScanReads: current.reads,
        applyReadOperations,
        finalParityReadOperations: parityReadOperations,
        applyAndParityRetrySafetyBuffer: readSafetyBuffer,
        productionTrafficReserve: trafficReserve,
        totalReadsRequiredIncludingReserve: totalRequiredReads,
        plannedWrites,
        plannedDeletes,
        providedReadBudget: readBudget,
        providedWriteBudget: writeBudget,
        providedDeleteBudget: deleteBudget,
        fitsBudgets,
        batchSize: chunkSize,
      },
      previousPlanner: planned.summary,
      writesStarted: false,
    }, null, 2));
    if (!fitsBudgets) process.exitCode = 1;
    return;
  }

  if (process.env.FIREBASE_PROJECT_ID !== TARGET_PROJECT_ID) {
    throw new Error('Set FIREBASE_PROJECT_ID to the approved target before applying.');
  }
  const persistedPlan = loadReconciliationPlan(planPath, backup.checksum, databaseId);
  const effectiveSourceItems = applyPlanConflictResolutionToSourceItems(
    persistedPlan,
    sourceItems,
    backup.checksum
  );
  const rawDeleteApproval = process.argv
    .find((arg) => arg.startsWith('--approve-stale-deletes='))
    ?.slice('--approve-stale-deletes='.length);
  const staleDeleteCount = persistedPlan.actions.filter((action) => action.kind === 'delete').length;
  if (
    rawDeleteApproval === undefined ||
    !/^(0|[1-9]\d*)$/.test(rawDeleteApproval) ||
    Number(rawDeleteApproval) !== staleDeleteCount
  ) {
    throw new Error(
      `Review the saved plan and pass --approve-stale-deletes=${staleDeleteCount} exactly to authorize its verified stale-record deletions.`
    );
  }
  const checkpointPath = path.resolve(
    process.cwd(),
    process.argv.find((arg) => arg.startsWith('--checkpoint='))?.slice('--checkpoint='.length) ||
      defaultReconciliationCheckpointPath(
        databaseId,
        backup.checksum,
        persistedPlan.planChecksumSha256
      )
  );
  const actions = persistedPlan.actions.map((action) => {
    if (action.kind === 'upsert' && !sourceItems.has(itemKey(action.collection, action.docId))) {
      throw new Error(`Reconciliation plan upsert is not present in the verified backup: ${action.collection}/${action.docId}.`);
    }
    return action;
  });
  if (
    persistedPlan.counter.expected.backupChecksumSha256 !== backup.checksum ||
    persistedPlan.counter.expected.databaseId !== databaseId ||
    persistedPlan.counter.nextSeq < planned.candidateMaxSeq
  ) {
    throw new Error('Reconciliation counter plan does not match the verified PostgreSQL backup.');
  }
  await verifyLivePostgresSnapshot(backup.checksum);

  const actionChunks = chunkActions(actions, chunkSize);
  const totalBatches = actionChunks.length;
  const totalDocs = actions.length;
  let checkpoint: MigrationCheckpoint;
  if (resume) {
    checkpoint = loadAndValidateCheckpoint(checkpointPath, {
      migrationVersion: planned.summary.migrationVersion,
      backupChecksumSha256: backup.checksum,
      firebaseProjectId: TARGET_PROJECT_ID,
      databaseId,
      chunkSize,
      totalBatches,
      totalDocs,
      reconciliationPlanChecksumSha256: persistedPlan.planChecksumSha256,
    });
  } else {
    if (fs.existsSync(checkpointPath)) {
      const existing = JSON.parse(fs.readFileSync(checkpointPath, 'utf8')) as MigrationCheckpoint;
      if (existing.status === 'IN_PROGRESS') {
        throw new Error(`An in-progress checkpoint exists at ${checkpointPath}; resume the same plan.`);
      }
      if (existing.status === 'COMPLETED') {
        throw new Error(`Reconciliation checkpoint is already complete: ${checkpointPath}. Run final parity verification.`);
      }
    }
    checkpoint = {
      migrationVersion: planned.summary.migrationVersion,
      backupChecksumSha256: backup.checksum,
      firebaseProjectId: TARGET_PROJECT_ID,
      databaseId,
      chunkSize,
      totalBatches,
      totalDocs,
      lastSuccessfulBatch: -1,
      counterWritten: false,
      candidateMaxSeq: planned.candidateMaxSeq,
      status: 'IN_PROGRESS',
      updatedAt: new Date().toISOString(),
      reconciliationPlanChecksumSha256: persistedPlan.planChecksumSha256,
    };
    saveCheckpointAtomic(checkpointPath, checkpoint);
  }

  const nextBatch = checkpoint.lastSuccessfulBatch + 1;
  const remainingActions = actionChunks.slice(nextBatch).flat();
  const requiredReads = remainingActions.length + (checkpoint.counterWritten ? 0 : 1);
  const requiredWrites =
    remainingActions.filter((action) => action.kind === 'upsert').length +
    (!checkpoint.counterWritten && persistedPlan.counter.action !== 'skip' ? 1 : 0);
  const requiredDeletes = remainingActions.filter((action) => action.kind === 'delete').length;
  const parityReadOperations = estimateParityReads(planned.batches);
  const readSafetyBuffer = Math.ceil((requiredReads + parityReadOperations) * 0.1);
  if (
    requiredReads + parityReadOperations + readSafetyBuffer + trafficReserve.reads > readBudget ||
    requiredWrites + trafficReserve.writes > writeBudget ||
    requiredDeletes + trafficReserve.deletes > deleteBudget
  ) {
    throw new Error(
      `Remaining quota cannot cover the checkpointed reconciliation, final parity, retry buffer, and production traffic reserve ` +
      `(reconciliation reads=${requiredReads}, parity reads=${parityReadOperations}, read safety buffer=${readSafetyBuffer}, ` +
      `read reserve=${trafficReserve.reads}, writes=${requiredWrites}+${trafficReserve.writes}, ` +
      `deletes=${requiredDeletes}+${trafficReserve.deletes}); no new batch was started.`
    );
  }

  let reads = 0;
  let writes = 0;
  let deletes = 0;
  let stoppedForQuota = false;
  for (let batchIndex = nextBatch; batchIndex < totalBatches; batchIndex++) {
    const result = await applyReconciliationBatch(
      db,
      actionChunks[batchIndex],
      sourceItems,
      effectiveSourceItems,
      writeBudget - writes,
      deleteBudget - deletes
    );
    reads += result.reads;
    if (result.stoppedForWriteBudget || result.stoppedForDeleteBudget) {
      stoppedForQuota = true;
      break;
    }
    writes += result.writes;
    deletes += result.deletes;
    checkpoint = {
      ...checkpoint,
      lastSuccessfulBatch: batchIndex,
      updatedAt: new Date().toISOString(),
    };
    saveCheckpointAtomic(checkpointPath, checkpoint);
  }

  if (!stoppedForQuota && checkpoint.lastSuccessfulBatch + 1 === totalBatches && !checkpoint.counterWritten) {
    if (reads >= readBudget) {
      stoppedForQuota = true;
    } else {
      const counterResult = await applyCandidateCounter(db, persistedPlan);
      reads += counterResult.reads;
      writes += counterResult.writes;
      checkpoint = {
        ...checkpoint,
        counterWritten: true,
        status: 'COMPLETED',
        updatedAt: new Date().toISOString(),
      };
      saveCheckpointAtomic(checkpointPath, checkpoint);
    }
  }

  console.log(JSON.stringify({
    mode: 'APPLY',
    status: stoppedForQuota ? 'IN_PROGRESS' : checkpoint.status,
    planFile: planPath,
    checkpointPath,
    completedBatches: checkpoint.lastSuccessfulBatch + 1,
    totalBatches,
    firestoreReads: reads,
    firestoreWrites: writes,
    firestoreDeletes: deletes,
    stoppedForQuota,
  }, null, 2));
  if (stoppedForQuota) process.exitCode = 1;
}

export const firestoreDatabaseId = (db: Firestore): string =>
  String((db as unknown as { databaseId?: string }).databaseId || '(default)');

if (require.main === module) {
  void runCli()
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : 'Unknown reconciliation error.';
      console.error(`Reconciliation failed: ${message}`);
      process.exitCode = 1;
    })
    .finally(async () => {
      await prisma.$disconnect().catch(() => undefined);
    });
}
