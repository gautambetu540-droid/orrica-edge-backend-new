import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { getFirestore } from 'firebase-admin/firestore';
import { initializeApp, deleteApp, getApps } from 'firebase-admin/app';
import {
  FIRESTORE_COLLECTIONS,
  PRISMA_TO_FIRESTORE_MAPPINGS,
} from '../migration/firestoreSchema';
import {
  MIGRATION_VERSION,
  runPostgresToFirestoreMigration,
  loadAndValidateCheckpoint,
  chunkBatches,
  analyzeAndPlanMigration,
  verifyBackupManifest,
} from './migrate-postgres-to-firestore';

const PROJECT_ID = 'rojgarai-4df11';
const DATABASE_ID = '(default)';
const TEST_CHUNK_SIZE = 5;

const createSyntheticResumeBackup = (backupPath: string) => {
  const tables = Object.fromEntries(
    PRISMA_TO_FIRESTORE_MAPPINGS.map(({ prismaModel }) => [
      prismaModel,
      [] as Array<Record<string, unknown>>,
    ])
  ) as Record<string, Array<Record<string, unknown>>>;

  const cand1000Id = 'd95f5161-e769-49c6-8331-3b989a513efd';
  const cand1001Id = 'c6ba5e5d-9f59-4504-a257-698f9c733e06';
  const jobId = 'resume-fixture-job';
  const sharedPhone = '+15555550100';
  tables.job.push({ id: jobId, jobCode: 'RESUME-TEST', slug: 'resume-fixture-job' });
  tables.candidate.push(
    {
      id: cand1000Id,
      candidateCode: 'OE-CAND-1000',
      userId: 'resume-fixture-user-1000',
      phone: sharedPhone,
      email: 'candidate-1000@example.test',
      createdAt: '2026-12-01T00:00:00.000Z',
    },
    {
      id: cand1001Id,
      candidateCode: 'OE-CAND-1001',
      userId: 'resume-fixture-user-1001',
      phone: sharedPhone,
      email: 'candidate-1001@example.test',
      createdAt: '2026-12-02T00:00:00.000Z',
    }
  );
  tables.application.push(
    { id: 'resume-fixture-application-1000', jobId, candidateId: cand1000Id },
    { id: 'resume-fixture-application-1001', jobId, candidateId: cand1001Id }
  );
  tables.candidateActivity.push(
    ...Array.from({ length: 12 }, (_, index) => ({
      id: `resume-fixture-activity-1000-${index + 1}`,
      candidateId: cand1000Id,
    })),
    { id: 'resume-fixture-activity-1001-1', candidateId: cand1001Id }
  );
  tables.candidateTimeline.push(
    ...Array.from({ length: 4 }, (_, index) => ({
      id: `resume-fixture-timeline-1000-${index + 1}`,
      candidateId: cand1000Id,
    })),
    { id: 'resume-fixture-timeline-1001-1', candidateId: cand1001Id }
  );

  const tableCounts = Object.fromEntries(
    Object.entries(tables).map(([model, records]) => [model, records.length])
  );
  const totalRows = Object.values(tableCounts).reduce((total, count) => total + count, 0);
  const createdAt = '2026-12-03T00:00:00.000Z';
  const checksumSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify({ tableCounts, tables }))
    .digest('hex');
  const manifest = {
    createdAt,
    source: 'postgresql' as const,
    modelsCount: PRISMA_TO_FIRESTORE_MAPPINGS.length,
    totalRows,
    tableCounts,
    checksumSha256,
    tables,
  };
  fs.writeFileSync(backupPath, JSON.stringify(manifest), {
    encoding: 'utf8',
    mode: 0o600,
    flag: 'wx',
  });
  return verifyBackupManifest(backupPath);
};

const clearEmulatorDatabase = async (emulatorHost: string) => {
  const url = `http://${emulatorHost}/emulator/v1/projects/${PROJECT_ID}/databases/${encodeURIComponent(
    DATABASE_ID
  )}/documents`;
  const res = await fetch(url, { method: 'DELETE' });
  if (!res.ok) {
    throw new Error(`Failed clearing Firestore emulator (${res.status}): ${await res.text()}`);
  }
};

const collectEmulatorCollectionCounts = async (
  db: FirebaseFirestore.Firestore
): Promise<Record<string, number>> => {
  const counts: Record<string, number> = {};
  const collections = await db.listCollections();
  for (const col of collections) {
    const agg = await col.count().get();
    counts[col.id] = agg.data().count;
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
};

async function runEmulatorResumeTests() {
  const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST || '').trim();
  if (!emulatorHost) {
    throw new Error(
      'FIRESTORE_EMULATOR_HOST is required. Run via: firebase emulators:exec --only firestore --project rojgarai-4df11 "npm run test:firestore-resume"'
    );
  }

  // Ensure no production credentials leak into emulator run
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
  process.env.FIRESTORE_MIGRATION_APPLY = 'true';

  await Promise.all(getApps().map((a) => deleteApp(a).catch(() => undefined)));
  const app = initializeApp({ projectId: PROJECT_ID });
  const db = getFirestore(app);
  db.settings({ ignoreUndefinedProperties: true });

  const testWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'orrica-firestore-resume-'));
  const backupPath = path.join(testWorkspace, 'synthetic-postgres-backup.json');
  const { manifest, computedChecksumSha256 } = createSyntheticResumeBackup(backupPath);
  const plan = analyzeAndPlanMigration(manifest.tables, 'backup-file', 'DRY-RUN', {
    backupChecksumSha256: computedChecksumSha256,
    lockTimestamp: manifest.createdAt,
  });

  const cand1000Id = 'd95f5161-e769-49c6-8331-3b989a513efd';
  const cand1001Id = 'c6ba5e5d-9f59-4504-a257-698f9c733e06';
  const cand1000Raw = (manifest.tables.candidate || []).find((c) => c.id === cand1000Id);
  const cand1001Raw = (manifest.tables.candidate || []).find((c) => c.id === cand1001Id);
  assert.ok(cand1000Raw && cand1001Raw, 'Synthetic verified backup must include both resume candidates');
  assert.equal(plan.candidateMaxSeq, 1001);
  const normPhone = String(cand1000Raw.phone || '').trim().toLowerCase().replace(/\//g, '_');
  const phoneLockId = `candidates__phone__${normPhone}`;
  assert.deepEqual(plan.summary.integrityWarnings, [
    `Duplicate unique lock key detected: ${phoneLockId} (existing vs docId=${cand1001Id})`,
  ]);

  const cpFresh = path.join(testWorkspace, 'checkpoint-fresh.json');
  const cpResume = path.join(testWorkspace, 'checkpoint-resume.json');
  const tamperedBackupPath = path.join(testWorkspace, 'tampered-backup.json');

  console.log('\n==============================================================');
  console.log(`🧪 TESTING CRASH-SAFE --resume ON FIRESTORE EMULATOR (${emulatorHost})`);
  console.log('==============================================================\n');

  try {
    // ------------------------------------------------------------------
    // 1. UNINTERRUPTED RUN (Baseline Reference)
    // ------------------------------------------------------------------
    await clearEmulatorDatabase(emulatorHost);

    const freshRes = await runPostgresToFirestoreMigration({
      apply: true,
      applyAllowed: true,
      fresh: true,
      fromBackupPath: backupPath,
      checkpointPath: cpFresh,
      projectIdOverride: PROJECT_ID,
      databaseId: DATABASE_ID,
      chunkSize: TEST_CHUNK_SIZE,
      dbOverride: db,
    });

    assert.equal(freshRes.checkpoint?.status, 'COMPLETED');
    assert.equal(freshRes.checkpoint?.counterWritten, true);
    assert.equal(freshRes.committedDocs, plan.batches.length);

    const uninterruptedCounts = await collectEmulatorCollectionCounts(db);
    const freshPhoneLockSnap = await db.collection(FIRESTORE_COLLECTIONS.uniqueLocks).doc(phoneLockId).get();
    assert.equal(freshPhoneLockSnap.exists, true);
    const freshPhoneLockWinner = freshPhoneLockSnap.data()?.docId;
    assert.equal(freshPhoneLockWinner, cand1000Id, 'OE-CAND-1000 must own colliding phone lock in fresh run');
    console.log('✅ PASS 1: Uninterrupted run completed cleanly & established baseline counts');

    // ------------------------------------------------------------------
    // 2. INTERRUPTED RUN: Crash AFTER Batch #5 Firestore commit, BEFORE local checkpoint save
    // ------------------------------------------------------------------
    await clearEmulatorDatabase(emulatorHost);

    await assert.rejects(
      async () => {
        await runPostgresToFirestoreMigration({
          apply: true,
          applyAllowed: true,
          fresh: true,
          fromBackupPath: backupPath,
          checkpointPath: cpResume,
          projectIdOverride: PROJECT_ID,
          databaseId: DATABASE_ID,
          chunkSize: TEST_CHUNK_SIZE,
          dbOverride: db,
          onAfterBatchCommitBeforeCheckpoint: (batchIndex) => {
            if (batchIndex === 5) {
              throw new Error('SIMULATED_CRASH_BEFORE_CHECKPOINT_SAVE');
            }
          },
        });
      },
      /SIMULATED_CRASH_BEFORE_CHECKPOINT_SAVE/
    );

    const crashedCp = JSON.parse(fs.readFileSync(cpResume, 'utf8'));
    assert.equal(crashedCp.lastSuccessfulBatch, 4, 'Checkpoint must lag at batch 4 after crash before save on batch 5');
    assert.equal(crashedCp.counterWritten, false);
    assert.equal(crashedCp.status, 'IN_PROGRESS');
    assert.equal(crashedCp.backupChecksumSha256, computedChecksumSha256);
    assert.equal(crashedCp.firebaseProjectId, PROJECT_ID);
    assert.equal(crashedCp.databaseId, DATABASE_ID);
    assert.equal(crashedCp.migrationVersion, MIGRATION_VERSION);
    console.log('✅ PASS 2: Simulated crash after Firestore commit of batch 5 before checkpoint save (checkpoint stayed at batch 4)');

    // ------------------------------------------------------------------
    // 3. CHECKPOINT BINDING VALIDATION (Project, Database, Version, Backup Checksum)
    // ------------------------------------------------------------------
    assert.throws(
      () =>
        loadAndValidateCheckpoint(cpResume, {
          migrationVersion: MIGRATION_VERSION,
          backupChecksumSha256: 'deadbeef'.repeat(8),
          firebaseProjectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          chunkSize: crashedCp.chunkSize,
          totalBatches: crashedCp.totalBatches,
          totalDocs: crashedCp.totalDocs,
        }),
      /checksum mismatch/i
    );
    assert.throws(
      () =>
        loadAndValidateCheckpoint(cpResume, {
          migrationVersion: MIGRATION_VERSION,
          backupChecksumSha256: computedChecksumSha256,
          firebaseProjectId: 'wrong-project-id',
          databaseId: DATABASE_ID,
          chunkSize: crashedCp.chunkSize,
          totalBatches: crashedCp.totalBatches,
          totalDocs: crashedCp.totalDocs,
        }),
      /project mismatch/i
    );
    assert.throws(
      () =>
        loadAndValidateCheckpoint(cpResume, {
          migrationVersion: MIGRATION_VERSION,
          backupChecksumSha256: computedChecksumSha256,
          firebaseProjectId: PROJECT_ID,
          databaseId: 'secondary-db',
          chunkSize: crashedCp.chunkSize,
          totalBatches: crashedCp.totalBatches,
          totalDocs: crashedCp.totalDocs,
        }),
      /database mismatch/i
    );
    assert.throws(
      () =>
        loadAndValidateCheckpoint(cpResume, {
          migrationVersion: 'wrong-version',
          backupChecksumSha256: computedChecksumSha256,
          firebaseProjectId: PROJECT_ID,
          databaseId: DATABASE_ID,
          chunkSize: crashedCp.chunkSize,
          totalBatches: crashedCp.totalBatches,
          totalDocs: crashedCp.totalDocs,
        }),
      /migrationVersion mismatch/i
    );

    // Verify tampered backup payload is rejected before resume
    const tamperedManifest = { ...manifest, tableCounts: { ...manifest.tableCounts, client: 9999 } };
    fs.writeFileSync(tamperedBackupPath, JSON.stringify(tamperedManifest), 'utf8');
    await assert.rejects(
      async () =>
        runPostgresToFirestoreMigration({
          apply: true,
          applyAllowed: true,
          resume: true,
          fromBackupPath: tamperedBackupPath,
          checkpointPath: cpResume,
          projectIdOverride: PROJECT_ID,
          databaseId: DATABASE_ID,
          chunkSize: TEST_CHUNK_SIZE,
          dbOverride: db,
        }),
      /checksum mismatch/i
    );
    console.log('✅ PASS 3: Checkpoint binding rejects mismatched checksum, project, database, version & tampered backup');

    // ------------------------------------------------------------------
    // 4. "EXIST-ONLY IS NOT ENOUGH" GUARD + RESUME THROUGH COUNTER CRASH
    // ------------------------------------------------------------------
    const chunks = chunkBatches(plan.batches, crashedCp.chunkSize);
    const corruptedBatch6Item = chunks[6][0];
    // Write stale/corrupted data on a Batch 6 doc ID; verifyBatchDataInFirestore MUST NOT treat doc existence as valid
    await db
      .collection(corruptedBatch6Item.collection)
      .doc(corruptedBatch6Item.docId)
      .set({ id: corruptedBatch6Item.docId, corruptedStalePlaceholder: true });

    // Crash again AFTER _counters/candidate_code is written to Firestore but BEFORE counterWritten checkpoint saves
    await assert.rejects(
      async () => {
        await runPostgresToFirestoreMigration({
          apply: true,
          applyAllowed: true,
          resume: true,
          fromBackupPath: backupPath,
          checkpointPath: cpResume,
          projectIdOverride: PROJECT_ID,
          databaseId: DATABASE_ID,
          chunkSize: TEST_CHUNK_SIZE,
          dbOverride: db,
          onAfterCounterWriteBeforeCheckpoint: () => {
            throw new Error('SIMULATED_CRASH_BEFORE_COUNTER_CHECKPOINT');
          },
        });
      },
      /SIMULATED_CRASH_BEFORE_COUNTER_CHECKPOINT/
    );

    const cpBeforeFinalResume = JSON.parse(fs.readFileSync(cpResume, 'utf8'));
    assert.equal(cpBeforeFinalResume.lastSuccessfulBatch, chunks.length - 1);
    assert.equal(cpBeforeFinalResume.counterWritten, false);

    // Final resume: should verify counter doc already matches expected data without rewriting it and mark COMPLETED
    const finalResumeRes = await runPostgresToFirestoreMigration({
      apply: true,
      applyAllowed: true,
      resume: true,
      fromBackupPath: backupPath,
      checkpointPath: cpResume,
      projectIdOverride: PROJECT_ID,
      databaseId: DATABASE_ID,
      chunkSize: TEST_CHUNK_SIZE,
      dbOverride: db,
    });

    assert.equal(finalResumeRes.checkpoint?.status, 'COMPLETED');
    assert.equal(finalResumeRes.checkpoint?.counterWritten, true);
    assert.equal(finalResumeRes.counterVerifiedWithoutRewrite, true);
    assert.equal(finalResumeRes.committedBatches, 0, 'Final resume after counter crash must not rewrite batches');

    // Confirm corrupted Batch 6 placeholder field was overwritten cleanly with real backup record
    const repairedDocSnap = await db
      .collection(corruptedBatch6Item.collection)
      .doc(corruptedBatch6Item.docId)
      .get();
    assert.equal(repairedDocSnap.data()?.corruptedStalePlaceholder, undefined);
    console.log('✅ PASS 4: Resumed run verified uncheckpointed Batch 5 data, re-wrote corrupted Batch 6 doc, and recovered counter write');

    // ------------------------------------------------------------------
    // 5. FINAL PARITY & OE-CAND-1000 / OE-CAND-1001 CONSISTENCY VERIFICATION
    // ------------------------------------------------------------------
    const resumedCounts = await collectEmulatorCollectionCounts(db);
    assert.deepEqual(
      resumedCounts,
      uninterruptedCounts,
      'Final Firestore collection counts after interrupted + resumed run must exactly match uninterrupted run'
    );

    const c1Snap = await db.collection(FIRESTORE_COLLECTIONS.candidates).doc(cand1000Id).get();
    const c2Snap = await db.collection(FIRESTORE_COLLECTIONS.candidates).doc(cand1001Id).get();
    assert.equal(c1Snap.exists && c2Snap.exists, true);
    assert.equal(c1Snap.data()?.candidateCode, 'OE-CAND-1000');
    assert.equal(c2Snap.data()?.candidateCode, 'OE-CAND-1001');

    const c1Apps = await db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('candidateId', '==', cand1000Id)
      .get();
    const c2Apps = await db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('candidateId', '==', cand1001Id)
      .get();
    const c1Acts = await db
      .collection(FIRESTORE_COLLECTIONS.candidateActivities)
      .where('candidateId', '==', cand1000Id)
      .get();
    const c2Acts = await db
      .collection(FIRESTORE_COLLECTIONS.candidateActivities)
      .where('candidateId', '==', cand1001Id)
      .get();
    const c1Timelines = await db
      .collection(FIRESTORE_COLLECTIONS.candidateTimelines)
      .where('candidateId', '==', cand1000Id)
      .get();
    const c2Timelines = await db
      .collection(FIRESTORE_COLLECTIONS.candidateTimelines)
      .where('candidateId', '==', cand1001Id)
      .get();

    assert.equal(c1Apps.size, 1);
    assert.equal(c2Apps.size, 1);
    assert.notEqual(c1Apps.docs[0].id, c2Apps.docs[0].id);
    assert.equal(c1Acts.size, 12);
    assert.equal(c2Acts.size, 1);
    assert.equal(c1Timelines.size, 4);
    assert.equal(c2Timelines.size, 1);

    const resumedPhoneLockSnap = await db
      .collection(FIRESTORE_COLLECTIONS.uniqueLocks)
      .doc(phoneLockId)
      .get();
    assert.equal(resumedPhoneLockSnap.data()?.docId, freshPhoneLockWinner);

    const counterSnap = await db.collection(FIRESTORE_COLLECTIONS.counters).doc('candidate_code').get();
    assert.equal(counterSnap.data()?.currentSeq, plan.candidateMaxSeq);
    assert.equal(counterSnap.data()?.backupChecksumSha256, computedChecksumSha256);

    console.log('✅ PASS 5: Final collection counts, OE-CAND-1000/1001 apps/histories, counter, and phone lock match uninterrupted run 100%');
    console.log('📊 PARITY COUNTS:', JSON.stringify(resumedCounts));
    console.log('\n🎉 ALL FIRESTORE EMULATOR CRASH-SAFE RESUME & CONSISTENCY TESTS PASSED!\n');
  } finally {
    await clearEmulatorDatabase(emulatorHost).catch(() => undefined);
    fs.rmSync(testWorkspace, { recursive: true, force: true });
    await deleteApp(app).catch(() => undefined);
  }
}

runEmulatorResumeTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ EMULATOR RESUME TEST FAILED:', err?.message || err);
    process.exit(1);
  });
