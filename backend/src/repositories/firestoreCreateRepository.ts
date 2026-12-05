import type { Firestore } from 'firebase-admin/firestore';
import { PRISMA_TO_FIRESTORE_MAPPINGS, serializeRecordForFirestore, buildUniqueLockKeys } from '../migration/firestoreSchema';

/** Experimental create-only primitive. Caller supplies validated complete rows.
 * Not exposed to routes. No foreign-key or candidate sequence allocation yet.
 */
export async function createFirestoreRecord(db: Firestore, model: string, row: Record<string, unknown>): Promise<void> {
  const spec = PRISMA_TO_FIRESTORE_MAPPINGS.find(s => s.prismaModel === model);
  if (!spec) throw new Error('Unsupported model');
  const id = row.id;
  if (typeof id !== 'string' || !id || id.includes('/') || id === '.' || id === '..') throw new Error('Invalid document ID');
  const data = serializeRecordForFirestore(row, spec);
  const locks = buildUniqueLockKeys(data, spec);
  const ref = db.collection(spec.firestoreCollection).doc(id);
  const refs = locks.map(lock => db.collection('_uniqueLocks').doc(lock.lockId));
  await db.runTransaction(async tx => {
    const snapshots = await tx.getAll(ref, ...refs);
    if (snapshots[0].exists) throw new Error('Document already exists');
    if (snapshots.slice(1).some(s => s.exists)) throw new Error('Unique constraint violation');
    tx.create(ref, data);
    locks.forEach((lock, i) => {
      tx.create(refs[i], { collection: lock.collection, docId: lock.docId, field: lock.field, value: lock.value, updatedAt: new Date().toISOString() });
    });
  });
}
