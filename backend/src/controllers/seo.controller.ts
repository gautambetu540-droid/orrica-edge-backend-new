import { Request, Response, NextFunction } from 'express';
import { prisma } from '../prisma/client';
import { sendSuccess, sendError } from '../utils/response';
import { getGoogleJobUrl, publishGoogleIndexingUrl } from '../services/googleIndexing.service';
import { buildBackendJobPostingJsonLd } from '../utils/jobPostingSchema';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { findFirestoreJobByLookup, listFirestoreActiveSeoJobs } from '../repositories/firestoreJobClientRepository';

const useFirestoreSeo = () => shouldReadFromFirestore('seo');

// Generate Google-compliant Schema.org JobPosting JSON-LD
export const getJobPostingJsonLd = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { slug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(slug);

    const job = useFirestoreSeo()
      ? await (async () => {
          const found = await findFirestoreJobByLookup(slug, [slug], false);
          return found && found.status === 'PUBLISHED' ? found : null;
        })()
      : await prisma.job.findFirst({
          where: {
            AND: [
              { status: 'PUBLISHED' },
              {
                OR: [
                  ...(isUuid ? [{ id: slug }] : []),
                  { slug },
                  { jobCode: slug },
                ],
              },
            ],
          },
          include: {
            client: true,
          },
        });

    if (!job) {
      sendError(res, 'Published job not found', 404);
      return;
    }

    const schema = buildBackendJobPostingJsonLd(job);
    if (!schema) {
      sendError(res, 'Job is expired or not eligible for active JobPosting schema', 410);
      return;
    }

    sendSuccess(res, { schema });
  } catch (err) {
    next(err);
  }
};

// Batch notify Google Indexing API for all active published jobs
export const indexAllActiveJobs = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const jobs = useFirestoreSeo()
      ? await listFirestoreActiveSeoJobs()
      : await prisma.job.findMany({
          where: {
            status: 'PUBLISHED',
            OR: [
              { closingDate: null },
              { closingDate: { gt: new Date() } },
            ],
          },
          select: { slug: true, jobCode: true, id: true, title: true },
        });

    const results: Array<{ slug: string; url: string; status: string; error?: string }> = [];

    for (const job of jobs) {
      const slug = job.slug || job.jobCode || job.id;
      const url = getGoogleJobUrl(slug);
      try {
        await publishGoogleIndexingUrl(url, 'URL_UPDATED');
        results.push({ slug, url, status: 'submitted' });
      } catch (err: any) {
        results.push({ slug, url, status: 'failed', error: err?.message || 'Submission error' });
      }
    }

    sendSuccess(res, { total: jobs.length, results }, 'Batch Google Indexing processed');
  } catch (err) {
    next(err);
  }
};

// Notify Google Indexing API for a single job by slug or ID
export const indexJobBySlug = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { slug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(slug);

    const job = useFirestoreSeo()
      ? await (async () => {
          const found = await findFirestoreJobByLookup(slug, [slug], false);
          return found && found.status === 'PUBLISHED' ? found : null;
        })()
      : await prisma.job.findFirst({
          where: {
            AND: [
              { status: 'PUBLISHED' },
              {
                OR: [
                  ...(isUuid ? [{ id: slug }] : []),
                  { slug },
                  { jobCode: slug },
                ],
              },
            ],
          },
        });

    if (!job) {
      sendError(res, 'Active published job not found', 404);
      return;
    }

    if (job.closingDate && new Date(job.closingDate).getTime() <= Date.now()) {
      sendError(res, 'Active published job not found', 404);
      return;
    }
    const targetSlug = job.slug || job.jobCode || job.id;
    const url = getGoogleJobUrl(targetSlug);

    try {
      await publishGoogleIndexingUrl(url, 'URL_UPDATED');
    } catch (error) {
      sendError(res, error instanceof Error ? error.message : 'Google Indexing API submission failed', 502);
      return;
    }

    sendSuccess(res, { slug: targetSlug, url, status: 'submitted' }, 'Job submitted to Google Indexing API');
  } catch (err) {
    next(err);
  }
};
