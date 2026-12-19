import { publicEntry } from '../utils/live';
import { randomUUID } from 'node:crypto';
import { FieldValue } from 'firebase-admin/firestore';
import { createFirestoreRecord } from '../repositories/firestoreCreateRepository';
import { replaceFirestoreRecord } from '../repositories/firestoreReplaceRepository';
import { deleteFirestoreBlog } from '../repositories/firestoreDeleteRepository';
import { requireFirestoreDb } from '../config/firebase';
import { findPublishedFirestoreBlog } from '../repositories/firestoreBlogDetailRepository';
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { listPublishedFirestoreBlogs } from '../repositories/firestorePublishedBlogRepository';
import {
  deleteFirestoreBlogPostDoc,
  generateFirestoreBlogPostDoc,
  listFirestoreAdminBlogs,
  updateFirestoreBlogPostDoc,
} from '../repositories/firestoreJobClientRepository';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { prisma } from '../prisma/client';
import { cache } from '../utils/cache';
import { sendSuccess, sendError } from '../utils/response';

const blogPostSchema = z.object({
  title: z.string().min(5).max(200),
  slug: z.string().min(3).max(220).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Slug must contain lowercase letters, numbers and hyphens only'),
  category: z.string().min(2).max(100),
  excerpt: z.string().min(10).max(500),
  contentMarkdown: z.string().min(20),
  featuredImage: z.string().url().or(z.string().min(3)),
  authorName: z.string().min(1).max(150).default('Orrica Edge Career Editorial Team'),
  authorRole: z.string().min(1).max(150).default('Career Insights & Recruitment'),
  readingTime: z.string().min(1).max(50).default('8 min read'),
  isFeatured: z.boolean().default(false),
  status: z.enum(['DRAFT', 'PUBLISHED']).default('DRAFT'),
  metaTitle: z.string().max(200).optional(),
  metaDescription: z.string().max(500).optional(),
  ogImage: z.string().url().or(z.string().min(3)).optional(),
});

const blogPostUpdateSchema = blogPostSchema.partial();
const emulatorBlogWrites = () => process.env.NODE_ENV !== 'production' &&
  process.env.FIRESTORE_BLOG_WRITE_ENABLED === 'true' &&
  /^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') &&
  (process.env.FIREBASE_PROJECT_ID || '').startsWith('demo-');

const blogWriteConflict = (err: unknown, res: Response) => {
  if (err instanceof Error && ['Unique constraint violation','Version conflict','Document already exists'].includes(err.message)) {
    sendError(res, 'Article conflict. Refresh and retry.', 409);
    return true;
  }
  return false;
};

const normalizeBlogPayload = (body: any) => {
  const input = { ...body };

  if (input.contentMarkdown == null && input.content != null) input.contentMarkdown = input.content;
  if (input.featuredImage == null && input.imageUrl != null) input.featuredImage = input.imageUrl;
  if (input.readingTime == null && input.readTime != null) input.readingTime = input.readTime;

  if (input.authorName == null && input.author != null) {
    input.authorName =
      typeof input.author === 'string'
        ? input.author
        : input.author?.name || 'Orrica Edge Career Editorial Team';
  }

  if (typeof input.status === 'string') {
    const status = input.status.toUpperCase();
    input.status = status === 'PUBLISHED' || status === 'PUBLISH' ? 'PUBLISHED' : 'DRAFT';
  }

  if (input.isFeatured == null && input.featured != null) {
    input.isFeatured = Boolean(input.featured);
  }

  delete input.id;
  delete input.views;
  delete input.publishedDate;
  delete input.updatedDate;
  delete input.createdAt;
  delete input.updatedAt;
  delete input.author;

  return input;
};

const invalidateBlogCaches = (slug?: string) => {
  cache.del('blogs:');
  if (slug) cache.del(`blog:slug:${slug}`);
};

type CachedBlogResult = {
  post: { id: string };
  relatedPosts: unknown[];
};

export const getBlogPosts = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { category, search, page = '1', limit = '12' } = req.query;
    const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
    const limitNum = Math.min(50, Math.max(1, parseInt(limit as string, 10) || 12));
    const skip = (pageNum - 1) * limitNum;

    const categoryValue = typeof category === 'string' ? category.trim() : '';
    const searchValue = typeof search === 'string' ? search.trim() : '';
    if (
      shouldReadFromFirestore('blogs') ||
      (process.env.NODE_ENV !== 'production' && process.env.FIRESTORE_BLOG_LIST_ENABLED === 'true')
    ) {
      const cacheKey = `blogs:${categoryValue || 'all'}:${searchValue}:${pageNum}:${limitNum}`;
      const shared = await publicEntry('blogs', cacheKey);
      const cached = (shared ? shared.value : cache.get(cacheKey));
      if (cached) {
        sendSuccess(res, cached);
        return;
      }
      const result = await listPublishedFirestoreBlogs(categoryValue, searchValue, pageNum, limitNum);
      if (shared) shared.save(result, 120); else cache.set(cacheKey, result, 120);
      sendSuccess(res, result);
      return;
    }
    const cacheKey = `blogs:${categoryValue || 'all'}:${searchValue}:${pageNum}:${limitNum}`;

    const shared = await publicEntry('blogs', cacheKey);
    const cached = (shared ? shared.value : cache.get(cacheKey));
    if (cached) {
      sendSuccess(res, cached);
      return;
    }

    const where: any = { status: 'PUBLISHED' };
    if (categoryValue && categoryValue !== 'All Resources') where.category = categoryValue;

    if (searchValue) {
      where.OR = [
        { title: { contains: searchValue, mode: 'insensitive' } },
        { excerpt: { contains: searchValue, mode: 'insensitive' } },
        { category: { contains: searchValue, mode: 'insensitive' } },
      ];
    }

    const [total, posts] = await Promise.all([
      prisma.blogPost.count({ where }),
      prisma.blogPost.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: [{ isFeatured: 'desc' }, { publishedAt: 'desc' }, { createdAt: 'desc' }],
        select: {
          id: true,
          title: true,
          slug: true,
          category: true,
          excerpt: true,
          featuredImage: true,
          authorName: true,
          authorRole: true,
          readingTime: true,
          isFeatured: true,
          publishedAt: true,
          updatedAt: true,
          views: true,
          metaTitle: true,
          metaDescription: true,
          ogImage: true,
        },
      }),
    ]);

    const result = {
      posts,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    };

    if (shared) shared.save(result, 120); else cache.set(cacheKey, result, 120);
    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

export const getAdminBlogPosts = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    if (
      shouldReadFromFirestore('blogs') ||
      (process.env.NODE_ENV !== 'production' && process.env.FIRESTORE_ADMIN_BLOG_LIST_ENABLED === 'true')
    ) {
      const posts = await listFirestoreAdminBlogs();
      sendSuccess(res, { posts, pagination: { total: posts.length, page: 1, limit: posts.length || 1, totalPages: 1 } });
      return;
    }
    const posts = await prisma.blogPost.findMany({
      orderBy: [{ updatedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        slug: true,
        category: true,
        excerpt: true,
        contentMarkdown: true,
        featuredImage: true,
        authorName: true,
        authorRole: true,
        readingTime: true,
        isFeatured: true,
        status: true,
        publishedAt: true,
        views: true,
        metaTitle: true,
        metaDescription: true,
        ogImage: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    sendSuccess(res, {
      posts,
      pagination: {
        total: posts.length,
        page: 1,
        limit: posts.length || 1,
        totalPages: 1,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getBlogPostBySlug = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { slug } = req.params;
    if (
      shouldReadFromFirestore('blogs') ||
      (process.env.NODE_ENV !== 'production' && process.env.FIRESTORE_BLOG_DETAIL_ENABLED === 'true')
    ) {
      const cacheKey = `blog:slug:${slug}`;
      const shared = await publicEntry('blogs', cacheKey);
      const cached = (shared ? shared.value : cache.get(cacheKey)) as CachedBlogResult | undefined;
      if (cached) {
        if (cached.post?.id) {
          void requireFirestoreDb()
            .collection(FIRESTORE_COLLECTIONS.blogPosts)
            .doc(cached.post.id)
            .update({ views: FieldValue.increment(1) })
            .catch(() => {});
        }
        sendSuccess(res, cached);
        return;
      }
      const result = await findPublishedFirestoreBlog(slug);
      if (!result) { sendError(res, 'Article not found', 404); return; }
      if (shared) shared.save(result, 180); else cache.set(cacheKey, result, 180);
      if (result.post?.id) {
        void requireFirestoreDb()
          .collection(FIRESTORE_COLLECTIONS.blogPosts)
          .doc(String(result.post.id))
          .update({ views: FieldValue.increment(1) })
          .catch(() => {});
      }
      sendSuccess(res, result);
      return;
    }
    const cacheKey = `blog:slug:${slug}`;
    const shared = await publicEntry('blogs', cacheKey);
    const cached = (shared ? shared.value : cache.get(cacheKey)) as CachedBlogResult | undefined;

    if (cached) {
      if (cached.post?.id) {
        // View counts must not change the content modification date used by the sitemap.
        prisma.$executeRaw`UPDATE "blog_posts" SET "views" = "views" + 1 WHERE "id" = ${cached.post.id}`.catch(() => {});
      }
      sendSuccess(res, cached);
      return;
    }

    const post = await prisma.blogPost.findFirst({
      where: { slug, status: 'PUBLISHED' },
    });

    if (!post) {
      sendError(res, 'Article not found', 404);
      return;
    }

    const relatedPosts = await prisma.blogPost.findMany({
      where: {
        id: { not: post.id },
        status: 'PUBLISHED',
        category: post.category,
      },
      take: 3,
      orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
      select: {
        id: true,
        title: true,
        slug: true,
        category: true,
        excerpt: true,
        featuredImage: true,
        readingTime: true,
        publishedAt: true,
      },
    });

    const result = { post, relatedPosts };
    if (shared) shared.save(result, 180); else cache.set(cacheKey, result, 180);

    // View counts must not change the content modification date used by the sitemap.
    prisma.$executeRaw`UPDATE "blog_posts" SET "views" = "views" + 1 WHERE "id" = ${post.id}`.catch(() => {});

    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

export const createBlogPost = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const data = blogPostSchema.parse(normalizeBlogPayload(req.body));

    if (shouldReadFromFirestore('blogs')) {
      const post = await generateFirestoreBlogPostDoc(data);
      invalidateBlogCaches();
      sendSuccess(
        res,
        { post },
        data.status === 'PUBLISHED' ? 'Article published successfully' : 'Article saved as draft',
        201
      );
      return;
    }

    if (emulatorBlogWrites()) {
      const now = new Date().toISOString();
      const post = { ...data, id: randomUUID(), views: 0, createdAt: now, updatedAt: now,
        publishedAt: data.status === 'PUBLISHED' ? now : null, metaTitle: data.metaTitle ?? null,
        metaDescription: data.metaDescription ?? null, ogImage: data.ogImage ?? null };
      await createFirestoreRecord(requireFirestoreDb(), 'blogPost', post);
      invalidateBlogCaches();
      sendSuccess(res, {post}, 'Article saved successfully', 201);
      return;
    }
    const existingSlug = await prisma.blogPost.findUnique({
      where: { slug: data.slug },
      select: { id: true },
    });

    if (existingSlug) {
      sendError(res, 'An article with this slug already exists.', 409);
      return;
    }

    const newPost = await prisma.blogPost.create({
      data: {
        ...data,
        publishedAt: data.status === 'PUBLISHED' ? new Date() : null,
      },
    });

    invalidateBlogCaches();
    sendSuccess(
      res,
      { post: newPost },
      data.status === 'PUBLISHED' ? 'Article published successfully' : 'Article saved as draft',
      201
    );
  } catch (err) {
    if (blogWriteConflict(err,res)) return;
    if (err instanceof z.ZodError) {
      sendError(res, 'Invalid article data.', 400, 'VALIDATION_ERROR', err.issues);
      return;
    }
    next(err);
  }
};

export const updateBlogPost = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const updateData = blogPostUpdateSchema.parse(normalizeBlogPayload(req.body));

    if (shouldReadFromFirestore('blogs')) {
      const { existing, post } = await updateFirestoreBlogPostDoc(id, updateData);
      invalidateBlogCaches(String(existing.slug || ''));
      if (post.slug && post.slug !== existing.slug) invalidateBlogCaches(String(post.slug));
      sendSuccess(
        res,
        { post },
        post.status === 'PUBLISHED' ? 'Article published successfully' : 'Article updated successfully'
      );
      return;
    }

    if (emulatorBlogWrites()) {
      if (!id || id.includes('/') || id === '.' || id === '..') { sendError(res,'Article not found',404); return; }
      const db = requireFirestoreDb();
      const existing = (await db.collection('blogPosts').doc(id).get()).data();
      if (!existing || existing.id !== id) { sendError(res,'Article not found',404); return; }
      const now = new Date(Math.max(Date.now(), Date.parse(existing.updatedAt) + 1)).toISOString();
      const post = {...existing,...updateData,id,updatedAt:now,
        publishedAt: updateData.status === 'DRAFT' ? null : updateData.status === 'PUBLISHED' && existing.status !== 'PUBLISHED' ? now : existing.publishedAt};
      await replaceFirestoreRecord(db,'blogPost',id,post,existing.updatedAt);
      invalidateBlogCaches(existing.slug);
      invalidateBlogCaches(post.slug);
      sendSuccess(res,{post},'Article updated successfully');
      return;
    }
    const existing = await prisma.blogPost.findUnique({ where: { id } });
    if (!existing) {
      sendError(res, 'Article not found', 404);
      return;
    }

    if (updateData.slug && updateData.slug !== existing.slug) {
      const slugOwner = await prisma.blogPost.findUnique({
        where: { slug: updateData.slug },
        select: { id: true },
      });

      if (slugOwner && slugOwner.id !== id) {
        sendError(res, 'An article with this slug already exists.', 409);
        return;
      }
    }

    const data: any = { ...updateData };

    if (updateData.status === 'PUBLISHED' && existing.status !== 'PUBLISHED') {
      data.publishedAt = new Date();
    } else if (updateData.status === 'DRAFT') {
      data.publishedAt = null;
    }

    const post = await prisma.blogPost.update({
      where: { id },
      data,
    });

    invalidateBlogCaches(existing.slug);
    if (post.slug !== existing.slug) invalidateBlogCaches(post.slug);

    sendSuccess(
      res,
      { post },
      post.status === 'PUBLISHED' ? 'Article published successfully' : 'Article updated successfully'
    );
  } catch (err) {
    if (blogWriteConflict(err,res)) return;
    if (err instanceof z.ZodError) {
      sendError(res, 'Invalid article data.', 400, 'VALIDATION_ERROR', err.issues);
      return;
    }
    next(err);
  }
};

export const deleteBlogPost = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;

    if (shouldReadFromFirestore('blogs')) {
      const existing = await deleteFirestoreBlogPostDoc(id);
      invalidateBlogCaches(String(existing.slug || ''));
      sendSuccess(res, null, 'Article deleted successfully');
      return;
    }

    if (emulatorBlogWrites()) {
      if (!id || id.includes('/') || id === '.' || id === '..') { sendError(res,'Article not found',404); return; }
      const db = requireFirestoreDb();
      const existing = (await db.collection('blogPosts').doc(id).get()).data();
      if (!existing || existing.id !== id) { sendError(res,'Article not found',404); return; }
      await deleteFirestoreBlog(db,id,existing.updatedAt);
      invalidateBlogCaches(existing.slug);
      sendSuccess(res,null,'Article deleted successfully');
      return;
    }
    const existing = await prisma.blogPost.findUnique({
      where: { id },
      select: { id: true, slug: true },
    });

    if (!existing) {
      sendError(res, 'Article not found', 404);
      return;
    }

    await prisma.blogPost.delete({ where: { id } });
    invalidateBlogCaches(existing.slug);
    sendSuccess(res, null, 'Article deleted successfully');
  } catch (err) {
    next(err);
  }
};
