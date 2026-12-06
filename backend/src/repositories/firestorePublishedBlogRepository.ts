import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';

const publicFields = ['id','title','slug','category','excerpt','featuredImage','authorName','authorRole','readingTime','isFeatured','publishedAt','updatedAt','views','metaTitle','metaDescription','ogImage'] as const;

export async function listPublishedFirestoreBlogs(category: string, search: string, page: number, limit: number, db: Firestore = requireFirestoreDb()) {
  const snapshot = await db.collection('blogPosts').where('status', '==', 'PUBLISHED').get();
  const term = search.toLowerCase();
  const rows = snapshot.docs.map(doc => doc.data()).filter(row =>
    (!category || category === 'All Resources' || row.category === category) &&
    (!term || ['title','excerpt','category'].some(key => String(row[key] ?? '').toLowerCase().includes(term)))
  );
  rows.sort((a,b) => Number(Boolean(b.isFeatured)) - Number(Boolean(a.isFeatured)) ||
    String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')) ||
    String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')));
  return {
    posts: rows.slice((page-1)*limit,page*limit).map(row => Object.fromEntries(publicFields.map(key => [key,row[key] ?? null]))),
    pagination: { total: rows.length, page, limit, totalPages: Math.ceil(rows.length/limit) }
  };
}
