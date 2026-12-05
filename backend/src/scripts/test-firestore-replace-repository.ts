import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { createFirestoreRecord } from '../repositories/firestoreCreateRepository';
import { replaceFirestoreRecord } from '../repositories/firestoreReplaceRepository';
async function run() {
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Local emulator required');
  const app = initializeApp({ projectId: 'demo-orrica-create-test' }, 'replace-test');
  try {
    const db = getFirestore(app);
    const id = randomUUID(), other = randomUUID();
    const v1 = '2026-01-01T00:00:00.000Z', v2 = '2026-01-02T00:00:00.000Z';
    const row = { id, slug: id, updatedAt: v1 };
    await createFirestoreRecord(db, 'blogPost', row);
    await createFirestoreRecord(db, 'blogPost', { id: other, slug: other, updatedAt: v1 });
    await assert.rejects(replaceFirestoreRecord(db, 'blogPost', id, { ...row, slug: other, updatedAt: v2 }, v1), /Unique constraint/);
    assert.equal((await db.collection('blogPosts').doc(id).get()).data()?.slug, id);
    await replaceFirestoreRecord(db, 'blogPost', id, { ...row, slug: id + '-new', updatedAt: v2 }, v1);
    assert.equal((await db.collection('blogPosts').doc(id).get()).data()?.slug, id + '-new');
    assert.equal((await db.collection('_uniqueLocks').doc('blogPosts__slug__' + id).get()).exists, false);
    assert.equal((await db.collection('_uniqueLocks').doc('blogPosts__slug__' + id + '-new').get()).data()?.docId, id);
    await assert.rejects(replaceFirestoreRecord(db, 'blogPost', id, { ...row, updatedAt: v2 }, v1), /Version conflict/);
    console.log('FIRESTORE REPLACE TESTS PASSED');
  } finally { await deleteApp(app); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
