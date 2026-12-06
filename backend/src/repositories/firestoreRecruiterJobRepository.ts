import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';

function validateId(id: string) {
  if (typeof id !== 'string' || !id || id.includes('/') || id === '.' || id === '..') throw new Error('Invalid identity');
}

/** Internal lookup only. Caller must authorize the recruiter identity. */
export async function listAssignedFirestoreJobIds(recruiterId: string, db: Firestore = requireFirestoreDb()): Promise<string[]> {
  validateId(recruiterId);
  const snapshot = await db.collection('recruiterJobAssignments').where('recruiterId','==',recruiterId).get();
  const ids = snapshot.docs.map(doc => {
    const row = doc.data();
    if (row.recruiterId !== recruiterId) throw new Error('Assignment identity mismatch');
    validateId(row.jobId);
    return row.jobId as string;
  });
  return [...new Set(ids)].sort();
}

export async function listAssignedFirestoreRecruiterIds(jobId: string, db: Firestore = requireFirestoreDb()): Promise<string[]> {
  validateId(jobId);
  const snapshot = await db.collection('recruiterJobAssignments').where('jobId','==',jobId).get();
  const ids = snapshot.docs.map(doc => {
    const row = doc.data();
    if (row.jobId !== jobId) throw new Error('Assignment identity mismatch');
    validateId(row.recruiterId);
    return row.recruiterId as string;
  });
  return [...new Set(ids)].sort();
}
