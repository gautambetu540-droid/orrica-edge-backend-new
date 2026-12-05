import assert from 'node:assert/strict';
import { initializeApp, deleteApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { randomUUID } from 'node:crypto';
import { createFirestoreRecord } from '../repositories/firestoreCreateRepository';

async function run() {
  if (!/^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) throw new Error('Local emulator required');
  const app = initializeApp({ projectId: 'demo-orrica-create-test' }, 'create-test');
  try {
    const db = getFirestore(app);
    const id = randomUUID();
    const slug = 'test-' + id;
    const row = { id, slug, title: 'Synthetic test' };
    await createFirestoreRecord(db, 'blogPost', row);
    assert.equal((await db.collection('blogPosts').doc(id).get()).data()?.slug, slug);
    await assert.rejects(createFirestoreRecord(db, 'blogPost', row), /already exists/);
    const second = randomUUID();
    await assert.rejects(createFirestoreRecord(db, 'blogPost', { ...row, id: second }), /Unique constraint/);
    assert.equal((await db.collection('blogPosts').doc(second).get()).exists, false);
    const raceSlug = 'race-' + id;
    const results = await Promise.allSettled([1, 2].map(() => createFirestoreRecord(db, 'blogPost', { id: randomUUID(), slug: raceSlug })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    console.log('FIRESTORE TRANSACTION CREATE TESTS PASSED');
  } finally { await deleteApp(app); }
}
run().catch(e => { console.error(e); process.exitCode = 1; });
