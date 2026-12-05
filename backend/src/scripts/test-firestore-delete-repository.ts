import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { createFirestoreRecord } from '../repositories/firestoreCreateRepository';
import { deleteFirestoreBlog } from '../repositories/firestoreDeleteRepository';
async function run() {
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Local emulator required');
  const app = initializeApp({ projectId: 'demo-orrica-create-test' }, 'delete-test');
  try {
    const db = getFirestore(app);
    const id = randomUUID(), updatedAt = '2026-01-01T00:00:00.000Z';
    const row = { id, slug: id, updatedAt };
    await createFirestoreRecord(db, 'blogPost', row);
    await assert.rejects(deleteFirestoreBlog(db, id, 'stale'), /Version conflict/);
    assert.equal((await db.collection('blogPosts').doc(id).get()).exists, true);
    await deleteFirestoreBlog(db, id, updatedAt);
    assert.equal((await db.collection('blogPosts').doc(id).get()).exists, false);
    assert.equal((await db.collection('_uniqueLocks').doc('blogPosts__slug__' + id).get()).exists, false);
    await createFirestoreRecord(db, 'blogPost', { ...row, id: randomUUID() });
    console.log('FIRESTORE DELETE TESTS PASSED');
  } finally { await deleteApp(app); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
