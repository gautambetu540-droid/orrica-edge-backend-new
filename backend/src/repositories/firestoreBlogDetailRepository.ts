import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';

export async function findPublishedFirestoreBlog(slug: string, db: Firestore = requireFirestoreDb()) {
  const collection = db.collection('blogPosts');
  const matches = await collection.where('slug','==',slug).get();
  const post = matches.docs.map(doc => doc.data()).find(row => row.status === 'PUBLISHED');
  if (!post) return null;
  const related = await collection.where('category','==',post.category).get();
  const fields = ['id','title','slug','category','excerpt','featuredImage','readingTime','publishedAt'];
  const relatedPosts = related.docs.map(doc => doc.data())
    .filter(row => row.id !== post.id && row.status === 'PUBLISHED')
    .sort((a,b) => String(b.publishedAt ?? '').localeCompare(String(a.publishedAt ?? '')) || String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
    .slice(0,3).map(row => Object.fromEntries(fields.map(key => [key,row[key] ?? null])));
  return {post,relatedPosts};
}
