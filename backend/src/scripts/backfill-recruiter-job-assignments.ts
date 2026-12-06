import fs from 'node:fs';
import { createHash } from 'node:crypto';
import dotenv from 'dotenv';
import { requireFirestoreDb } from '../config/firebase';

dotenv.config();
async function main() {
  const file = process.argv[2];
  if (!file) throw new Error('Snapshot path required');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  const { jobCount, assignmentCount, assignments } = snapshot;
  const hash = createHash('sha256').update(JSON.stringify({jobCount, assignmentCount, assignments})).digest('hex');
  if (hash !== snapshot.checksumSha256 || !Array.isArray(assignments) || assignments.length !== assignmentCount) throw new Error('Invalid snapshot');
  const rows = new Map<string, {jobId:string; recruiterId:string}>();
  for (const row of assignments) {
    for (const id of [row.jobId,row.recruiterId]) {
      if (typeof id !== 'string' || !id || id.includes('/') || id === '.' || id === '..') throw new Error('Invalid identity');
    }
    const id = createHash('sha256').update(JSON.stringify([row.jobId,row.recruiterId])).digest('hex');
    if (rows.has(id)) throw new Error('Duplicate relationship');
    rows.set(id,{jobId:row.jobId,recruiterId:row.recruiterId});
  }
  if (!process.argv.includes('--apply')) {
    console.log({dryRun:true,assignmentCount:rows.size});
    return;
  }
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') || !(process.env.FIREBASE_PROJECT_ID || '').startsWith('demo-')) throw new Error('Apply restricted to isolated emulator');
  const db = requireFirestoreDb();
  const collection = db.collection('recruiterJobAssignments');
  for (const row of rows.values()) {
    const [job,user] = await db.getAll(db.collection('jobs').doc(row.jobId),db.collection('users').doc(row.recruiterId));
    if (!job.exists || !user.exists) throw new Error('Missing referenced record');
  }
  const existing = await collection.get();
  if (existing.docs.some(doc => !rows.has(doc.id))) throw new Error('Unexpected existing relationship; refusing destructive sync');
  const entries = [...rows.entries()];
  for (let i=0;i<entries.length;i+=400) {
    const batch = db.batch();
    for (const [id,row] of entries.slice(i,i+400)) batch.set(collection.doc(id),row);
    await batch.commit();
  }
  const actual = await collection.get();
  if (actual.size !== rows.size || actual.docs.some(doc => {
    const expected = rows.get(doc.id);
    return !expected || doc.data().jobId !== expected.jobId || doc.data().recruiterId !== expected.recruiterId;
  })) throw new Error('Relationship parity failed');
  console.log({verified:true,assignmentCount:actual.size});
}
main().catch(err => { console.error(err instanceof Error ? err.message : 'Backfill failed'); process.exitCode=1; });
