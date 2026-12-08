import { initializeFirebase, requireFirestoreDb, getFirebaseStatus } from '../config/firebase';
import {
  FIRESTORE_COLLECTIONS,
  FIRESTORE_SPARK_LIMITS,
  PRISMA_TO_FIRESTORE_MAPPINGS,
} from '../migration/firestoreSchema';
import { analyzeAndPlanMigration, verifyBackupManifest, chunkBatches, verifyBatchDataInFirestore } from './migrate-postgres-to-firestore';

async function main() {
  const arg = (name: string) => process.argv.find(a => a.startsWith(name + '='))?.slice(name.length + 1);
  const backup = arg('--from-backup');
  const project = arg('--project');
  const rawReadBudget = arg('--read-budget');
  if (!backup || !project) throw new Error('Required: --from-backup=<file> --project=<expected-project-id>');
  if (!rawReadBudget) throw new Error('Required quota guard: --read-budget=<verified-remaining-reads>.');
  const readBudget = Number(rawReadBudget);
  if (!Number.isSafeInteger(readBudget) || readBudget < 0 || readBudget > FIRESTORE_SPARK_LIMITS.dailyReads) {
    throw new Error(`--read-budget must be an integer between 0 and ${FIRESTORE_SPARK_LIMITS.dailyReads}.`);
  }
  const { manifest, computedChecksumSha256 } = verifyBackupManifest(backup);
  for (const spec of PRISMA_TO_FIRESTORE_MAPPINGS) {
    const rows = manifest.tables[spec.prismaModel];
    if (!Array.isArray(rows) || rows.length !== manifest.tableCounts[spec.prismaModel]) {
      throw new Error('Backup model counts invalid: ' + spec.prismaModel);
    }
  }
  const plan = analyzeAndPlanMigration(manifest.tables, 'backup-file', 'DRY-RUN', {
    backupChecksumSha256: computedChecksumSha256, lockTimestamp: manifest.createdAt,
  });
  if (plan.summary.integrityWarnings.length) {
    throw new Error(`Source integrity checks failed (${plan.summary.integrityWarnings.length} planner warning(s)).`);
  }
  const expectedCounts = new Map<string, number>();
  for (const item of plan.batches) {
    expectedCounts.set(item.collection, (expectedCounts.get(item.collection) || 0) + 1);
  }
  const aggregateQueryReads = [
    ...PRISMA_TO_FIRESTORE_MAPPINGS.map((spec) => spec.firestoreCollection),
    FIRESTORE_COLLECTIONS.uniqueLocks,
  ].reduce((sum, collection) => {
    const count = expectedCounts.get(collection) || 0;
    return sum + Math.max(1, Math.ceil(count / 1000));
  }, 0);
  const expectedReads = plan.batches.length + aggregateQueryReads + 1;
  if (expectedReads > readBudget) {
    throw new Error(
      `Final parity needs up to ${expectedReads} Firestore reads, but only ${readBudget} were authorized; no parity reads were started.`
    );
  }
  initializeFirebase({ required: true });
  if (getFirebaseStatus().projectId !== project) throw new Error('Firebase project mismatch');
  const db = requireFirestoreDb();
  const expected = new Map<string, number>(PRISMA_TO_FIRESTORE_MAPPINGS.map(s => [s.firestoreCollection, 0]));
  expected.set(FIRESTORE_COLLECTIONS.uniqueLocks, 0);
  for (const item of plan.batches) expected.set(item.collection, (expected.get(item.collection) || 0) + 1);
  let missing = 0, mismatched = 0, countDifferences = 0;
  for (const chunk of chunkBatches(plan.batches, 100)) {
    const result = await verifyBatchDataInFirestore(db, chunk);
    missing += result.missingCount;
    mismatched += result.mismatchCount;
  }
  for (const [collection, count] of expected) {
    const actual = (await db.collection(collection).count().get()).data().count;
    if (actual !== count) countDifferences++;
    console.log(JSON.stringify({ collection, expected: count, actual }));
  }
  const counter = (await db.collection(FIRESTORE_COLLECTIONS.counters).doc('candidate_code').get()).data();
  const databaseId = String((db as unknown as { databaseId?: string }).databaseId || '(default)');
  const counterMatches =
    typeof counter?.currentSeq === 'number' &&
    counter.currentSeq >= plan.candidateMaxSeq &&
    counter.prefix === 'OE-CAND-' &&
    counter.backupChecksumSha256 === computedChecksumSha256 &&
    counter.migrationVersion === plan.summary.migrationVersion &&
    counter.databaseId === databaseId;
  const passed = missing === 0 && mismatched === 0 && countDifferences === 0 && counterMatches;
  console.log(JSON.stringify({
    project,
    checksum: computedChecksumSha256,
    plannedReads: expectedReads,
    authorizedReadBudget: readBudget,
    missing,
    mismatched,
    countDifferences,
    counterMatches,
    passed,
  }));
  if (!passed) process.exitCode = 1;
}
main().catch(err => { console.error('Parity verification failed:', err.message); process.exitCode = 1; });
