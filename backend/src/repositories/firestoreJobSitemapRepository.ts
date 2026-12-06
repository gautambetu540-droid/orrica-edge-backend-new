import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';

export async function listFirestoreSitemapJobs(db: Firestore = requireFirestoreDb(), now = new Date()) {
  const snapshot = await db.collection('jobs').where('status', '==', 'PUBLISHED').get();
  const fields = ['id','jobCode','title','slug','status','publishedAt','closingDate','updatedAt'];
  const jobs = snapshot.docs.map(doc => doc.data())
    .filter(row => row.closingDate === null || (typeof row.closingDate === 'string' && Date.parse(row.closingDate) > now.getTime()))
    .sort((a,b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    .map(row => Object.fromEntries(fields.map(key => [key,row[key] ?? null])));
  return { jobs, total: jobs.length };
}
