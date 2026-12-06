import assert from 'node:assert/strict';
import type { Firestore } from 'firebase-admin/firestore';
import { FirestoreReadRepository } from '../repositories/firestoreReadRepository';

async function run() {
  let collection = '';
  let id = '';
  let exists = true;
  let record: Record<string, unknown> = { id: 'job-1', title: 'Example' };
  const fake = {
    collection(name: string) {
      collection = name;
      return { doc(value: string) {
        id = value;
        return { async get() { return { exists, data: () => record }; } };
      } };
    },
  } as unknown as Firestore;
  const repo = new FirestoreReadRepository('job', () => fake);
  assert.deepEqual(await repo.findById('job-1'), record);
  assert.equal(collection, 'jobs');
  assert.equal(id, 'job-1');
  exists = false;
  assert.equal(await repo.findById('missing'), null);
  exists = true;
  record = { id: 'wrong' };
  await assert.rejects(repo.findById('job-1'), /identity mismatch/);
  await assert.rejects(repo.findById('a/b'), /Invalid document ID/);
  assert.throws(() => new FirestoreReadRepository('unknown', () => fake), /Unsupported/);
  console.log('Firestore read repository unit tests passed');
}
run().catch(error => { console.error(error); process.exitCode = 1; });
