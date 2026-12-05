import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import { prisma } from '../prisma/client';
import { requireFirestoreDb } from '../config/firebase';
import {
  PRISMA_TO_FIRESTORE_MAPPINGS,
  FIRESTORE_COLLECTIONS,
  FIRESTORE_SPARK_LIMITS,
  serializeRecordForFirestore,
  buildUniqueLockKeys,
  estimateFirestoreDocBytes,
} from '../migration/firestoreSchema';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

export interface MigrationDryRunSummary {
  mode: 'DRY-RUN' | 'APPLY';
  source: 'postgresql' | 'backup-file';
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

const parseArg = (flag: string): string | null => {
  const match = process.argv.find((arg) => arg.startsWith(`${flag}=`));
  return match ? match.slice(flag.length + 1) : null;
};

const loadSourceTables = async (
  fromBackupPath: string | null
): Promise<{
  source: 'postgresql' | 'backup-file';
  tables: Record<string, Array<Record<string, any>>>;
}> => {
  if (fromBackupPath) {
    const resolved = path.resolve(process.cwd(), fromBackupPath);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Backup file not found: ${resolved}`);
    }
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (!parsed?.tables || typeof parsed.tables !== 'object') {
      throw new Error('Invalid backup JSON: missing "tables" map.');
    }
    return { source: 'backup-file', tables: parsed.tables };
  }

  const tables: Record<string, Array<Record<string, any>>> = {};
  for (const spec of PRISMA_TO_FIRESTORE_MAPPINGS) {
    const delegate = (prisma as any)[spec.prismaModel];
    if (!delegate || typeof delegate.findMany !== 'function') {
      throw new Error(`Prisma delegate missing for model: ${spec.prismaModel}`);
    }
    tables[spec.prismaModel] = await delegate.findMany();
  }
  return { source: 'postgresql', tables };
};

export const analyzeAndPlanMigration = (
  tables: Record<string, Array<Record<string, any>>>,
  source: 'postgresql' | 'backup-file',
  mode: 'DRY-RUN' | 'APPLY'
): {
  summary: MigrationDryRunSummary;
  batches: Array<{ collection: string; docId: string; data: Record<string, any> }>;
  candidateMaxSeq: number;
} => {
  const modelBreakdown: MigrationDryRunSummary['modelBreakdown'] = {};
  const batches: Array<{ collection: string; docId: string; data: Record<string, any> }> = [];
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
    const rawRows = Array.isArray(tables[spec.prismaModel]) ? tables[spec.prismaModel] : [];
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
          updatedAt: new Date().toISOString(),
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

async function run() {
  const applyFlag = process.argv.includes('--apply');
  const applyAllowed = process.env.FIRESTORE_MIGRATION_APPLY === 'true';
  const fromBackupPath = parseArg('--from-backup');
  const isApplyMode = applyFlag && applyAllowed;

  if (applyFlag && !applyAllowed) {
    console.error(
      '❌ Safety Gate Triggered: --apply also requires FIRESTORE_MIGRATION_APPLY=true to write to Firestore.'
    );
    process.exitCode = 1;
    return;
  }

  console.log('\n==============================================================');
  console.log(`🚀 POSTGRES -> FIRESTORE MIGRATION (${isApplyMode ? 'APPLY MODE' : 'DRY-RUN ONLY'})`);
  console.log('==============================================================\n');

  try {
    const { source, tables } = await loadSourceTables(fromBackupPath);
    const { summary, batches, candidateMaxSeq } = analyzeAndPlanMigration(
      tables,
      source,
      isApplyMode ? 'APPLY' : 'DRY-RUN'
    );

    if (!isApplyMode) {
      console.log('📊 DRY-RUN SUMMARY (ZERO WRITES PERFORMED TO FIRESTORE OR POSTGRESQL):');
      console.log(JSON.stringify(summary, null, 2));
      return;
    }

    const db = requireFirestoreDb();
    const CHUNK_SIZE = 400; // Stay safely under Firestore 500 writes/batch limit
    let committed = 0;

    for (let i = 0; i < batches.length; i += CHUNK_SIZE) {
      const slice = batches.slice(i, i + CHUNK_SIZE);
      const batch = db.batch();
      for (const item of slice) {
        const ref = db.collection(item.collection).doc(item.docId);
        batch.set(ref, item.data, { merge: true });
      }
      await batch.commit();
      committed += slice.length;
      console.log(`✅ Committed ${committed}/${batches.length} Firestore documents`);
    }

    // Seed _counters/candidate_code atomically
    await db
      .collection(FIRESTORE_COLLECTIONS.counters)
      .doc('candidate_code')
      .set(
        {
          currentSeq: candidateMaxSeq,
          prefix: 'OE-CAND-',
          updatedAt: new Date().toISOString(),
        },
        { merge: true }
      );

    console.log('\n🎉 FIRESTORE BACKFILL COMPLETED SAFELY!');
    console.log(JSON.stringify(summary, null, 2));
  } catch (err: any) {
    console.error('❌ Migration execution error:', err?.message || err);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

if (require.main === module) {
  void run();
}
