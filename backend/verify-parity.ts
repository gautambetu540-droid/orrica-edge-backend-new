import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { requireFirestoreDb } from './src/config/firebase';
import { analyzeAndPlanMigration } from './src/scripts/migrate-postgres-to-firestore';

async function verify() {
  const backup = JSON.parse(fs.readFileSync(
    'backups/pg-backup-2026-12-05T18-34-50-789Z.json', 'utf8'
  ));

  const plan = analyzeAndPlanMigration(
    backup.tables, 'backup-file', 'DRY-RUN'
  );

  const db = requireFirestoreDb();
  let matched = 0, missing = 0, mismatched = 0;

  for (let i = 0; i < plan.batches.length; i += 200) {
    const items = plan.batches.slice(i, i + 200);
    const docs = await db.getAll(...items.map(
      x => db.collection(x.collection).doc(x.docId)
    ));

    docs.forEach((doc, j) => {
      if (!doc.exists) { missing++; return; }

      const actual = { ...doc.data() };
      const expected = { ...items[j].data };

      if (items[j].collection === '_uniqueLocks') {
        delete actual.updatedAt;
        delete expected.updatedAt;
      }

      if (isDeepStrictEqual(actual, expected)) matched++;
      else mismatched++;
    });
  }

  const counter = await db.collection('_counters')
    .doc('candidate_code').get();

  console.log(JSON.stringify({
    expected: plan.batches.length,
    matched,
    missing,
    mismatched,
    counterVerified: counter.exists &&
      counter.data()?.currentSeq === plan.candidateMaxSeq &&
      counter.data()?.prefix === 'OE-CAND-'
  }, null, 2));
}

verify().then(() => process.exit(0))
.catch(() => {
  console.error('Verification failed');
  process.exit(1);
});
