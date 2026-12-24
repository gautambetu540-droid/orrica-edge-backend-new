import { publicJob, scopedJob } from '../utils/confidentialClient';
import { publicEntry } from '../utils/live';
import { getProductionWritePauseState } from '../middlewares/production-write-pause.middleware';
import { findFirestorePublicJob } from '../repositories/firestorePublicJobDetailRepository';
import { listFirestorePublicJobs } from '../repositories/firestorePublicJobRepository';
import { listFirestoreSitemapJobs } from '../repositories/firestoreJobSitemapRepository';
import {
  createFirestoreModelDoc,
  fetchDocsByIds,
  updateFirestoreModelDoc,
} from '../repositories/firestoreCoreRepository';
import {
  deleteFirestoreJobWithCascade,
  findFirestoreJobByLookup,
  incrementFirestoreJobView,
  listFirestoreJobs,
  resolveOrCreateFirestoreClientId,
} from '../repositories/firestoreJobClientRepository';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { notifyJobUrlUpdated, notifyJobUrlDeleted } from '../services/googleIndexing.service';
import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client';
import { cache } from '../utils/cache';
import { sendSuccess, sendError } from '../utils/response';
import { generateJobCode } from '../utils/codeGenerators';


const parseExperienceRange = (value: unknown): { min: number; max: number } | null => {
  if (typeof value !== 'string') return null;

  const text = value.trim();

  if (/^0\s*[-–]\s*6 months?$/i.test(text)) return { min: 0, max: 0.5 };
  if (/^6 months?\s*[-–]\s*1 year$/i.test(text)) return { min: 0.5, max: 1 };
  if (/^10\+ years?$/i.test(text)) return { min: 10, max: 60 };
  const range = text.match(
    /(\d+(?:\.\d+)?)\s*(?:-|–|—|to)\s*(\d+(?:\.\d+)?)/i,
  );

  if (range) {
    return {
      min: Number(range[1]),
      max: Number(range[2]),
    };
  }

  const plus = text.match(/(\d+(?:\.\d+)?)\s*\+/i);

  if (plus) {
    const min = Number(plus[1]);
    return {
      min,
      max: min,
    };
  }

  if (/fresher/i.test(text)) {
    return {
      min: 0,
      max: 0,
    };
  }

  return null;
};

const parseSalaryRange = (value: unknown): { min: number; max: number } | null => {
  if (typeof value !== 'string') return null;

  const text = value.replace(/,/g, '').trim();

  if (/variable|incentive/i.test(text)) return null;
  const numbers = text.match(/\d+(?:\.\d+)?/g);

  if (!numbers || numbers.length < 2) return null;

  const parsed = numbers
    .slice(0, 2)
    .map((number) => Number(number))
    .filter((number) => Number.isFinite(number));

  if (parsed.length < 2) return null;

  return {
    min: parsed[0],
    max: parsed[1],
  };
};

const normalizeJobNumericFields = (body: Record<string, any>) => {
  const experienceFromText = parseExperienceRange(body.experienceText);
  const salaryFromText = parseSalaryRange(body.salaryText);

  const experienceMin =
    body.experienceMin !== undefined &&
    body.experienceMin !== null &&
    body.experienceMin !== ''
      ? Number(body.experienceMin)
      : undefined;

  const experienceMax =
    body.experienceMax !== undefined &&
    body.experienceMax !== null &&
    body.experienceMax !== ''
      ? Number(body.experienceMax)
      : undefined;

  const salaryMin =
    body.salaryMin !== undefined &&
    body.salaryMin !== null &&
    body.salaryMin !== ''
      ? Number(body.salaryMin)
      : undefined;

  const salaryMax =
    body.salaryMax !== undefined &&
    body.salaryMax !== null &&
    body.salaryMax !== ''
      ? Number(body.salaryMax)
      : undefined;

  return {
    experienceMin:
      experienceFromText && (!Number.isFinite(experienceMin) || experienceMin === 0)
        ? experienceFromText.min
        : experienceMin,
    experienceMax:
      experienceFromText && (!Number.isFinite(experienceMax) || experienceMax === 0)
        ? experienceFromText.max
        : experienceMax,
    salaryMin:
      salaryFromText && (!Number.isFinite(salaryMin) || salaryMin === 0)
        ? salaryFromText.min
        : salaryMin,
    salaryMax:
      salaryFromText && (!Number.isFinite(salaryMax) || salaryMax === 0)
        ? salaryFromText.max
        : salaryMax,
  };
};

const createJobSchema = z.object({
  title: z.string().trim().min(3),
  clientId: z.string().uuid().nullable().optional(),
  processName: z.string().trim().max(160).nullable().optional(),
  // These fields are optional in the Job Editor UI. Keep safe backend defaults
  // so a valid candidate-facing job is not rejected just because the editor
  // does not expose department/category as required inputs.
  department: z.string().trim().min(2).default('Operations'),
  category: z.string().trim().min(2).default('General'),
  location: z.string().trim().min(2),
  workMode: z.enum(['WORK_FROM_OFFICE', 'HYBRID', 'REMOTE']).default('WORK_FROM_OFFICE'),
  employmentType: z.enum(['FULL_TIME', 'PART_TIME', 'CONTRACT', 'INTERNSHIP']).default('FULL_TIME'),
  minimumEnglish: z.enum(['Basic','Elementary','Intermediate','Upper Intermediate','Advanced','Proficient']).nullable().optional(),
  experienceMin: z.coerce.number().min(0).default(0),
  experienceMax: z.coerce.number().min(0).default(3),
  salaryMin: z.coerce.number().optional(),
  salaryMax: z.coerce.number().optional(),
  salaryText: z.string().optional(),
  vacancies: z.coerce.number().int().min(1).default(1),
  skills: z.array(z.string()).default([]),
  hiringProcess: z.array(z.object({
    title: z.string().trim().min(1),
    description: z.string().optional().default(''),
  })).default([]),
  faqs: z.array(z.object({
    question: z.string().trim().min(1),
    answer: z.string().optional().default(''),
  })).default([]),
  contentHtml: z.string().trim().min(10),
  status: z.enum(['DRAFT', 'PUBLISHED', 'PAUSED', 'FILLED', 'CLOSED', 'ARCHIVED']).default('DRAFT'),
  closingDate: z.coerce.date().optional().nullable(),
});

const slugify = (text: string): string => {
  return text
    .replace(/\s*\(copy(?:\s*\d+)?\)\s*$/i, '')
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/-copy(?:-\d+)?$/i, '')
    .replace(/^-+|-+$/g, '');
};

const buildJobLookupAliases = (slugParam: string): string[] => {
  const aliases = new Set<string>([slugParam]);
  const oeMatch = slugParam.match(/(?:^|-)oe-(\d{4})-(\d+)$/i);
  if (oeMatch) {
    const year = oeMatch[1];
    const num = parseInt(oeMatch[2], 10);
    if (!Number.isNaN(num)) {
      aliases.add(`OE-${year}-${String(num).padStart(5, '0')}`);
      aliases.add(`OE-${year}-${String(num).padStart(3, '0')}`);
      aliases.add(`OE-${year}-${String(num)}`);
    }
  }
  return Array.from(aliases);
};

// 1. Get Public / Filtered Jobs (Cached & Lean Field Selection)
export const getJobs = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const {
      search,
      department,
      category,
      location,
      workMode,
      employmentType,
      status = 'PUBLISHED',
      fields,
      page = '1',
      limit = '10',
    } = req.query;

    const isSitemap = fields === 'sitemap' || req.path === '/sitemap' || req.originalUrl?.includes('/jobs/sitemap');

    if (isSitemap) {
      if (
        shouldReadFromFirestore('jobs') ||
        (process.env.NODE_ENV !== 'production' && process.env.FIRESTORE_JOB_SITEMAP_ENABLED === 'true')
      ) {
        const sitemapCacheKey = 'jobs:sitemap';
        const cachedSitemap = cache.get(sitemapCacheKey);
        if (cachedSitemap) {
          sendSuccess(res, cachedSitemap);
          return;
        }
        const sitemapResult = await listFirestoreSitemapJobs();
        cache.set(sitemapCacheKey, sitemapResult, 300);
        sendSuccess(res, sitemapResult);
        return;
      }
      const sitemapCacheKey = 'jobs:sitemap';
      const cachedSitemap = cache.get(sitemapCacheKey);
      if (cachedSitemap) {
        sendSuccess(res, cachedSitemap);
        return;
      }

      const now = new Date();
      const sitemapJobs = await prisma.job.findMany({
        where: {
          status: 'PUBLISHED',
          OR: [
            { closingDate: null },
            { closingDate: { gt: now } },
          ],
        },
        orderBy: { updatedAt: 'desc' },
        select: {
          id: true,
          jobCode: true,
          title: true,
          slug: true,
          location: true,
          status: true,
          publishedAt: true,
          closingDate: true,
          updatedAt: true,
        },
      });

      const sitemapResult = {
        jobs: sitemapJobs,
        total: sitemapJobs.length,
      };

      cache.set(sitemapCacheKey, sitemapResult, 300);
      sendSuccess(res, sitemapResult);
      return;
    }

    const pageNum = Math.max(1, parseInt(page as string, 10));
    const limitNum = Math.min(100, Math.max(1, parseInt(limit as string, 10)));
    const skip = (pageNum - 1) * limitNum;

    const userRole = req.query.public === 'true' ? undefined : req.user?.role;
    res.set('Cache-Control', 'private, no-store');
    const currentUserId = req.user?.userId;
    const isAdmin = userRole === 'ADMIN' || userRole === 'SUPER_ADMIN' || userRole === 'SUB_ADMIN';
    const isRecruiter = userRole === 'RECRUITER' || userRole === 'FREELANCE_RECRUITER';
    const isTeamLeader = userRole === 'TEAM_LEADER';
    const isStaff = isAdmin || isRecruiter || isTeamLeader;

    if (!isStaff && process.env.NODE_ENV !== 'production' && process.env.FIRESTORE_JOB_LIST_ENABLED === 'true') {
      const result = await listFirestorePublicJobs({search,department,category,location,workMode,employmentType}, pageNum || 1, limitNum || 10);
      sendSuccess(res, { ...result, jobs: result.jobs.map(publicJob) });
      return;
    }

    const scope = isAdmin ? req.user!.role : isRecruiter ? `recruiter:${currentUserId}` : isTeamLeader ? `tl:${currentUserId}` : 'public';
    const includeClosed = req.query.includeClosed === 'true';
    const cacheKey = `jobs:confidential-v2:${scope}:${includeClosed ? 'directory' : 'active'}:${search || ''}:${department || ''}:${category || ''}:${location || ''}:${workMode || ''}:${employmentType || ''}:${isStaff ? (status || 'PUBLISHED') : 'PUBLISHED'}:${req.query.assignedOnly || ''}:${pageNum}:${limitNum}`;
    const shared = scope === 'public' ? await publicEntry('jobs', cacheKey) : null;
    const cachedData = isStaff ? null : (shared ? shared.value : cache.get(cacheKey));
    if (cachedData && (isStaff || !(cachedData as any).jobs?.some((job: any) =>
      job.closingDate && new Date(job.closingDate).getTime() <= Date.now()))) {
      sendSuccess(res, { ...cachedData as any, jobs: (cachedData as any).jobs.map(publicJob) });
      return;
    }

    if (shouldReadFromFirestore('jobs')) {
      const result = await listFirestoreJobs({
        search: typeof search === 'string' ? search : undefined,
        department: typeof department === 'string' ? department : undefined,
        category: typeof category === 'string' ? category : undefined,
        location: typeof location === 'string' ? location : undefined,
        workMode: typeof workMode === 'string' ? workMode : undefined,
        employmentType: typeof employmentType === 'string' ? employmentType : undefined,
        status: typeof status === 'string' ? status : 'PUBLISHED',
        assignedOnly: isRecruiter || req.query.assignedOnly === 'true',
        page: pageNum || 1,
        limit: limitNum || 10,
        userRole,
        currentUserId,
      });
      const sanitized = { ...result, jobs: result.jobs.map((job: any) => scopedJob(job, userRole)) };
      if (shared) shared.save(sanitized, 60); else if (!isStaff) cache.set(cacheKey, sanitized, 60);
      sendSuccess(res, sanitized);
      return;
    }

    const where: any = {};
    if (isStaff) {
      if (status && status !== 'ALL') {
        where.status = includeClosed && status === 'PUBLISHED' ? { in: ['PUBLISHED', 'CLOSED'] } : status as any;
      }
    } else {
      const active = { status: 'PUBLISHED', OR: [{ closingDate: null }, { closingDate: { gt: new Date() } }] };
      where.AND = [includeClosed
        ? { OR: [active, { status: 'CLOSED', publishedAt: { not: null } }] }
        : active];
    }

    if (isRecruiter && currentUserId) {
      where.assignedRecruiters = { some: { id: currentUserId } };
    } else if (req.query.assignedOnly === 'true' && isTeamLeader && currentUserId) {
      where.assignedRecruiters = {
        some: {
          OR: [
            { id: currentUserId },
            { teamLeaderId: currentUserId },
          ],
        },
      };
    }

    if (search) {
      where.OR = [
        { title: { contains: search as string, mode: 'insensitive' } },
        { location: { contains: search as string, mode: 'insensitive' } },
        { department: { contains: search as string, mode: 'insensitive' } },
        { skills: { has: search as string } },
      ];
    }

    if (department) where.department = department as string;
    if (category) where.category = category as string;
    if (location) where.location = { contains: location as string, mode: 'insensitive' };
    if (workMode) where.workMode = workMode as any;
    if (employmentType) where.employmentType = employmentType as any;

    const [total, jobs] = await Promise.all([
      prisma.job.count({ where }),
      prisma.job.findMany({
        where,
        skip,
        take: limitNum,
        orderBy: { publishedAt: 'desc' },
        // LEAN SELECT: Never return huge contentHtml on list endpoints!
        select: {
          id: true,
          jobCode: true,
          title: true,
          slug: true,
          department: true,
          category: true,
          location: true,
          workMode: true,
          employmentType: true,
          minimumEnglish: true,
          experienceMin: true,
          experienceMax: true,
          salaryText: true,
          salaryMin: true, salaryMax: true,
          vacancies: true,
          skills: true,
          contentHtml: true,
          hiringProcess: true,
          faqs: true,
          status: true,
          views: true,
          publishedAt: true,
          closingDate: true,
          createdAt: true,
          processName: true,
          client: {
            select: { id: true, companyName: true },
          },
        },
      }),
    ]);

    const mappedJobs = jobs.map((j) => {
      const cleanDesc = (j.contentHtml || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      return {
        ...scopedJob(j, userRole, isRecruiter),
        descriptionHtml: j.contentHtml || '',
        description: cleanDesc,
      };
    });

    const result = {
      jobs: mappedJobs,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    };

    // Cache result for 60 seconds
    if (shared) shared.save(result, 60); else if (!isStaff) cache.set(cacheKey, result, 60);

    sendSuccess(res, result);
  } catch (err) {
    next(err);
  }
};

// 2. Get Single Job by Slug (Full Details)
// Keep the live total separate from the cached job content. Applications are unique per job and candidate.
export const getAppliedCount = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const job = await prisma.job.findFirst({
      where: { id: req.params.id, status: { in: ['PUBLISHED', 'FILLED', 'CLOSED', 'ARCHIVED'] } },
      select: { _count: { select: { applications: true } } },
    });
    res.set('Cache-Control', 'no-store');
    if (!job) return void sendError(res, 'Job not found', 404);
    sendSuccess(res, { appliedCount: job._count.applications });
  } catch (err) {
    next(err);
  }
};

export const getJobBySlug = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { slug } = req.params;

    const userRole = req.query.public === 'true' ? undefined : req.user?.role;
    res.set('Cache-Control', 'private, no-store');
    const isAdmin = userRole === 'ADMIN' || userRole === 'SUPER_ADMIN' || userRole === 'SUB_ADMIN';
    const isRecruiter = userRole === 'RECRUITER' || userRole === 'FREELANCE_RECRUITER';
    const isStaff = isAdmin || isRecruiter || userRole === 'TEAM_LEADER';
    if (!isStaff && process.env.NODE_ENV !== 'production' && process.env.FIRESTORE_JOB_DETAIL_ENABLED === 'true') {
      const job = await findFirestorePublicJob(slug, buildJobLookupAliases(slug));
      if (!job) { sendError(res, 'Job not found', 404); return; }
      sendSuccess(res, { job: publicJob(job) });
      return;
    }
    const scope = isAdmin ? req.user!.role : isStaff ? `staff:${req.user!.userId}` : 'public';
    const cacheKey = `job:slug:confidential-v2:${slug}:${scope}`;
    const shared = scope === 'public' ? await publicEntry('jobs', cacheKey) : null;
    const cachedJob = (isStaff ? null : shared ? shared.value : cache.get(cacheKey)) as unknown as ({ id: string } & Record<string, unknown>) | null;
    if (cachedJob) {
      if (getProductionWritePauseState() !== 'open') {
        sendSuccess(res, { job: publicJob(cachedJob) });
        return;
      }
      if (shouldReadFromFirestore('jobs')) {
        void incrementFirestoreJobView(cachedJob.id);
      } else {
        // View counts must not change the content modification date used by the sitemap.
        prisma.$executeRaw`UPDATE "jobs" SET "views" = "views" + 1 WHERE "id" = ${cachedJob.id}`.catch(() => {});
      }
      sendSuccess(res, { job: publicJob(cachedJob) });
      return;
    }

    if (shouldReadFromFirestore('jobs')) {
      const formattedJob = await findFirestoreJobByLookup(slug, buildJobLookupAliases(slug), isStaff);
      if (!formattedJob) {
        sendError(res, 'Job not found', 404);
        return;
      }
      const sanitized = scopedJob(formattedJob, userRole);
      if (shared) shared.save(sanitized, 120); else if (!isStaff) cache.set(cacheKey, sanitized, 120);
      if (getProductionWritePauseState() === 'open') {
        void incrementFirestoreJobView(String(formattedJob.id));
      }
      sendSuccess(res, { job: sanitized });
      return;
    }

    const lookupValues = buildJobLookupAliases(slug);
    const job = await prisma.job.findFirst({
      where: {
        AND: [
          {
            OR: [
              { slug: { in: lookupValues } },
              { id: slug },
              { jobCode: { in: lookupValues } },
            ],
          },
          ...(isRecruiter ? [{ assignedRecruiters: { some: { id: req.user!.userId } } }] : []),
          ...(isStaff ? [] : [{ status: { in: ['PUBLISHED', 'FILLED', 'CLOSED', 'ARCHIVED'] as ('PUBLISHED' | 'FILLED' | 'CLOSED' | 'ARCHIVED')[] } }]),
        ],
      },
      include: {
        client: {
          select: { id: true, companyName: true, industry: true, website: true },
        },
      },
    });

    if (!job) {
      sendError(res, 'Job not found', 404);
      return;
    }

    const cleanDesc = (job.contentHtml || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
    const formattedJob = {
      ...scopedJob(job, userRole, isRecruiter),
      descriptionHtml: job.contentHtml || '',
      description: cleanDesc,
    };

    // Cache single job for 120 seconds
    if (shared) shared.save(formattedJob, 120); else if (!isStaff) cache.set(cacheKey, formattedJob, 120);

    // Asynchronous view increment (Fire and forget)
    if (getProductionWritePauseState() === 'open') {
      // View counts must not change the content modification date used by the sitemap.
      prisma.$executeRaw`UPDATE "jobs" SET "views" = "views" + 1 WHERE "id" = ${job.id}`.catch(() => {});
    }

    sendSuccess(res, { job: formattedJob });
  } catch (err) {
    next(err);
  }
};

// 3. Create Job (Admin / Recruiter) - Invalidates Cache
export const createJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const body = req.body || {};
    const normalized = normalizeJobNumericFields(body);

    // The editor can store the rich-text content under description/descriptionHtml
    // while contentHtml is empty. Normalize those equivalent fields before Zod
    // validation so the API accepts the editor's actual payload shape.
    const contentHtml = String(
      body.contentHtml ||
      body.descriptionHtml ||
      body.description ||
      ''
    ).trim();

    const department =
      String(body.department || '').trim() || 'Operations';

    const category =
      String(body.category || '').trim() || 'General';

    const data = createJobSchema.parse({
      ...body,
      department,
      category,
      contentHtml,
      ...(normalized.experienceMin !== undefined
        ? { experienceMin: normalized.experienceMin }
        : {}),
      ...(normalized.experienceMax !== undefined
        ? { experienceMax: normalized.experienceMax }
        : {}),
      ...(normalized.salaryMin !== undefined
        ? { salaryMin: normalized.salaryMin }
        : {}),
      ...(normalized.salaryMax !== undefined
        ? { salaryMax: normalized.salaryMax }
        : {}),
    });

    const userId = req.user!.userId;
    if (data.clientId && (req.user!.role !== "SUPER_ADMIN" || !(await prisma.user.findFirst({ where: { id: userId, role: "SUPER_ADMIN", isActive: true }, select: { id: true } })))) {
      sendError(res, "Only Super Admin may assign a client.", 403); return;
    }
    if (data.clientId && !(await prisma.client.findUnique({ where: { id: data.clientId }, select: { id: true } }))) {
      sendError(res, "Selected client not found", 404); return;
    }

    if (data.status === 'PUBLISHED' && data.closingDate && data.closingDate.getTime() <= Date.now()) {
      sendError(res, 'Choose a future closing date before publishing.', 400);
      return;
    }
    if (data.salaryMin && data.salaryMax && data.salaryMin > data.salaryMax) {
      sendError(res, 'Minimum salary cannot exceed maximum salary.', 400);
      return;
    }
    data.skills = [...new Set(data.skills.map(skill => skill.trim()).filter(Boolean))];
    const baseSlug = slugify(data.title);

    // jobCode is UNIQUE in Prisma / Firestore. Retry only on a jobCode race.
    let newJob: any;

    if (shouldReadFromFirestore('jobs')) {
      const clientMap = await fetchDocsByIds(FIRESTORE_COLLECTIONS.clients, data.clientId ? [data.clientId] : []);
      if (data.clientId && !clientMap.has(data.clientId)) {
        sendError(res, 'Selected client not found', 404);
        return;
      }
      const jobCode = await generateJobCode();
      const slug = `${baseSlug}-${jobCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;
      const now = new Date();
      const defaultClosing = data.closingDate ?? (data.status === 'PUBLISHED' ? new Date(now.getTime() + 30 * 86400_000) : null);
      newJob = await createFirestoreModelDoc('job', {
        ...data,
        jobCode,
        slug,
        createdById: userId,
        views: 0,
        languages: body.languages || ['English', 'Hindi'],
        eligibilityCriteria: body.eligibilityCriteria ?? null,
        requirements: body.requirements ?? null,
        applicationQuestions: body.applicationQuestions ?? null,
        metaTitle: body.metaTitle ?? null,
        metaDescription: body.metaDescription ?? null,
        publishedAt: data.status === 'PUBLISHED' ? now : null,
        closingDate: defaultClosing,
      });
    } else {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const jobCode = await generateJobCode();
        const slug = `${baseSlug}-${jobCode.toLowerCase().replace(/[^a-z0-9]/g, '-')}`;

        try {
          const now = new Date();
          const defaultClosing = data.closingDate ?? (data.status === 'PUBLISHED' ? new Date(now.getTime() + 30 * 86400_000) : null);
          newJob = await prisma.$transaction(async tx => {
          const created = await tx.job.create({
            data: {
              ...data,
              jobCode,
              slug,
              createdById: userId,
              publishedAt: data.status === 'PUBLISHED' ? now : null,
              closingDate: defaultClosing,
            },
            include: { client: { select: { id: true, companyName: true } } },
          });
          if (created.clientId) await tx.auditLog.create({ data: { userId, action: 'JOB_CLIENT_ASSIGNED', module: 'confidential_clients', entity: 'Job', entityId: created.id, oldValue: { clientId: null }, newValue: { clientId: created.clientId } } });
          return created;
          });
          break;
        } catch (error: any) {
          if (error?.code !== 'P2002' || !String(error?.meta?.target ?? '').includes('jobCode')) {
            throw error;
          }
          if (attempt === 4) throw error;
        }
      }
    }

    if (!newJob) {
      throw new Error('Unable to generate a unique job code');
    }

    // Invalidate every cached jobs-list variant after creation.
    cache.del('jobs:');

    if (newJob.status === 'PUBLISHED' && (!newJob.closingDate || new Date(newJob.closingDate).getTime() > Date.now())) {
      notifyJobUrlUpdated(newJob.slug);
    }
    sendSuccess(res, { job: scopedJob(newJob, req.user?.role) }, 'Job created successfully', 201);
  } catch (err) {
    next(err);
  }
};

// 4. Update Job - Invalidates Cache
export const updateJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

    const existing = shouldReadFromFirestore('jobs')
      ? await findFirestoreJobByLookup(id, [id], true)
      : await prisma.job.findFirst({
          where: {
            OR: [
              ...(isUuid ? [{ id }] : []),
              { jobCode: id },
              { slug: id },
            ],
          },
        });
    if (!existing) {
      sendError(res, 'Job not found', 404);
      return;
    }

    // The frontend editor sends UI-only fields. Never pass the complete
    // frontend object directly to Prisma.
    const body = req.body || {};
    const updateData: any = {};

    if (body.processName !== undefined && !z.string().trim().max(160).nullable().safeParse(body.processName).success) { sendError(res, 'Invalid process name.', 400); return; }
    if (body.minimumEnglish != null && !['Basic','Elementary','Intermediate','Upper Intermediate','Advanced','Proficient'].includes(body.minimumEnglish)) {
      sendError(res, 'Invalid minimum English level.', 400);
      return;
    }
    const scalarFields = [
      'title',
      'processName',
      'slug',
      'department',
      'category',
      'location',
      'workMode',
      'employmentType',
      'minimumEnglish',
      'experienceMin',
      'experienceMax',
      'salaryMin',
      'salaryMax',
      'salaryText',
      'vacancies',
      'skills',
      'languages',
      'hiringProcess',
      'faqs',
      'contentHtml',
      'eligibilityCriteria',
      'requirements',
      'applicationQuestions',
      'status',
      'views',
      'publishedAt',
      'closingDate',
      'metaTitle',
      'metaDescription',
    ];

    for (const field of scalarFields) {
      if (body[field] === undefined) continue;

      // requirements & eligibilityCriteria are Strings in Prisma. The frontend editor may send
      // UI representations as an array, so ignore invalid non-string values.
      if (
        (field === 'requirements' || field === 'eligibilityCriteria') &&
        typeof body[field] !== 'string' &&
        body[field] !== null
      ) {
        continue;
      }

      updateData[field] = body[field];
    }

    // Derive numeric experience/salary values from the editor's display text.
    // This keeps the existing editor data intact while ensuring the database
    // receives usable numeric values for Additional Information/public details.
    const normalized = normalizeJobNumericFields(body);

    if (normalized.experienceMin !== undefined && Number.isFinite(normalized.experienceMin)) {
      updateData.experienceMin = Math.max(0, normalized.experienceMin);
    } else if (updateData.experienceMin !== undefined) {
      updateData.experienceMin = Math.max(0, Number(updateData.experienceMin) || 0);
    }

    if (normalized.experienceMax !== undefined && Number.isFinite(normalized.experienceMax)) {
      updateData.experienceMax = Math.max(0, normalized.experienceMax);
    } else if (updateData.experienceMax !== undefined) {
      updateData.experienceMax = Math.max(0, Number(updateData.experienceMax) || 0);
    }

    if (normalized.salaryMin !== undefined && Number.isFinite(normalized.salaryMin)) {
      updateData.salaryMin = normalized.salaryMin;
    }

    if (normalized.salaryMax !== undefined && Number.isFinite(normalized.salaryMax)) {
      updateData.salaryMax = normalized.salaryMax;
    }

    if (body.clientId !== undefined) {
      const requested = body.clientId === '' ? null : body.clientId;
      if (body.expectedClientId !== undefined && body.expectedClientId !== existing.clientId) { sendError(res, 'Client association changed concurrently. Refresh and retry.', 409); return; }
      if (requested !== existing.clientId) {
        if (req.user?.role !== 'SUPER_ADMIN' || !(await prisma.user.findFirst({ where: { id: req.user.userId, role: 'SUPER_ADMIN', isActive: true }, select: { id: true } }))) {
          sendError(res, 'Only Super Admin may change the confidential client.', 403); return;
        }
        if (shouldReadFromFirestore('jobs')) {
          sendError(res, 'Confidential client updates require the PostgreSQL datastore.', 503); return;
        }
        if (requested !== null && (!z.string().uuid().safeParse(requested).success ||
          !(await prisma.client.findUnique({ where: { id: requested }, select: { id: true } })))) {
          sendError(res, 'Selected client not found.', 400); return;
        }
        updateData.clientId = requested;
      }
    }

    if (body.vacancies !== undefined) {
      updateData.vacancies = Math.max(1, Math.round(Number(body.vacancies) || 1));
    }

    if (body.closingDate !== undefined) {
      updateData.closingDate = body.closingDate ? new Date(body.closingDate) : null;
    }

    if (body.status === 'PUBLISHED' && existing.status !== 'PUBLISHED' && body.publishedAt === undefined) {
      updateData.publishedAt = new Date();
    }

    if (Array.isArray(updateData.skills)) {
      updateData.skills = [...new Set(updateData.skills.map((skill: string) => String(skill).trim()).filter(Boolean))];
    }
    if (updateData.salaryMin !== undefined || updateData.salaryMax !== undefined) {
      const min = Number(updateData.salaryMin ?? existing.salaryMin);
      const max = Number(updateData.salaryMax ?? existing.salaryMax);
      if (min && max && min > max) {
        sendError(res, 'Minimum salary cannot exceed maximum salary.', 400);
        return;
      }
    }
    const publishing = body.status === 'PUBLISHED' && existing.status !== 'PUBLISHED';
    if (publishing || ((body.status ?? existing.status) === 'PUBLISHED' && body.closingDate !== undefined)) {
      const closing = body.closingDate === undefined ? existing.closingDate : updateData.closingDate;
      if (!closing && publishing) {
        updateData.closingDate = new Date(Date.now() + 30 * 86400_000);
      } else if (!closing || !(new Date(closing).getTime() > Date.now())) {
        sendError(res, 'Choose a future closing date before publishing.', 400);
        return;
      }
    }
    let updatedJob: any;
    if (shouldReadFromFirestore('jobs')) {
      const savedJob = await updateFirestoreModelDoc<Record<string, any>>('job', String(existing.id), updateData);
      const clientMap = savedJob.clientId
        ? await fetchDocsByIds<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, [String(savedJob.clientId)])
        : new Map<string, Record<string, any>>();
      const c = savedJob.clientId ? clientMap.get(String(savedJob.clientId)) : null;
      updatedJob = {
        ...savedJob,
        client: c ? { id: c.id, companyName: c.companyName, industry: c.industry, website: c.website ?? null } : null,
      };
    } else {
      try {
        updatedJob = await prisma.$transaction(async tx => {
        const updated = await tx.job.update({
          where: { id: existing.id, ...(updateData.clientId !== undefined ? { clientId: existing.clientId } : {}) },
          data: updateData,
          include: {
            client: {
              select: { id: true, companyName: true, industry: true, website: true },
            },
          },
        });
        if (updateData.clientId !== undefined) await tx.auditLog.create({ data: {
          userId: req.user!.userId, action: 'JOB_CLIENT_CHANGED', module: 'confidential_clients', entity: 'Job', entityId: existing.id,
          oldValue: { clientId: existing.clientId }, newValue: { clientId: updateData.clientId },
        } });
        return updated;
        });
      } catch (updateErr: any) {
        if (updateErr?.code === 'P2025') { sendError(res, 'Job changed concurrently. Refresh and retry.', 409); return; }
        console.error('[updateJob] Prisma update failure:', {
          jobId: existing.id,
          updateData,
          error: updateErr?.message || updateErr,
        });
        throw updateErr;
      }
    }

    // Invalidate every cached jobs-list variant after any update.
    cache.del('jobs:');
    cache.del('job:slug:');

    if (updatedJob.slug && updatedJob.slug !== existing.slug) {
      cache.del('job:slug:' + updatedJob.slug);
    }

    const expired = updatedJob.closingDate && new Date(updatedJob.closingDate).getTime() <= Date.now();
    if (updatedJob.status === 'PUBLISHED' && !expired) {
      notifyJobUrlUpdated(updatedJob.slug);
    } else if (existing.status === 'PUBLISHED') {
      notifyJobUrlDeleted(updatedJob.slug);
    }
    sendSuccess(res, { job: scopedJob(updatedJob, req.user?.role) }, 'Job updated successfully');
  } catch (err) {
    next(err);
  }
};

// 5. Delete Job - Invalidates Cache
export const deleteJob = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { id } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

    let existing: any;
    if (shouldReadFromFirestore('jobs')) {
      existing = await deleteFirestoreJobWithCascade(id);
      if (!existing) {
        sendError(res, 'Job not found', 404);
        return;
      }
    } else {
      existing = await prisma.job.findFirst({
        where: {
          OR: [
            ...(isUuid ? [{ id }] : []),
            { jobCode: id },
            { slug: id },
          ],
        },
      });

      if (!existing) {
        sendError(res, 'Job not found', 404);
        return;
      }

      await prisma.job.delete({ where: { id: existing.id } });
    }

    // Invalidate every cached jobs-list variant after deletion.
    cache.del('jobs:');
    if (existing?.slug) cache.del('job:slug:');

    if (existing?.slug) {
      notifyJobUrlDeleted(existing.slug);
    }
    sendSuccess(res, null, 'Job deleted successfully');
  } catch (err) {
    next(err);
  }
};
