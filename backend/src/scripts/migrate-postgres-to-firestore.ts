import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import { type Firestore } from 'firebase-admin/firestore';
import { prisma } from '../prisma/client';
import { getFirebaseStatus, initializeFirebase, requireFirestoreDb } from '../config/firebase';
import {
  PRISMA_TO_FIRESTORE_MAPPINGS,
  FIRESTORE_COLLECTIONS,
  FIRESTORE_SPARK_LIMITS,
  serializeRecordForFirestore,
  buildUniqueLockKeys,
  estimateFirestoreDocBytes,
  type CollectionMappingSpec,
} from '../migration/firestoreSchema';
import type { PostgresBackupManifest } from './backup-postgres';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export const MIGRATION_VERSION = '2026-12-06.v1';
export const DEFAULT_FIRESTORE_DATABASE_ID = '(default)';
export const DEFAULT_CHUNK_SIZE = 400;

export interface MigrationDryRunSummary {
  mode: 'DRY-RUN' | 'APPLY';
  source: 'postgresql' | 'backup-file';
  migrationVersion: string;
  backupChecksumSha256: string | null;
  modelsChecked: number;
  totalDataDocs: number;
  totalUniqueLockDocs: number;
  totalEstimatedWrites: number;
  totalEstimatedBytes: number;
  maxSingleDocBytes: number;
  maxSingleDocModel: string | null;
  sparkQuotaAssessment: {
    storagePercentOf1GiB: number;
    fitsSparkStorage1GiB: boolean;
    backfillWriteDaysAt20kPerDay: number;
    fitsSingleDaySpark20kWrites: boolean;
    maxDocUnder1MiB: boolean;
  };
  integrityWarnings: string[];
  modelBreakdown: Record<
    string,
    {
      collection: string;
      rows: number;
      uniqueLocks: number;
      estimatedBytes: number;
    }
  >;
}

export interface MigrationBatchItem {
  collection: string;
  docId: string;
  data: Record<string, any>;
}

export interface MigrationCheckpoint {
  migrationVersion: string;
  backupChecksumSha256: string;
  firebaseProjectId: string;
  databaseId: string;
  chunkSize: number;
  totalBatches: number;
  totalDocs: number;
  lastSuccessfulBatch: number;
  counterWritten: boolean;
  candidateMaxSeq: number;
  status: 'IN_PROGRESS' | 'COMPLETED';
  updatedAt: string;
  reconciliationPlanChecksumSha256?: string;
  supersedesReconciliationPlanChecksumSha256?: string;
}

export interface BackfillExecutionResult {
  mode: 'DRY-RUN' | 'APPLY';
  resumed: boolean;
  checkpointPath: string | null;
  checkpoint: MigrationCheckpoint | null;
  committedBatches: number;
  committedDocs: number;
  recoveredCommittedBatches: number;
  verifiedDocsDuringResume: number;
  skippedAlreadyCheckpointedBatches: number;
  counterVerifiedWithoutRewrite: boolean;
  summary: MigrationDryRunSummary;
}

export interface BackfillOptions {
  apply?: boolean;
  applyAllowed?: boolean;
  resume?: boolean;
  fresh?: boolean;
  fromBackupPath?: string | null;
  checkpointPath?: string | null;
  chunkSize?: number;
  databaseId?: string;
  projectIdOverride?: string;
  dbOverride?: Firestore;
  // Test-only crash simulation hooks (active in test/emulator verification)
  onAfterBatchCommitBeforeCheckpoint?: (batchIndex: number) => Promise<void> | void;
  onAfterBatchCheckpoint?: (batchIndex: number) => Promise<void> | void;
  onAfterCounterWriteBeforeCheckpoint?: () => Promise<void> | void;
}

const parseArg = (flag: string): string | null => {
  const match = process.argv.find((arg) => arg.startsWith(`${flag}=`));
  return match ? match.slice(flag.length + 1) : null;
};

/**
 * Computes and validates the canonical backup manifest SHA-256 checksum cleanly.
 */
export const verifyBackupManifest = (
  backupPath: string
): {
  resolvedPath: string;
  manifest: PostgresBackupManifest;
  computedChecksumSha256: string;
} => {
  const resolvedPath = path.resolve(process.cwd(), backupPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Backup file not found: ${resolvedPath}`);
  }

  const raw = fs.readFileSync(resolvedPath, 'utf8');
  const manifest = JSON.parse(raw) as PostgresBackupManifest;
  if (!manifest?.tables || typeof manifest.tables !== 'object' || !manifest.tableCounts) {
    throw new Error('Invalid backup manifest: missing "tables" or "tableCounts".');
  }
  if (!manifest.checksumSha256 || typeof manifest.checksumSha256 !== 'string') {
    throw new Error('Invalid backup manifest: missing "checksumSha256".');
  }

  const computedChecksumSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify({ tableCounts: manifest.tableCounts, tables: manifest.tables }))
    .digest('hex');

  if (computedChecksumSha256 !== manifest.checksumSha256) {
    throw new Error(
      `Backup integrity check failed: checksum mismatch (expected ${manifest.checksumSha256}, computed ${computedChecksumSha256}).`
    );
  }

  const summedRows = Object.values(manifest.tableCounts).reduce((sum, n) => sum + Number(n || 0), 0);
  if (typeof manifest.totalRows === 'number' && summedRows !== manifest.totalRows) {
    throw new Error(
      `Backup integrity check failed: totalRows (${manifest.totalRows}) !== summed tableCounts (${summedRows}).`
    );
  }

  return { resolvedPath, manifest, computedChecksumSha256 };
};

const extractSortTimestamp = (row: Record<string, any>): string => {
  const raw =
    row.createdAt ??
    row.appliedAt ??
    row.submittedAt ??
    row.changedAt ??
    row.scheduledAt ??
    row.billingDate ??
    row.requestedAt ??
    '';
  if (!raw) return '';
  if (raw instanceof Date) return Number.isNaN(raw.getTime()) ? '' : raw.toISOString();
  const parsed = new Date(String(raw));
  return Number.isNaN(parsed.getTime()) ? String(raw) : parsed.toISOString();
};

const sortRowsDeterministically = (rows: Array<Record<string, any>>): Array<Record<string, any>> =>
  rows.slice().sort((a, b) => {
    const tA = extractSortTimestamp(a);
    const tB = extractSortTimestamp(b);
    if (tA !== tB) return tA < tB ? -1 : 1;
    const idA = String(a?.id || '');
    const idB = String(b?.id || '');
    return idA < idB ? -1 : idA > idB ? 1 : 0;
  });

const loadSourceTables = async (
  fromBackupPath: string | null
): Promise<{
  source: 'postgresql' | 'backup-file';
  tables: Record<string, Array<Record<string, any>>>;
  backupChecksumSha256: string | null;
  lockTimestamp: string;
}> => {
  if (fromBackupPath) {
    const { manifest, computedChecksumSha256 } = verifyBackupManifest(fromBackupPath);
    return {
      source: 'backup-file',
      tables: manifest.tables,
      backupChecksumSha256: computedChecksumSha256,
      lockTimestamp: manifest.createdAt || '1970-01-01T00:00:00.000Z',
    };
  }

  const tables: Record<string, Array<Record<string, any>>> = {};
  for (const spec of PRISMA_TO_FIRESTORE_MAPPINGS) {
    const delegate = (prisma as any)[spec.prismaModel];
    if (!delegate || typeof delegate.findMany !== 'function') {
      throw new Error(`Prisma delegate missing for model: ${spec.prismaModel}`);
    }
    tables[spec.prismaModel] = await delegate.findMany();
  }

  const tableCounts = Object.fromEntries(
    Object.entries(tables).map(([k, arr]) => [k, Array.isArray(arr) ? arr.length : 0])
  );
  const checksum = crypto
    .createHash('sha256')
    .update(JSON.stringify({ tableCounts, tables }))
    .digest('hex');

  return {
    source: 'postgresql',
    tables,
    backupChecksumSha256: checksum,
    lockTimestamp: new Date().toISOString(),
  };
};

export const analyzeAndPlanMigration = (
  tables: Record<string, Array<Record<string, any>>>,
  source: 'postgresql' | 'backup-file',
  mode: 'DRY-RUN' | 'APPLY',
  options?: {
    backupChecksumSha256?: string | null;
    lockTimestamp?: string;
  }
): {
  summary: MigrationDryRunSummary;
  batches: MigrationBatchItem[];
  candidateMaxSeq: number;
} => {
  const lockTimestamp = options?.lockTimestamp || '1970-01-01T00:00:00.000Z';
  const modelBreakdown: MigrationDryRunSummary['modelBreakdown'] = {};
  const batches: MigrationBatchItem[] = [];
  const seenLockIds = new Set<string>();
  const integrityWarnings: string[] = [];

  let totalDataDocs = 0;
  let totalUniqueLockDocs = 0;
  let totalEstimatedBytes = 0;
  let maxSingleDocBytes = 0;
  let maxSingleDocModel: string | null = null;
  let candidateMaxSeq = 0;

  const idSets: Record<string, Set<string>> = {};

  for (const spec of PRISMA_TO_FIRESTORE_MAPPINGS) {
    const unsortedRows = Array.isArray(tables[spec.prismaModel]) ? tables[spec.prismaModel] : [];
    const rawRows = sortRowsDeterministically(unsortedRows);
    const currentIdSet = new Set<string>();
    let modelBytes = 0;
    let modelLocks = 0;

    for (const row of rawRows) {
      const docId = String(row.id || '');
      if (!docId) {
        integrityWarnings.push(`${spec.prismaModel}: found row without "id"`);
        continue;
      }
      currentIdSet.add(docId);

      const serialized = serializeRecordForFirestore(row, spec);
      const docBytes = estimateFirestoreDocBytes(serialized);
      modelBytes += docBytes;
      totalEstimatedBytes += docBytes;

      if (docBytes > maxSingleDocBytes) {
        maxSingleDocBytes = docBytes;
        maxSingleDocModel = `${spec.prismaModel}:${docId}`;
      }

      if (spec.prismaModel === 'candidate' && typeof row.candidateCode === 'string') {
        const match = row.candidateCode.match(/^OE-CAND-(\d+)$/i);
        if (match) {
          const n = parseInt(match[1], 10);
          if (Number.isFinite(n) && n > candidateMaxSeq) candidateMaxSeq = n;
        }
      }

      batches.push({
        collection: spec.firestoreCollection,
        docId,
        data: serialized,
      });

      const locks = buildUniqueLockKeys(serialized, spec);
      for (const lock of locks) {
        if (seenLockIds.has(lock.lockId)) {
          integrityWarnings.push(
            `Duplicate unique lock key detected: ${lock.lockId} (existing vs docId=${docId})`
          );
          continue;
        }
        seenLockIds.add(lock.lockId);
        modelLocks++;
        const lockDoc = {
          collection: lock.collection,
          docId: lock.docId,
          field: lock.field,
          value: lock.value,
          updatedAt: serialized.updatedAt || serialized.createdAt || lockTimestamp,
        };
        const lockBytes = estimateFirestoreDocBytes(lockDoc);
        modelBytes += lockBytes;
        totalEstimatedBytes += lockBytes;
        batches.push({
          collection: FIRESTORE_COLLECTIONS.uniqueLocks,
          docId: lock.lockId,
          data: lockDoc,
        });
      }
    }

    idSets[spec.prismaModel] = currentIdSet;
    totalDataDocs += rawRows.length;
    totalUniqueLockDocs += modelLocks;
    modelBreakdown[spec.prismaModel] = {
      collection: spec.firestoreCollection,
      rows: rawRows.length,
      uniqueLocks: modelLocks,
      estimatedBytes: modelBytes,
    };
  }

  // Referential integrity validation across critical ATS entities
  const jobIds = idSets.job || new Set<string>();
  const candidateIds = idSets.candidate || new Set<string>();
  const assessmentIds = idSets.assessment || new Set<string>();
  const applicationIds = idSets.application || new Set<string>();

  for (const app of tables.application || []) {
    if (app.jobId && !jobIds.has(String(app.jobId))) {
      integrityWarnings.push(`Orphan application ${app.id}: missing jobId ${app.jobId}`);
    }
    if (app.candidateId && !candidateIds.has(String(app.candidateId))) {
      integrityWarnings.push(`Orphan application ${app.id}: missing candidateId ${app.candidateId}`);
    }
  }
  for (const attempt of tables.assessmentAttempt || []) {
    if (attempt.assessmentId && !assessmentIds.has(String(attempt.assessmentId))) {
      integrityWarnings.push(`Orphan assessmentAttempt ${attempt.id}: missing assessmentId ${attempt.assessmentId}`);
    }
    if (attempt.candidateId && !candidateIds.has(String(attempt.candidateId))) {
      integrityWarnings.push(`Orphan assessmentAttempt ${attempt.id}: missing candidateId ${attempt.candidateId}`);
    }
  }
  for (const interview of tables.interview || []) {
    if (interview.applicationId && !applicationIds.has(String(interview.applicationId))) {
      integrityWarnings.push(`Orphan interview ${interview.id}: missing applicationId ${interview.applicationId}`);
    }
  }

  const counterWrites = 1; // _counters/candidate_code
  const totalEstimatedWrites = totalDataDocs + totalUniqueLockDocs + counterWrites;
  const storagePercentOf1GiB = Number(
    ((totalEstimatedBytes / FIRESTORE_SPARK_LIMITS.storageBytes) * 100).toFixed(4)
  );
  const backfillWriteDaysAt20kPerDay = Math.max(
    1,
    Math.ceil(totalEstimatedWrites / FIRESTORE_SPARK_LIMITS.dailyWrites)
  );

  return {
    summary: {
      mode,
      source,
      migrationVersion: MIGRATION_VERSION,
      backupChecksumSha256: options?.backupChecksumSha256 ?? null,
      modelsChecked: PRISMA_TO_FIRESTORE_MAPPINGS.length,
      totalDataDocs,
      totalUniqueLockDocs,
      totalEstimatedWrites,
      totalEstimatedBytes,
      maxSingleDocBytes,
      maxSingleDocModel,
      sparkQuotaAssessment: {
        storagePercentOf1GiB,
        fitsSparkStorage1GiB: totalEstimatedBytes < FIRESTORE_SPARK_LIMITS.storageBytes,
        backfillWriteDaysAt20kPerDay,
        fitsSingleDaySpark20kWrites: totalEstimatedWrites <= FIRESTORE_SPARK_LIMITS.dailyWrites,
        maxDocUnder1MiB: maxSingleDocBytes < FIRESTORE_SPARK_LIMITS.maxDocumentBytes,
      },
      integrityWarnings,
      modelBreakdown,
    },
    batches,
    candidateMaxSeq,
  };
};

const normalizeFirestoreValue = (value: unknown): unknown => {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === 'object' && value !== null && 'toDate' in value && typeof (value as any).toDate === 'function') {
    const d = (value as any).toDate() as Date;
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeFirestoreValue(item));
  }
  if (typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const normalized = normalizeFirestoreValue((value as Record<string, unknown>)[key]);
      if (normalized !== undefined) {
        sorted[key] = normalized;
      }
    }
    return sorted;
  }
  return value;
};

export const fingerprintFirestoreRecord = (
  record: Record<string, any> | undefined
): string | null => {
  if (record === undefined) return null;
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(normalizeFirestoreValue(record)))
    .digest('hex');
};

/**
 * Verifies deep structural and value equality between an existing Firestore document
 * and the expected serialized record. Document existence alone is never sufficient.
 */
export const isFirestoreRecordEqual = (
  actualData: Record<string, any> | undefined,
  expectedData: Record<string, any>
): boolean => {
  if (!actualData || typeof actualData !== 'object') return false;
  const normActual = normalizeFirestoreValue(actualData);
  const normExpected = normalizeFirestoreValue(expectedData);
  return JSON.stringify(normActual) === JSON.stringify(normExpected);
};

export const buildDefaultCheckpointPath = (
  projectId: string,
  databaseId: string,
  backupChecksumSha256: string
): string => {
  const safeProj = projectId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const safeDb = databaseId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const shortHash = backupChecksumSha256.slice(0, 12);
  return path.resolve(
    process.cwd(),
    'backups',
    `migration-checkpoint-${safeProj}-${safeDb}-${shortHash}.json`
  );
};

export const saveCheckpointAtomic = (checkpointPath: string, checkpoint: MigrationCheckpoint): void => {
  const dir = path.dirname(checkpointPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = `${checkpointPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(checkpoint, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, checkpointPath);
};

export const loadAndValidateCheckpoint = (
  checkpointPath: string,
  expected: {
    migrationVersion: string;
    backupChecksumSha256: string;
    firebaseProjectId: string;
    databaseId: string;
    chunkSize: number;
    totalBatches: number;
    totalDocs: number;
    reconciliationPlanChecksumSha256?: string;
  }
): MigrationCheckpoint => {
  if (!fs.existsSync(checkpointPath)) {
    throw new Error(`Resume requested, but checkpoint file was not found: ${checkpointPath}`);
  }

  const parsed = JSON.parse(fs.readFileSync(checkpointPath, 'utf8')) as MigrationCheckpoint;
  if (parsed.migrationVersion !== expected.migrationVersion) {
    throw new Error(
      `Checkpoint migrationVersion mismatch: found "${parsed.migrationVersion}", expected "${expected.migrationVersion}".`
    );
  }
  if (parsed.backupChecksumSha256 !== expected.backupChecksumSha256) {
    throw new Error(
      `Checkpoint backup checksum mismatch: found "${parsed.backupChecksumSha256}", expected "${expected.backupChecksumSha256}".`
    );
  }
  if (parsed.firebaseProjectId !== expected.firebaseProjectId) {
    throw new Error(
      `Checkpoint Firebase project mismatch: found "${parsed.firebaseProjectId}", expected "${expected.firebaseProjectId}".`
    );
  }
  if (parsed.databaseId !== expected.databaseId) {
    throw new Error(
      `Checkpoint Firestore database mismatch: found "${parsed.databaseId}", expected "${expected.databaseId}".`
    );
  }
  if (
    parsed.chunkSize !== expected.chunkSize ||
    parsed.totalBatches !== expected.totalBatches ||
    parsed.totalDocs !== expected.totalDocs
  ) {
    throw new Error(
      `Checkpoint batch geometry mismatch: found chunk=${parsed.chunkSize}, batches=${parsed.totalBatches}, docs=${parsed.totalDocs}; expected chunk=${expected.chunkSize}, batches=${expected.totalBatches}, docs=${expected.totalDocs}.`
    );
  }
  if (
    expected.reconciliationPlanChecksumSha256 &&
    parsed.reconciliationPlanChecksumSha256 !== expected.reconciliationPlanChecksumSha256
  ) {
    throw new Error('Checkpoint reconciliation-plan checksum mismatch.');
  }

  return parsed;
};

/**
 * Fetches every document in a batch via db.getAll and checks deep data equality.
 * Returns verified=true only when every document exists AND matches expected contents.
 */
export const verifyBatchDataInFirestore = async (
  db: Firestore,
  slice: MigrationBatchItem[]
): Promise<{
  verified: boolean;
  missingCount: number;
  mismatchCount: number;
}> => {
  if (slice.length === 0) {
    return { verified: true, missingCount: 0, mismatchCount: 0 };
  }

  const refs = slice.map((item) => db.collection(item.collection).doc(item.docId));
  const snaps = await db.getAll(...refs);

  let missingCount = 0;
  let mismatchCount = 0;

  for (let i = 0; i < slice.length; i++) {
    const snap = snaps[i];
    if (!snap.exists) {
      missingCount++;
      continue;
    }
    if (!isFirestoreRecordEqual(snap.data(), slice[i].data)) {
      mismatchCount++;
    }
  }

  return {
    verified: missingCount === 0 && mismatchCount === 0,
    missingCount,
    mismatchCount,
  };
};

export const chunkBatches = (
  batches: MigrationBatchItem[],
  chunkSize: number
): MigrationBatchItem[][] => {
  const chunks: MigrationBatchItem[][] = [];
  for (let i = 0; i < batches.length; i += chunkSize) {
    chunks.push(batches.slice(i, i + chunkSize));
  }
  return chunks;
};

export async function runPostgresToFirestoreMigration(
  options: BackfillOptions = {}
): Promise<BackfillExecutionResult> {
  const applyFlag = Boolean(options.apply);
  const applyAllowed = Boolean(options.applyAllowed);
  const resumeFlag = Boolean(options.resume);
  const freshFlag = Boolean(options.fresh);
  const fromBackupPath = options.fromBackupPath ?? null;
  const chunkSize = options.chunkSize ?? DEFAULT_CHUNK_SIZE;
  const databaseId = options.databaseId || DEFAULT_FIRESTORE_DATABASE_ID;
  const isApplyMode = applyFlag && applyAllowed;

  if (chunkSize < 1 || chunkSize > FIRESTORE_SPARK_LIMITS.maxBatchWrites) {
    throw new Error(`Invalid chunkSize=${chunkSize}; must be between 1 and ${FIRESTORE_SPARK_LIMITS.maxBatchWrites}.`);
  }

  if (applyFlag && !applyAllowed) {
    throw new Error(
      'Safety Gate Triggered: --apply also requires FIRESTORE_MIGRATION_APPLY=true to write to Firestore.'
    );
  }

  if (resumeFlag && !fromBackupPath) {
    throw new Error(
      'Safety Gate Triggered: --resume requires --from-backup=<verified-backup.json> to bind checkpoint checksums deterministically.'
    );
  }

  if (resumeFlag && freshFlag) {
    throw new Error('Invalid flags: --resume and --fresh cannot be combined.');
  }

  const { source, tables, backupChecksumSha256, lockTimestamp } = await loadSourceTables(fromBackupPath);
  const { summary, batches, candidateMaxSeq } = analyzeAndPlanMigration(
    tables,
    source,
    isApplyMode ? 'APPLY' : 'DRY-RUN',
    {
      backupChecksumSha256,
      lockTimestamp,
    }
  );

  if (!isApplyMode) {
    return {
      mode: 'DRY-RUN',
      resumed: false,
      checkpointPath: null,
      checkpoint: null,
      committedBatches: 0,
      committedDocs: 0,
      recoveredCommittedBatches: 0,
      verifiedDocsDuringResume: 0,
      skippedAlreadyCheckpointedBatches: 0,
      counterVerifiedWithoutRewrite: false,
      summary,
    };
  }

  if (options.projectIdOverride && !process.env.FIREBASE_PROJECT_ID) {
    process.env.FIREBASE_PROJECT_ID = options.projectIdOverride;
  }

  let db: Firestore;
  if (options.dbOverride) {
    db = options.dbOverride;
  } else {
    initializeFirebase({ projectId: options.projectIdOverride });
    db = requireFirestoreDb();
  }

  const firebaseProjectId =
    options.projectIdOverride ||
    getFirebaseStatus().projectId ||
    process.env.FIREBASE_PROJECT_ID ||
    'unknown';

  if (!backupChecksumSha256) {
    throw new Error('Backup checksum could not be resolved for checkpoint binding.');
  }

  const resolvedDatabaseId = (db as any).databaseId || databaseId;
  const chunks = chunkBatches(batches, chunkSize);
  const totalBatches = chunks.length;
  const totalDocs = batches.length;

  const checkpointPath = path.resolve(
    process.cwd(),
    options.checkpointPath ||
      buildDefaultCheckpointPath(firebaseProjectId, resolvedDatabaseId, backupChecksumSha256)
  );

  let checkpoint: MigrationCheckpoint;
  if (resumeFlag) {
    checkpoint = loadAndValidateCheckpoint(checkpointPath, {
      migrationVersion: MIGRATION_VERSION,
      backupChecksumSha256,
      firebaseProjectId,
      databaseId: resolvedDatabaseId,
      chunkSize,
      totalBatches,
      totalDocs,
    });
  } else {
    if (fs.existsSync(checkpointPath) && !freshFlag) {
      const existing = JSON.parse(fs.readFileSync(checkpointPath, 'utf8')) as MigrationCheckpoint;
      if (existing.status === 'IN_PROGRESS') {
        throw new Error(
          `Existing IN_PROGRESS checkpoint found at ${checkpointPath} (lastSuccessfulBatch=${existing.lastSuccessfulBatch}). Re-run with --resume or pass --fresh to start over.`
        );
      }
    }

    checkpoint = {
      migrationVersion: MIGRATION_VERSION,
      backupChecksumSha256,
      firebaseProjectId,
      databaseId: resolvedDatabaseId,
      chunkSize,
      totalBatches,
      totalDocs,
      lastSuccessfulBatch: -1,
      counterWritten: false,
      candidateMaxSeq,
      status: 'IN_PROGRESS',
      updatedAt: new Date().toISOString(),
    };
    saveCheckpointAtomic(checkpointPath, checkpoint);
  }

  let committedBatches = 0;
  let committedDocs = 0;
  let recoveredCommittedBatches = 0;
  let verifiedDocsDuringResume = 0;
  const skippedAlreadyCheckpointedBatches = Math.max(0, checkpoint.lastSuccessfulBatch + 1);
  let nextBatchIndex = checkpoint.lastSuccessfulBatch + 1;

  // Phase A (on --resume): inspect uncheckpointed boundary batch(es) by verifying full document data
  if (resumeFlag && nextBatchIndex < totalBatches) {
    while (nextBatchIndex < totalBatches) {
      const slice = chunks[nextBatchIndex];
      verifiedDocsDuringResume += slice.length;
      const check = await verifyBatchDataInFirestore(db, slice);
      if (!check.verified) {
        console.log(
          `[RESUME CHECK] Batch ${nextBatchIndex + 1}/${totalBatches} requires write (missing=${check.missingCount}, mismatch=${check.mismatchCount}).`
        );
        break;
      }

      recoveredCommittedBatches++;
      checkpoint = {
        ...checkpoint,
        lastSuccessfulBatch: nextBatchIndex,
        updatedAt: new Date().toISOString(),
      };
      saveCheckpointAtomic(checkpointPath, checkpoint);
      console.log(
        `[RESUME VERIFIED] Batch ${nextBatchIndex + 1}/${totalBatches} already committed with matching data; checkpoint advanced without re-writing.`
      );
      nextBatchIndex++;
    }
  }

  // Phase B: commit remaining unverified/unwritten batches cleanly and save checkpoint atomically per batch
  for (let batchIdx = nextBatchIndex; batchIdx < totalBatches; batchIdx++) {
    const slice = chunks[batchIdx];
    const batch = db.batch();
    for (const item of slice) {
      const ref = db.collection(item.collection).doc(item.docId);
      batch.set(ref, item.data);
    }
    await batch.commit();

    if (options.onAfterBatchCommitBeforeCheckpoint) {
      await options.onAfterBatchCommitBeforeCheckpoint(batchIdx);
    }

    checkpoint = {
      ...checkpoint,
      lastSuccessfulBatch: batchIdx,
      updatedAt: new Date().toISOString(),
    };
    saveCheckpointAtomic(checkpointPath, checkpoint);

    committedBatches++;
    committedDocs += slice.length;
    console.log(
      `✅ Batch ${batchIdx + 1}/${totalBatches} committed & checkpointed (${committedDocs}/${totalDocs} docs in this run)`
    );

    if (options.onAfterBatchCheckpoint) {
      await options.onAfterBatchCheckpoint(batchIdx);
    }
  }

  // Phase C: verify or write final _counters/candidate_code atomically
  const counterRef = db.collection(FIRESTORE_COLLECTIONS.counters).doc('candidate_code');
  const expectedCounterDoc = {
    currentSeq: candidateMaxSeq,
    prefix: 'OE-CAND-',
    backupChecksumSha256,
    migrationVersion: MIGRATION_VERSION,
    databaseId: resolvedDatabaseId,
    updatedAt: lockTimestamp,
  };

  let counterVerifiedWithoutRewrite = false;
  if (!checkpoint.counterWritten) {
    const existingCounterSnap = await counterRef.get();
    if (
      existingCounterSnap.exists &&
      isFirestoreRecordEqual(existingCounterSnap.data(), expectedCounterDoc)
    ) {
      counterVerifiedWithoutRewrite = true;
    } else {
      await counterRef.set(expectedCounterDoc);
      if (options.onAfterCounterWriteBeforeCheckpoint) {
        await options.onAfterCounterWriteBeforeCheckpoint();
      }
    }

    checkpoint = {
      ...checkpoint,
      counterWritten: true,
      status: 'COMPLETED',
      updatedAt: new Date().toISOString(),
    };
    saveCheckpointAtomic(checkpointPath, checkpoint);
  } else if (checkpoint.status !== 'COMPLETED') {
    checkpoint = {
      ...checkpoint,
      status: 'COMPLETED',
      updatedAt: new Date().toISOString(),
    };
    saveCheckpointAtomic(checkpointPath, checkpoint);
  }

  return {
    mode: 'APPLY',
    resumed: resumeFlag,
    checkpointPath,
    checkpoint,
    committedBatches,
    committedDocs,
    recoveredCommittedBatches,
    verifiedDocsDuringResume,
    skippedAlreadyCheckpointedBatches,
    counterVerifiedWithoutRewrite,
    summary,
  };
}

async function runCli() {
  const applyFlag = process.argv.includes('--apply');
  const applyAllowed = process.env.FIRESTORE_MIGRATION_APPLY === 'true';
  const resumeFlag = process.argv.includes('--resume');
  const freshFlag = process.argv.includes('--fresh');
  const fromBackupPath = parseArg('--from-backup');
  const checkpointPath = parseArg('--checkpoint');
  const chunkSizeArg = parseArg('--chunk-size');
  const chunkSize = chunkSizeArg ? parseInt(chunkSizeArg, 10) : DEFAULT_CHUNK_SIZE;

  const isApplyMode = applyFlag && applyAllowed;
  console.log('\n==============================================================');
  console.log(
    `🚀 POSTGRES -> FIRESTORE MIGRATION (${isApplyMode ? (resumeFlag ? 'APPLY + RESUME MODE' : 'APPLY MODE') : 'DRY-RUN ONLY'})`
  );
  console.log('==============================================================\n');

  try {
    const result = await runPostgresToFirestoreMigration({
      apply: applyFlag,
      applyAllowed,
      resume: resumeFlag,
      fresh: freshFlag,
      fromBackupPath,
      checkpointPath,
      chunkSize,
    });

    if (result.mode === 'DRY-RUN') {
      console.log('📊 DRY-RUN SUMMARY (ZERO WRITES PERFORMED TO FIRESTORE OR POSTGRESQL):');
      console.log(JSON.stringify(result.summary, null, 2));
      return;
    }

    console.log('\n🎉 FIRESTORE BACKFILL COMPLETED SAFELY!');
    console.log(
      JSON.stringify(
        {
          resumed: result.resumed,
          checkpointPath: result.checkpointPath,
          status: result.checkpoint?.status,
          lastSuccessfulBatch: result.checkpoint?.lastSuccessfulBatch,
          totalBatches: result.checkpoint?.totalBatches,
          counterWritten: result.checkpoint?.counterWritten,
          committedBatches: result.committedBatches,
          committedDocs: result.committedDocs,
          recoveredCommittedBatches: result.recoveredCommittedBatches,
          verifiedDocsDuringResume: result.verifiedDocsDuringResume,
          skippedAlreadyCheckpointedBatches: result.skippedAlreadyCheckpointedBatches,
          counterVerifiedWithoutRewrite: result.counterVerifiedWithoutRewrite,
        },
        null,
        2
      )
    );
  } catch (err: any) {
    console.error('❌ Migration execution error:', err?.message || err);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) {
  void runCli();
}
