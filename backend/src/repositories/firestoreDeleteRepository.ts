import type { Firestore } from 'firebase-admin/firestore';
import { PRISMA_TO_FIRESTORE_MAPPINGS, buildUniqueLockKeys } from '../migration/firestoreSchema';

/** Experimental blog-only primitive. Other models require explicit relation and cascade policies.
 * Caller must enforce authorization. Not wired to production routes.
 */
export async function deleteFirestoreBlog(db: Firestore, id: string, expectedUpdatedAt: string): Promise<void> {
  if (!id || id.includes('/') || id === '.' || id === '..' || !expectedUpdatedAt) throw new Error('Invalid identity or version');
  const spec = PRISMA_TO_FIRESTORE_MAPPINGS.find(s => s.prismaModel === 'blogPost')!;
  const ref = db.collection(spec.firestoreCollection).doc(id);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const row = snap.data();
    if (!snap.exists || !row || row.id !== id) throw new Error('Document not found');
    if (row.updatedAt !== expectedUpdatedAt) throw new Error('Version conflict');
    const locks = buildUniqueLockKeys(row, spec);
    const refs = locks.map(l => db.collection('_uniqueLocks').doc(l.lockId));
    const snapshots = refs.length ? await tx.getAll(...refs) : [];
    snapshots.forEach((s, i) => {
      const data = s.data();
      if (!s.exists || data?.docId !== id || data?.collection !== spec.firestoreCollection || data?.field !== locks[i].field || data?.value !== locks[i].value) throw new Error('Lock integrity failure');
    });
    refs.forEach(r => tx.delete(r));
    tx.delete(ref);
  });
}
