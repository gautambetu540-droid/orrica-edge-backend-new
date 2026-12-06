import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import {
  assertValidDocId,
  createFirestoreModelDoc,
  deleteRefsInBatches,
  findByUniqueField,
  invalidateFirestoreCache,
  updateFirestoreModelDoc,
} from './firestoreCoreRepository';

export async function findFirestoreUserByEmail(
  email: string,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any> | null> {
  return findByUniqueField('user', 'email', email.trim().toLowerCase(), db);
}

export async function findFirestoreUserById(
  id: string,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any> | null> {
  const safeId = assertValidDocId(id, 'userId');
  const snap = await db.collection(FIRESTORE_COLLECTIONS.users).doc(safeId).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...(snap.data() as Record<string, any>) };
}

export async function createFirestoreUser(
  data: Record<string, any>,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any>> {
  return createFirestoreModelDoc('user', data, { db });
}

export async function updateFirestoreUser(
  id: string,
  patch: Record<string, any>,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any>> {
  return updateFirestoreModelDoc('user', id, patch, { db });
}

export async function deleteFirestoreUserRefreshTokens(
  userId: string,
  db: Firestore = requireFirestoreDb()
): Promise<void> {
  const safeId = assertValidDocId(userId, 'userId');
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.refreshTokens)
    .where('userId', '==', safeId)
    .get();
  if (snap.empty) return;
  await deleteRefsInBatches(
    snap.docs.map((d) => d.ref),
    db
  );
}

export async function findFirestoreRecruiterPermission(
  recruiterId: string,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any> | null> {
  const safeId = assertValidDocId(recruiterId, 'recruiterId');
  const byLock = await findByUniqueField('recruiterPermission', 'recruiterId', safeId, db);
  if (byLock) return byLock;
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.recruiterPermissions)
    .where('recruiterId', '==', safeId)
    .limit(1)
    .get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ...(doc.data() as Record<string, any>) };
}

export async function upsertFirestoreRecruiterPermission(
  recruiterId: string,
  data: Record<string, boolean>,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any>> {
  const existing = await findFirestoreRecruiterPermission(recruiterId, db);
  if (existing) {
    return updateFirestoreModelDoc('recruiterPermission', String(existing.id), data, { db });
  }
  const created = await createFirestoreModelDoc(
    'recruiterPermission',
    {
      recruiterId,
      ...data,
    },
    { db }
  );
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.recruiterPermissions);
  return created;
}
