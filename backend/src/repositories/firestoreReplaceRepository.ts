import type { Firestore } from 'firebase-admin/firestore';
import { PRISMA_TO_FIRESTORE_MAPPINGS, serializeRecordForFirestore, buildUniqueLockKeys } from '../migration/firestoreSchema';

/** Internal experimental full-row replacement; not wired to API routes.
 * Caller must validate schema, permissions, foreign keys and concurrency version.
 */
export async function replaceFirestoreRecord(db: Firestore, model: string, id: string, row: Record<string, unknown>, expectedUpdatedAt: string): Promise<void> {
  const spec = PRISMA_TO_FIRESTORE_MAPPINGS.find(s => s.prismaModel === model);
  if (!spec || !id || id.includes('/') || id === '.' || id === '..' || row.id !== id) throw new Error('Invalid model or identity');
  const data = serializeRecordForFirestore(row, spec);
  if (typeof data.updatedAt !== 'string' || data.updatedAt <= expectedUpdatedAt) throw new Error('New version required');
  const ref = db.collection(spec.firestoreCollection).doc(id);
  await db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const previous = snap.data();
    if (!snap.exists || !previous || previous.id !== id) throw new Error('Document not found');
    if (previous.updatedAt !== expectedUpdatedAt) throw new Error('Version conflict');
    const oldLocks = buildUniqueLockKeys(previous, spec);
    const newLocks = buildUniqueLockKeys(data, spec);
    const ids = [...new Set([...oldLocks, ...newLocks].map(l => l.lockId))];
    const refs = ids.map(key => db.collection('_uniqueLocks').doc(key));
    const snapshots = refs.length ? await tx.getAll(...refs) : [];
    const oldIds = new Set(oldLocks.map(l => l.lockId));
    const newIds = new Set(newLocks.map(l => l.lockId));
    snapshots.forEach((s, i) => {
      if (oldIds.has(ids[i]) && (!s.exists || s.data()?.docId !== id || s.data()?.collection !== spec.firestoreCollection)) throw new Error('Existing lock integrity failure');
      if (!oldIds.has(ids[i]) && s.exists) throw new Error('Unique constraint violation');
    });
    tx.set(ref, data);
    oldLocks.filter(l => !newIds.has(l.lockId)).forEach(l => tx.delete(db.collection('_uniqueLocks').doc(l.lockId)));
    newLocks.filter(l => !oldIds.has(l.lockId)).forEach(l => tx.create(db.collection('_uniqueLocks').doc(l.lockId), { collection: l.collection, docId: l.docId, field: l.field, value: l.value, updatedAt: new Date().toISOString() }));
  });
}
