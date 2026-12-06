import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';

export async function listFirestorePublicJobs(filters: Record<string, unknown>, page: number, limit: number, db: Firestore = requireFirestoreDb()) {
  const snapshot = await db.collection('jobs').where('status', '==', 'PUBLISHED').get();
  const contains = (value: unknown, term: unknown) => String(value ?? '').toLowerCase().includes(String(term ?? '').toLowerCase());
  const rows = snapshot.docs.map(doc => doc.data()).filter(row => {
    for (const key of ['department','category','workMode','employmentType']) {
      if (filters[key] && row[key] !== filters[key]) return false;
    }
    if (filters.location && !contains(row.location, filters.location)) return false;
    if (filters.search && !['title','location','department'].some(key => contains(row[key], filters.search)) &&
        !(Array.isArray(row.skills) && row.skills.includes(filters.search))) return false;
    return true;
  });
  rows.sort((a,b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')));
  const selected = rows.slice((page-1)*limit,page*limit);
  const ids = [...new Set(selected.map(row => row.clientId).filter((id): id is string => typeof id === 'string' && !!id && !id.includes('/')))];
  const clients = ids.length ? await db.getAll(...ids.map(id => db.collection('clients').doc(id))) : [];
  const clientMap = new Map(clients.map(doc => [doc.id,doc.data()]));
  const fields = ['id','jobCode','title','slug','department','category','location','workMode','employmentType','experienceMin','experienceMax','salaryText','vacancies','skills','contentHtml','hiringProcess','faqs','status','views','publishedAt','closingDate','createdAt'];
  const jobs = selected.map(row => {
    const client = clientMap.get(row.clientId);
    const html = String(row.contentHtml ?? '');
    return { ...Object.fromEntries(fields.map(key => [key,row[key] ?? null])),
      client: client ? {id: client.id,companyName: client.companyName,industry: client.industry} : null,
      descriptionHtml: html, description: html.replace(/<[^>]*>/g,' ').replace(/\s+/g,' ').trim() };
  });
  return { jobs, pagination: {total: rows.length,page,limit,totalPages: Math.ceil(rows.length/limit)} };
}
