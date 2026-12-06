import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';

export async function findFirestorePublicJob(slug: string, aliases: string[], db: Firestore = requireFirestoreDb()) {
  const jobs = db.collection('jobs');
  const values = [...new Set(aliases)].slice(0, 30);
  const matches = await Promise.all([
    jobs.where('slug','in',values).get(),
    jobs.where('jobCode','in',values).get(),
    ...(slug && !slug.includes('/') && slug !== '.' && slug !== '..' ? [jobs.doc(slug).get()] : [])
  ]);
  const docs = matches.flatMap(result => 'docs' in result ? result.docs : result.exists ? [result] : []);
  const row = docs.map(doc => doc.data()).find(data => data && ['PUBLISHED','FILLED','CLOSED','ARCHIVED'].includes(data.status));
  if (!row) return null;
  const clientId = row.clientId;
  const client = typeof clientId === 'string' && clientId && !clientId.includes('/') ? (await db.collection('clients').doc(clientId).get()).data() : undefined;
  const html = String(row.contentHtml ?? '');
  return { ...row, client: client ? {id:client.id,companyName:client.companyName,industry:client.industry,website:client.website} : null,
    descriptionHtml:html,description:html.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim() };
}
