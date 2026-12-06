import { initializeFirebase, requireFirestoreDb, getFirebaseStatus } from '../config/firebase';
import { FIRESTORE_COLLECTIONS, PRISMA_TO_FIRESTORE_MAPPINGS } from '../migration/firestoreSchema';
import { analyzeAndPlanMigration, verifyBackupManifest, chunkBatches, verifyBatchDataInFirestore } from './migrate-postgres-to-firestore';

async function main() {
  const arg = (name: string) => process.argv.find(a => a.startsWith(name + '='))?.slice(name.length + 1);
  const backup = arg('--from-backup');
  const project = arg('--project');
  if (!backup || !project) throw new Error('Required: --from-backup=<file> --project=<expected-project-id>');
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
  const counterMatches = counter?.currentSeq === plan.candidateMaxSeq && counter?.backupChecksumSha256 === computedChecksumSha256;
  const passed = missing === 0 && mismatched === 0 && countDifferences === 0 && counterMatches;
  console.log(JSON.stringify({ project, checksum: computedChecksumSha256, missing, mismatched, countDifferences, counterMatches, passed }));
  if (!passed) process.exitCode = 1;
}
main().catch(err => { console.error('Parity verification failed:', err.message); process.exitCode = 1; });
