import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { listAssignedFirestoreJobIds, listAssignedFirestoreRecruiterIds } from '../repositories/firestoreRecruiterJobRepository';

async function main() {
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Local emulator required');
  const app = initializeApp({projectId:'demo-orrica-assignment-test'},'assignment-test');
  const db = getFirestore(app);
  const collection = db.collection('recruiterJobAssignments');
  try {
    await Promise.all([
      collection.doc('a').set({jobId:'job1',recruiterId:'r1'}),
      collection.doc('b').set({jobId:'job2',recruiterId:'r1'}),
      collection.doc('c').set({jobId:'job1',recruiterId:'r2'}),
      collection.doc('d').set({jobId:'job1',recruiterId:'r1'}),
    ]);
    assert.deepEqual(await listAssignedFirestoreJobIds('r1',db),['job1','job2']);
    assert.deepEqual(await listAssignedFirestoreJobIds('r2',db),['job1']);
    assert.deepEqual(await listAssignedFirestoreRecruiterIds('job1',db),['r1','r2']);
    assert.deepEqual(await listAssignedFirestoreJobIds('missing',db),[]);
    await assert.rejects(listAssignedFirestoreJobIds('bad/id',db));
    console.log('Recruiter assignment lookup tests passed');
  } finally {
    await Promise.all(['a','b','c','d'].map(id=>collection.doc(id).delete()));
    await deleteApp(app);
  }
}
main().catch(err=>{console.error(err);process.exitCode=1;});
