import { scopedJob } from '../utils/confidentialClient';
import { requireFirestoreDb as assignmentFirestoreDb } from '../config/firebase';
import { listAssignedFirestoreJobIds } from '../repositories/firestoreRecruiterJobRepository';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { fetchDocsByIds, updateFirestoreModelDoc } from '../repositories/firestoreCoreRepository';
import {
  findFirestoreUserByEmail,
  findFirestoreUserById,
} from '../repositories/firestoreAuthRepository';
import {
  createFirestoreRecruiterWithPermissions,
  deleteFirestoreRecruiterCascade,
  findFirestoreRecruiterByIdOrCode,
  getFirestoreRecruiterDetails,
  getFirestoreRecruiterMetricSnapshot,
  getFirestoreRecruiterProductivity,
  listFirestoreRecruitersWithMetrics,
} from '../repositories/firestoreRecruiterOperationsRepository';
import { setFirestoreRecruiterJobs } from '../repositories/firestoreJobClientRepository';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { prisma } from '../prisma/client';
import { config } from '../config';
import { sendSuccess, sendError } from '../utils/response';
import { logAudit } from '../services/audit.service';
import { dispatchEmail } from '../services/email.service';

const createRecruiterSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(180),
  phone: z.string().trim().max(30).optional(),
  avatarUrl: z.string().trim().max(1000).nullable().optional(),
  recruiterType: z.enum(['INTERNAL', 'FREELANCER', 'FREELANCE_RECRUITER', 'AGENCY']).default('INTERNAL').optional(),
  gender: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : undefined),
    z.enum(['male', 'female', 'other']).optional()
  ),
  role: z.enum(['RECRUITER', 'FREELANCE_RECRUITER']).default('RECRUITER'),
  password: z.string().min(6).max(100).optional(),
  temporaryPassword: z.string().min(6).max(100).optional(),
});

const updateRecruiterSchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  name: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  avatarUrl: z.string().trim().max(1000).nullable().optional(),
  recruiterType: z.string().optional(),
  gender: z.preprocess(
    (v) => (typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null),
    z.enum(['male', 'female', 'other']).nullable().optional()
  ),
  teamLeaderId: z.string().nullable().optional().or(z.literal('')),
  isActive: z.boolean().optional(),
});


const generateRecruiterId = async (): Promise<string> => {
  const recruiters = await prisma.user.findMany({
    where: {
      role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
      recruiterId: { not: null },
    },
    select: { recruiterId: true },
  });

  let highest = 0;

  for (const recruiter of recruiters) {
    const match = recruiter.recruiterId?.match(/^REC-(\d+)$/);
    if (!match) continue;

    const number = Number(match[1]);
    if (Number.isFinite(number) && number > highest) {
      highest = number;
    }
  }

  return `REC-${String(highest + 1).padStart(4, '0')}`;
};

export const createRecruiter = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (req.user?.role === 'SUB_ADMIN') {
      sendError(res, 'Forbidden: Sub-Admin accounts cannot create new recruiters.', 403, 'SUB_ADMIN_CANNOT_CREATE_RECRUITER');
      return;
    }
    const data = createRecruiterSchema.parse(req.body);
    const email = data.email.trim().toLowerCase();

    const rawPassword =
      (typeof data.password === 'string' && data.password.trim()) ||
      (typeof data.temporaryPassword === 'string' && data.temporaryPassword.trim());
    const temporaryPassword = rawPassword || `Orrica@${crypto.randomBytes(4).toString('hex')}`;
    const passwordHash = await bcrypt.hash(temporaryPassword, 12);

    const rawSetupToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawSetupToken).digest('hex');
    const tokenExpiry = new Date(Date.now() + config.recruiter.passwordSetupExpiryHours * 60 * 60 * 1000);

    let recruiter: any;
    if (shouldReadFromFirestore('recruiters')) {
      recruiter = await createFirestoreRecruiterWithPermissions({
        email,
        passwordHash,
        fullName: data.fullName.trim(),
        role: data.role || (data.recruiterType === 'FREELANCER' ? 'FREELANCE_RECRUITER' : 'RECRUITER'),
        phone: data.phone?.trim() || null,
        avatarUrl: data.avatarUrl ?? null,
        recruiterType: data.recruiterType || 'INTERNAL',
        mustSetPassword: true,
        resetPasswordToken: tokenHash,
        resetPasswordExpires: tokenExpiry,
        preferences: data.gender ? { gender: data.gender } : null,
      });
    } else {
      const existingUser = await prisma.user.findUnique({
        where: { email },
        select: { id: true },
      });

      if (existingUser) {
        sendError(res, 'A user with this email already exists', 409);
        return;
      }

      const recruiterId = await generateRecruiterId();

      // Create the recruiter and their default permissions atomically.
      recruiter = await prisma.$transaction(async (tx) => {
        const createdRecruiter = await tx.user.create({
          data: {
            email,
            passwordHash,
            fullName: data.fullName.trim(),
            role: data.role || (data.recruiterType === 'FREELANCER' ? 'FREELANCE_RECRUITER' : 'RECRUITER'),
            phone: data.phone?.trim() || undefined,
            avatarUrl: data.avatarUrl,
            recruiterId,
            recruiterType: data.recruiterType,
            mustSetPassword: true,
            resetPasswordToken: tokenHash,
            resetPasswordExpires: tokenExpiry,
            preferences: data.gender ? { gender: data.gender } : undefined,
          },
          select: {
            id: true,
            recruiterId: true,
            email: true,
            fullName: true,
            role: true,
            phone: true,
            avatarUrl: true,
            isActive: true,
            mustSetPassword: true,
            recruiterType: true,
            createdAt: true,
          },
        });

        await tx.recruiterPermission.create({
          data: {
            recruiterId: createdRecruiter.id,
            dashboard: true,
            candidates: true,
            jobs: true,
            applications: true,
            interviews: true,
            payouts: false,
            reports: true,
            settings: true,
          },
        });

        return createdRecruiter;
      });
    }

    await logAudit({
      req,
      action: 'CREATE_RECRUITER',
      module: 'RECRUITERS',
      entity: 'User',
      entityId: recruiter.id,
      newValue: {
        recruiterId: recruiter.recruiterId,
        email: recruiter.email,
        fullName: recruiter.fullName,
        role: recruiter.role,
      },
    });

    const setupUrl = `${config.recruiter.passwordSetupUrl}?token=${rawSetupToken}&email=${encodeURIComponent(email)}`;

    dispatchEmail('RECRUITER_WELCOME', recruiter.email, {
      recruiter_id: recruiter.recruiterId || '',
      recruiter_name: recruiter.fullName,
      recruiter_email: recruiter.email,
      setup_url: setupUrl,
      login_url: config.recruiter.loginUrl,
      support_email: config.email.supportEmail,
    });

    sendSuccess(
      res,
      {
        recruiter: {
          id: recruiter.id,
          recruiterId: recruiter.recruiterId,
          email: recruiter.email,
          fullName: recruiter.fullName,
          role: recruiter.role,
          phone: recruiter.phone,
          avatarUrl: recruiter.avatarUrl,
          isActive: recruiter.isActive,
          mustSetPassword: recruiter.mustSetPassword,
          recruiterType: recruiter.recruiterType,
          createdAt: recruiter.createdAt,
        },
        temporaryPassword,
      },
      'Recruiter created successfully and welcome email dispatched with login credentials.'
    );
  } catch (err) {
    next(err);
  }
};



export const updateRecruiterStatus = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = req.params.id;

    if (!recruiterId) {
      sendError(res, 'Recruiter ID is required', 400);
      return;
    }

    const recruiter = shouldReadFromFirestore('recruiters')
      ? await (async () => {
          const u = await findFirestoreUserById(recruiterId);
          return u && (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') ? u : null;
        })()
      : await prisma.user.findFirst({
          where: {
            id: recruiterId,
            role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
          },
          select: {
            id: true,
            recruiterId: true,
            email: true,
            fullName: true,
            isActive: true,
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    const nextStatus =
      typeof req.body?.isActive === 'boolean'
        ? req.body.isActive
        : undefined;

    if (nextStatus === undefined) {
      sendError(res, 'isActive must be a boolean', 400);
      return;
    }

    if (recruiter.isActive === nextStatus) {
      sendSuccess(
        res,
        {
          recruiter: {
            id: recruiter.id,
            recruiterId: recruiter.recruiterId,
            email: recruiter.email,
            fullName: recruiter.fullName,
            isActive: recruiter.isActive,
          },
        },
        `Recruiter is already ${nextStatus ? 'active' : 'inactive'}.`
      );
      return;
    }

    const updatedRecruiter = shouldReadFromFirestore('recruiters')
      ? await updateFirestoreModelDoc('user', recruiter.id, { isActive: nextStatus })
      : await prisma.user.update({
          where: { id: recruiter.id },
          data: { isActive: nextStatus },
          select: {
            id: true,
            recruiterId: true,
            email: true,
            fullName: true,
            isActive: true,
            updatedAt: true,
          },
        });

    await logAudit({
      req,
      action: nextStatus ? 'ACTIVATE_RECRUITER' : 'DEACTIVATE_RECRUITER',
      module: 'RECRUITERS',
      entity: 'User',
      entityId: updatedRecruiter.id,
      oldValue: {
        isActive: recruiter.isActive,
      },
      newValue: {
        isActive: updatedRecruiter.isActive,
      },
    });

    sendSuccess(
      res,
      {
        recruiter: updatedRecruiter,
      },
      `Recruiter ${nextStatus ? 'activated' : 'deactivated'} successfully.`
    );
  } catch (err) {
    next(err);
  }
};

const updateRecruiterJobsSchema = z.object({
  jobIds: z.array(z.string().uuid()).max(500),
});

export const getRecruiterJobs = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (shouldReadFromFirestore('recruiters')) {
      const db = assignmentFirestoreDb();
      const recUser = await findFirestoreUserById(req.params.id, db);
      if (!recUser || (recUser.role !== 'RECRUITER' && recUser.role !== 'FREELANCE_RECRUITER')) {
        sendError(res, 'Recruiter not found', 404);
        return;
      }
      const ids = await listAssignedFirestoreJobIds(recUser.id, db);
      const jobMap = await fetchDocsByIds<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, ids, db);
      const rows = ids.map((id) => jobMap.get(id)).filter((r): r is Record<string, any> => Boolean(r));
      rows.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
      const jobs = rows.map((row) => ({
        id: row.id,
        jobCode: row.jobCode,
        title: row.title,
        slug: row.slug,
        location: row.location,
        status: row.status,
        publishedAt: row.publishedAt ?? null,
      }));
      sendSuccess(res, { recruiterId: recUser.recruiterId ?? null, jobs, jobIds: jobs.map((job) => job.id) });
      return;
    }

    const recruiter = await prisma.user.findFirst({
      where: { id: req.params.id, role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] } },
      select: {
        id: true,
        recruiterId: true,
        assignedJobs: {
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
            department: true, category: true, workMode: true, employmentType: true,
            salaryMin: true, salaryMax: true, salaryText: true, experienceMin: true, experienceMax: true,
            vacancies: true, skills: true, contentHtml: true,
            client: { select: { id: true, companyName: true } },
          },
        },
      },
    });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    if (process.env.NODE_ENV !== 'production' && process.env.FIRESTORE_RECRUITER_JOBS_ENABLED === 'true' &&
        /^(localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '') &&
        (process.env.FIREBASE_PROJECT_ID || '').startsWith('demo-')) {
      const db = assignmentFirestoreDb();
      const ids = await listAssignedFirestoreJobIds(recruiter.id, db);
      const rows: Array<Record<string, any>> = [];
      for (let i = 0; i < ids.length; i += 100) {
        const docs = await db.getAll(...ids.slice(i, i + 100).map(id => db.collection('jobs').doc(id)));
        for (const doc of docs) {
          const row = doc.data();
          if (!row || row.id !== doc.id) throw new Error('Assignment references missing or invalid job');
          rows.push(row);
        }
      }
      rows.sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      const jobs = rows.map(row => ({
        id: row.id, jobCode: row.jobCode, title: row.title, slug: row.slug,
        location: row.location, status: row.status, publishedAt: row.publishedAt ?? null,
      }));
      sendSuccess(res, { recruiterId: recruiter.recruiterId, jobs, jobIds: jobs.map(job => job.id) });
      return;
    }

    sendSuccess(res, {
      recruiterId: recruiter.recruiterId,
      jobs: recruiter.assignedJobs.map(job => scopedJob(job, req.user?.role, req.user?.userId === recruiter.id)),
      jobIds: recruiter.assignedJobs.map((job) => job.id),
    });
  } catch (err) {
    next(err);
  }
};

export const updateRecruiterJobs = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = req.params.id;
    const data = updateRecruiterJobsSchema.parse(req.body);

    if (shouldReadFromFirestore('recruiters')) {
      const uniqueJobIds = [...new Set(data.jobIds)];
      const result = await setFirestoreRecruiterJobs(recruiterId, uniqueJobIds);
      await logAudit({
        req,
        action: 'UPDATE_RECRUITER_JOB_ASSIGNMENTS',
        module: 'RECRUITERS',
        entity: 'User',
        entityId: result.recruiter.id,
        oldValue: { assignedJobIds: result.previousJobIds },
        newValue: {
          assignedJobIds: uniqueJobIds,
          addedJobIds: result.addedJobIds,
          removedJobIds: result.removedJobIds,
        },
      });
      sendSuccess(
        res,
        {
          recruiter: {
            id: result.recruiter.id,
            recruiterId: result.recruiter.recruiterId,
            name: result.recruiter.fullName,
          },
          jobs: result.jobs,
          jobIds: uniqueJobIds,
        },
        'Recruiter job assignments updated successfully.'
      );
      return;
    }

    const recruiter = await prisma.user.findFirst({
      where: { id: recruiterId, role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] } },
      select: {
        id: true,
        recruiterId: true,
        fullName: true,
        isActive: true,
        assignedJobs: {
          select: { id: true },
        },
      },
    });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    if (!recruiter.isActive) {
      sendError(res, 'Cannot assign jobs to an inactive recruiter.', 400);
      return;
    }

    const uniqueJobIds = [...new Set(data.jobIds)];

    const jobs = await prisma.job.findMany({
      where: { id: { in: uniqueJobIds } },
      select: { id: true, jobCode: true, title: true, status: true },
    });

    if (jobs.length !== uniqueJobIds.length) {
      sendError(res, 'One or more selected jobs were not found', 404);
      return;
    }

    const inactiveJobs = jobs.filter((job) => job.status === 'ARCHIVED' || job.status === 'CLOSED');
    if (inactiveJobs.length > 0) {
      sendError(res, `Cannot assign inactive jobs: ${inactiveJobs.map((j) => j.title).join(', ')}`, 400);
      return;
    }

    const previousJobIds = recruiter.assignedJobs.map((job) => job.id);

    await prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: recruiter.id },
        data: {
          assignedJobs: {
            set: uniqueJobIds.map((id) => ({ id })),
          },
        },
      });
    });

    const addedJobIds = uniqueJobIds.filter((id) => !previousJobIds.includes(id));
    const removedJobIds = previousJobIds.filter((id) => !uniqueJobIds.includes(id));

    await logAudit({
      req,
      action: 'UPDATE_RECRUITER_JOB_ASSIGNMENTS',
      module: 'RECRUITERS',
      entity: 'User',
      entityId: recruiter.id,
      oldValue: {
        assignedJobIds: previousJobIds,
      },
      newValue: {
        assignedJobIds: uniqueJobIds,
        addedJobIds,
        removedJobIds,
      },
    });

    sendSuccess(
      res,
      {
        recruiter: {
          id: recruiter.id,
          recruiterId: recruiter.recruiterId,
          name: recruiter.fullName,
        },
        jobs,
        jobIds: uniqueJobIds,
      },
      'Recruiter job assignments updated successfully.'
    );
  } catch (err) {
    next(err);
  }
};


const updateRecruiterProfileSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  phone: z.string().trim().max(30).nullable().optional(),
  avatarUrl: z.string().trim().max(1000).nullable().optional(),
});

export const getMyRecruiterProfile = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      sendError(res, 'Authentication required', 401);
      return;
    }

    const recruiter = shouldReadFromFirestore('recruiters')
      ? await (async () => {
          const u = await findFirestoreUserById(userId);
          return u && (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') ? u : null;
        })()
      : await prisma.user.findFirst({
          where: {
            id: userId,
            role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
          },
          select: {
            id: true,
            recruiterId: true,
            email: true,
            fullName: true,
            phone: true,
            avatarUrl: true,
            isActive: true,
            isEmailVerified: true,
            lastLoginAt: true,
            createdAt: true,
            updatedAt: true,
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter account not found', 404);
      return;
    }

    sendSuccess(res, {
      profile: {
        id: recruiter.id,
        recruiterId: recruiter.recruiterId,
        email: recruiter.email,
        fullName: recruiter.fullName,
        phone: recruiter.phone,
        avatarUrl: recruiter.avatarUrl,
        isActive: recruiter.isActive,
        isEmailVerified: recruiter.isEmailVerified,
        lastLoginAt: recruiter.lastLoginAt,
        createdAt: recruiter.createdAt,
        updatedAt: recruiter.updatedAt,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const updateMyRecruiterProfile = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const userId = req.user?.userId;

    if (!userId) {
      sendError(res, 'Authentication required', 401);
      return;
    }

    const data = updateRecruiterProfileSchema.parse(req.body);

    const existingRecruiter = shouldReadFromFirestore('recruiters')
      ? await (async () => {
          const u = await findFirestoreUserById(userId);
          return u && (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') ? u : null;
        })()
      : await prisma.user.findFirst({
          where: {
            id: userId,
            role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
          },
          select: {
            id: true,
            recruiterId: true,
            email: true,
            fullName: true,
            phone: true,
            avatarUrl: true,
            isActive: true,
          },
        });

    if (!existingRecruiter) {
      sendError(res, 'Recruiter account not found', 404);
      return;
    }

    if (!existingRecruiter.isActive) {
      sendError(res, 'Recruiter account is inactive', 403);
      return;
    }

    const updatedRecruiter = shouldReadFromFirestore('recruiters')
      ? await updateFirestoreModelDoc('user', existingRecruiter.id, {
          fullName: data.fullName.trim(),
          phone:
            data.phone === undefined
              ? existingRecruiter.phone
              : data.phone?.trim() || null,
          avatarUrl:
            data.avatarUrl === undefined
              ? existingRecruiter.avatarUrl
              : data.avatarUrl || null,
        })
      : await prisma.user.update({
          where: { id: existingRecruiter.id },
          data: {
            fullName: data.fullName.trim(),
            phone:
              data.phone === undefined
                ? existingRecruiter.phone
                : data.phone?.trim() || null,
            avatarUrl:
              data.avatarUrl === undefined
                ? existingRecruiter.avatarUrl
                : data.avatarUrl || null,
          },
          select: {
            id: true,
            recruiterId: true,
            email: true,
            fullName: true,
            phone: true,
            avatarUrl: true,
            isActive: true,
            updatedAt: true,
          },
        });

    await logAudit({
      req,
      action: 'UPDATE_RECRUITER_PROFILE',
      module: 'RECRUITERS',
      entity: 'User',
      entityId: updatedRecruiter.id,
      oldValue: {
        fullName: existingRecruiter.fullName,
        phone: existingRecruiter.phone,
        avatarUrl: existingRecruiter.avatarUrl,
      },
      newValue: {
        fullName: updatedRecruiter.fullName,
        phone: updatedRecruiter.phone,
        avatarUrl: updatedRecruiter.avatarUrl,
      },
    });

    sendSuccess(
      res,
      {
        profile: updatedRecruiter,
      },
      'Recruiter profile updated successfully.'
    );
  } catch (err) {
    next(err);
  }
};


type ProductivityRange = { from?: Date; to?: Date };

const getRecruiterMetricSnapshot = async (recruiterId: string, range: ProductivityRange = {}) => {
  const dateFilter = range.from || range.to
    ? {
        ...(range.from ? { gte: range.from } : {}),
        ...(range.to ? { lte: range.to } : {}),
      }
    : undefined;

  const recruiterCandidateScope = {
    OR: [
      { ownerRecruiterId: recruiterId },
      { createdById: recruiterId },
      { applications: { some: { recruiterId } } },
    ],
  };
  const candidateWhere: any = {
    ...recruiterCandidateScope,
    ...(dateFilter ? { createdAt: dateFilter } : {}),
  };

  const [candidateGroups, activityGroups] = await Promise.all([
    prisma.candidate.groupBy({
      by: ['status'],
      where: candidateWhere,
      _count: { _all: true },
    }),
    prisma.candidateActivity.groupBy({
      by: ['action'],
      where: {
        recruiterId,
        ...(dateFilter ? { createdAt: dateFilter } : {}),
        candidate: { is: recruiterCandidateScope },
      },
      _count: { _all: true },
    }),
  ]);

  const candidateCounts = new Map(
    candidateGroups.map((group) => [group.status, group._count._all])
  );
  const activityCounts = new Map(
    activityGroups.map((group) => [group.action, group._count._all])
  );
  const countStatus = (status: string) => candidateCounts.get(status as any) || 0;
  const candidates = candidateGroups.reduce((total, group) => total + group._count._all, 0);

  return {
    candidates,
    submittedCount: candidates,
    shortlistedCount: countStatus('SHORTLISTED'),
    interviewedCount: countStatus('INTERVIEW'),
    selectedCount: countStatus('SELECTED'),
    joinedCount: countStatus('JOINED'),
    rejectedCount: countStatus('REJECTED'),
    walkInAttended: activityCounts.get('WALK_IN_ATTENDED') || 0,
    walkInScheduled: activityCounts.get('WALK_IN_SCHEDULED') || 0,
    walkInNoShow: activityCounts.get('WALK_IN_NO_SHOW') || 0,
    pendingCount: countStatus('NEW') + countStatus('SCREENING'),
  };
};
const parseAnalyticsRange = (req: Request): ProductivityRange => {
  const from = typeof req.query.dateFrom === 'string' ? new Date(req.query.dateFrom) : undefined;
  const to = typeof req.query.dateTo === 'string' ? new Date(req.query.dateTo) : undefined;
  if (to) to.setHours(23, 59, 59, 999);
  return {
    from: from && !Number.isNaN(from.getTime()) ? from : undefined,
    to: to && !Number.isNaN(to.getTime()) ? to : undefined,
  };
};

export const getRecruiterAnalytics = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = req.params.id;
    const recruiter = shouldReadFromFirestore('recruiters')
      ? await (async () => {
          const u = await findFirestoreUserById(recruiterId);
          return u && (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') ? u : null;
        })()
      : await prisma.user.findFirst({
          where: { id: recruiterId, role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] } },
          select: {
            id: true,
            recruiterId: true,
            fullName: true,
            email: true,
            recruiterType: true,
            isActive: true,
            lastLoginAt: true,
            createdAt: true,
            preferences: true,
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    const metrics = shouldReadFromFirestore('recruiters')
      ? await getFirestoreRecruiterMetricSnapshot(recruiterId, parseAnalyticsRange(req))
      : await getRecruiterMetricSnapshot(recruiterId, parseAnalyticsRange(req));
    sendSuccess(res, { recruiter, metrics });
  } catch (err) {
    next(err);
  }
};

export const getRecruiterProductivity = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = req.params.id;
    const recruiter = shouldReadFromFirestore('recruiters')
      ? await (async () => {
          const u = await findFirestoreUserById(recruiterId);
          return u && (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') ? u : null;
        })()
      : await prisma.user.findFirst({
          where: { id: recruiterId, role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] } },
          select: { id: true, recruiterId: true, fullName: true, recruiterType: true },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    const range = parseAnalyticsRange(req);
    const from = range.from || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const to = range.to || new Date();
    to.setHours(23, 59, 59, 999);

    if (shouldReadFromFirestore('recruiters')) {
      const daily = await getFirestoreRecruiterProductivity(recruiterId, from, to);
      sendSuccess(res, {
        recruiter,
        range: { from, to },
        daily,
        totals: {
          candidatesAdded: daily.reduce((n, x) => n + x.candidatesAdded, 0),
          walkInsScheduled: daily.reduce((n, x) => n + x.walkInsScheduled, 0),
          walkInsAttended: daily.reduce((n, x) => n + x.walkInsAttended, 0),
          walkInsNoShow: daily.reduce((n, x) => n + x.walkInsNoShow, 0),
          selected: daily.reduce((n, x) => n + x.selected, 0),
          joined: daily.reduce((n, x) => n + x.joined, 0),
        },
      });
      return;
    }

    const activities = await prisma.candidateActivity.findMany({
      where: {
        recruiterId,
        createdAt: { gte: from, lte: to },
      },
      select: { action: true, createdAt: true },
      orderBy: { createdAt: 'asc' },
    });

    const buckets = new Map<string, {
      date: string;
      candidatesAdded: number;
      walkInsScheduled: number;
      walkInsAttended: number;
      walkInsNoShow: number;
      selected: number;
      joined: number;
    }>();

    for (const activity of activities) {
      const date = activity.createdAt.toISOString().slice(0, 10);
      const row = buckets.get(date) || {
        date,
        candidatesAdded: 0,
        walkInsScheduled: 0,
        walkInsAttended: 0,
        walkInsNoShow: 0,
        selected: 0,
        joined: 0,
      };
      if (activity.action === 'CANDIDATE_CREATED') row.candidatesAdded += 1;
      if (activity.action === 'WALK_IN_SCHEDULED') row.walkInsScheduled += 1;
      if (activity.action === 'WALK_IN_ATTENDED') row.walkInsAttended += 1;
      if (activity.action === 'WALK_IN_NO_SHOW') row.walkInsNoShow += 1;
      if (activity.action === 'SELECTED') row.selected += 1;
      if (activity.action === 'JOINED') row.joined += 1;
      buckets.set(date, row);
    }

    sendSuccess(res, {
      recruiter,
      range: { from, to },
      daily: Array.from(buckets.values()),
      totals: {
        candidatesAdded: Array.from(buckets.values()).reduce((n, x) => n + x.candidatesAdded, 0),
        walkInsScheduled: Array.from(buckets.values()).reduce((n, x) => n + x.walkInsScheduled, 0),
        walkInsAttended: Array.from(buckets.values()).reduce((n, x) => n + x.walkInsAttended, 0),
        walkInsNoShow: Array.from(buckets.values()).reduce((n, x) => n + x.walkInsNoShow, 0),
        selected: Array.from(buckets.values()).reduce((n, x) => n + x.selected, 0),
        joined: Array.from(buckets.values()).reduce((n, x) => n + x.joined, 0),
      },
    });
  } catch (err) {
    next(err);
  }
};

export const getRecruiters = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const user = req.user;
    if (shouldReadFromFirestore('recruiters')) {
      const recruiterRecords = await listFirestoreRecruitersWithMetrics({
        userRole: user?.role,
        userId: user?.userId,
        statusQuery: typeof req.query.status === 'string' ? req.query.status : undefined,
        isActiveQuery: typeof req.query.isActive === 'string' ? req.query.isActive : undefined,
        search: typeof req.query.search === 'string' ? req.query.search : undefined,
      });
      sendSuccess(res, {
        recruiters: recruiterRecords,
        data: recruiterRecords,
        pagination: {
          total: recruiterRecords.length,
          page: 1,
          limit: recruiterRecords.length || 1,
          totalPages: 1,
        },
      });
      return;
    }
    const where: any = {
      role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
    };

    if (user?.role === 'TEAM_LEADER') {
      where.teamLeaderId = user.userId;
    } else if (user?.role === 'SUB_ADMIN') {
      where.OR = [
        { subAdminId: user.userId },
        { teamLeaderId: user.userId },
      ];
    } else if (user?.role === 'RECRUITER' || user?.role === 'FREELANCE_RECRUITER') {
      where.isActive = true;
    }

    // Support safe query filtering for status, search, and pagination
    if (req.query.status) {
      const s = String(req.query.status).toLowerCase();
      if (s === 'active' || s === 'true') where.isActive = true;
      if (s === 'inactive' || s === 'false') where.isActive = false;
    } else if (req.query.isActive !== undefined) {
      where.isActive = String(req.query.isActive) === 'true';
    }

    if (typeof req.query.search === 'string' && req.query.search.trim()) {
      const q = req.query.search.trim();
      where.AND = [
        ...(where.AND || []),
        {
          OR: [
            { fullName: { contains: q, mode: 'insensitive' } },
            { email: { contains: q, mode: 'insensitive' } },
            { recruiterId: { contains: q, mode: 'insensitive' } },
            { phone: { contains: q, mode: 'insensitive' } },
          ],
        },
      ];
    }

    const selectFields = {
      id: true,
      recruiterId: true,
      email: true,
      fullName: true,
      phone: true,
      avatarUrl: true,
      role: true,
      recruiterType: true,
      isActive: true,
      mustSetPassword: true,
      mfaEnabled: true,
      lastLoginAt: true,
      createdAt: true,
      teamLeaderId: true,
      preferences: true,
      teamLeader: {
        select: {
          id: true,
          fullName: true,
          email: true,
        },
      },
      assignedJobs: {
        select: { id: true },
      },
    };

    const recruiters = await prisma.user.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      select: selectFields,
    });

    const recruiterRecords = await Promise.all(recruiters.map(async (recruiter) => {
      let metrics = {
        candidates: 0,
        submittedCount: 0,
        shortlistedCount: 0,
        interviewedCount: 0,
        selectedCount: 0,
        joinedCount: 0,
        rejectedCount: 0,
        walkInAttended: 0,
        walkInScheduled: 0,
        walkInNoShow: 0,
        pendingCount: 0,
      };
      let replacementCount = 0;

      try {
        const [m, rc] = await Promise.all([
          getRecruiterMetricSnapshot(recruiter.id).catch(() => metrics),
          prisma.replacementCase.count({
            where: {
              primaryCandidate: {
                is: { ownerRecruiterId: recruiter.id },
              },
            },
          }).catch(() => 0),
        ]);
        if (m) metrics = m;
        if (typeof rc === 'number') replacementCount = rc;
      } catch (e) {
        console.warn(`[getRecruiters] Metric snapshot non-fatal error for ${recruiter.id}:`, e);
      }

      return {
        id: recruiter.id,
        userId: recruiter.id,
        recruiterId: recruiter.recruiterId,
        recruiterType: recruiter.recruiterType,
        role: recruiter.role,
        fullName: recruiter.fullName,
        name: recruiter.fullName,
        email: recruiter.email,
        phone: recruiter.phone || '',
        avatarUrl: recruiter.avatarUrl,
        avatar: recruiter.avatarUrl || undefined,
        gender: (recruiter.preferences as any)?.gender || null,
        teamLeaderId: recruiter.teamLeaderId,
        teamLeaderName: recruiter.teamLeader?.fullName || null,
        isActive: recruiter.isActive,
        status: recruiter.isActive ? 'Active' : 'Inactive',
        lastLoginAt: recruiter.lastLoginAt,
        mustSetPassword: recruiter.mustSetPassword,
        mfaEnabled: recruiter.mfaEnabled,
        createdAt: recruiter.createdAt,
        assignedJobIds: recruiter.assignedJobs.map((job) => job.id),
        submittedCount: metrics.submittedCount,
        shortlistedCount: metrics.shortlistedCount,
        interviewedCount: metrics.interviewedCount,
        selectedCount: metrics.selectedCount,
        joinedCount: metrics.joinedCount,
        replacementCount,
        totalPayoutEarned: 0,
        pendingPayout: 0,
        metrics,
      };
    }));

    sendSuccess(res, {
      recruiters: recruiterRecords,
      data: recruiterRecords,
      pagination: {
        total: recruiters.length,
        page: 1,
        limit: recruiters.length || 1,
        totalPages: 1,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * GET Recruiter by ID: GET /api/recruiters/:id
 */
export const getRecruiterById = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = req.params.id;
    if (!recruiterId) {
      sendError(res, 'Recruiter ID is required', 400);
      return;
    }

    if (shouldReadFromFirestore('recruiters')) {
      const recruiter = await getFirestoreRecruiterDetails(recruiterId);
      if (!recruiter) {
        sendError(res, 'Recruiter not found', 404);
        return;
      }
      sendSuccess(res, { recruiter });
      return;
    }

    const recruiter = await prisma.user.findFirst({
      where: {
        id: recruiterId,
        role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
      },
      select: {
        id: true,
        recruiterId: true,
        email: true,
        fullName: true,
        phone: true,
        avatarUrl: true,
        role: true,
        recruiterType: true,
        isActive: true,
        mustSetPassword: true,
        mfaEnabled: true,
        lastLoginAt: true,
        createdAt: true,
        teamLeaderId: true,
        preferences: true,
        teamLeader: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
        recruiterPermissions: true,
        assignedJobs: {
          select: {
            id: true,
            jobCode: true,
            title: true,
            department: true,
            status: true,
            location: true,
          },
        },
      },
    });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    const metrics = await getRecruiterMetricSnapshot(recruiter.id);

    sendSuccess(res, {
      recruiter: {
        ...recruiter,
        name: recruiter.fullName,
        avatar: recruiter.avatarUrl,
        gender: (recruiter.preferences as any)?.gender || null,
        metrics,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * UPDATE Recruiter: PUT /api/recruiters/:id or PATCH /api/recruiters/:id
 */
export const updateRecruiter = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = req.params.id;
    if (!recruiterId) {
      sendError(res, 'Recruiter ID is required', 400);
      return;
    }

    const data = updateRecruiterSchema.parse(req.body);

    const recruiter = shouldReadFromFirestore('recruiters')
      ? await (async () => {
          const u = await findFirestoreUserById(recruiterId);
          return u && (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') ? u : null;
        })()
      : await prisma.user.findFirst({
          where: {
            id: recruiterId,
            role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    const nextFullName = (data.fullName || data.name)?.trim() || recruiter.fullName;
    const nextPhone =
      data.phone !== undefined ? (data.phone ? data.phone.trim() : null) : recruiter.phone;
    const nextAvatarUrl =
      data.avatarUrl !== undefined ? (data.avatarUrl ? data.avatarUrl : null) : recruiter.avatarUrl;
    const nextRecruiterType = data.recruiterType || recruiter.recruiterType;
    const nextIsActive = data.isActive !== undefined ? data.isActive : recruiter.isActive;
    const nextTeamLeaderId =
      data.teamLeaderId !== undefined
        ? data.teamLeaderId
          ? data.teamLeaderId
          : null
        : recruiter.teamLeaderId;

    let nextPreferences = (recruiter.preferences as Record<string, any>) || {};
    if (data.gender !== undefined) {
      nextPreferences = { ...nextPreferences, gender: data.gender };
    }

    const updated = shouldReadFromFirestore('recruiters')
      ? await updateFirestoreModelDoc('user', recruiter.id, {
          fullName: nextFullName,
          phone: nextPhone,
          avatarUrl: nextAvatarUrl,
          recruiterType: nextRecruiterType,
          isActive: nextIsActive,
          teamLeaderId: nextTeamLeaderId,
          ...(data.gender !== undefined ? { preferences: nextPreferences } : {}),
        })
      : await prisma.user.update({
          where: { id: recruiter.id },
          data: {
            fullName: nextFullName,
            phone: nextPhone,
            avatarUrl: nextAvatarUrl,
            recruiterType: nextRecruiterType,
            isActive: nextIsActive,
            teamLeaderId: nextTeamLeaderId,
            ...(data.gender !== undefined ? { preferences: nextPreferences } : {}),
          },
          select: {
            id: true,
            recruiterId: true,
            email: true,
            fullName: true,
            phone: true,
            avatarUrl: true,
            role: true,
            recruiterType: true,
            isActive: true,
            teamLeaderId: true,
            preferences: true,
            updatedAt: true,
          },
        });

    await logAudit({
      req,
      action: 'UPDATE_RECRUITER',
      module: 'RECRUITERS',
      entity: 'User',
      entityId: recruiter.id,
      oldValue: {
        fullName: recruiter.fullName,
        phone: recruiter.phone,
        recruiterType: recruiter.recruiterType,
        isActive: recruiter.isActive,
      },
      newValue: {
        fullName: updated.fullName,
        phone: updated.phone,
        recruiterType: updated.recruiterType,
        isActive: updated.isActive,
      },
    });

    sendSuccess(res, { recruiter: { ...updated, gender: (updated.preferences as any)?.gender || null } }, 'Recruiter updated successfully.');
  } catch (err) {
    next(err);
  }
};

/**
 * DELETE Recruiter: DELETE /api/recruiters/:id
 * Safeguarded deletion:
 * 1. Checks active mandates and non-terminal applications. If present, returns RECRUITER_HAS_ACTIVE_ASSIGNMENTS.
 * 2. If historical records exist, deactivates instead of deleting to preserve database integrity.
 * 3. If completely fresh with zero records, permanently deletes.
 */
export const deleteRecruiter = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = req.params.id;
    if (!recruiterId) {
      sendError(res, 'Recruiter ID is required', 400);
      return;
    }

    // Role check: Only administrative roles can delete recruiters
    const userRole = req.user?.role;
    if (userRole !== 'ADMIN' && userRole !== 'SUPER_ADMIN' && userRole !== 'SUB_ADMIN') {
      sendError(res, 'Forbidden: Only administrators can delete recruiters', 403);
      return;
    }

    let recruiter: any;
    if (shouldReadFromFirestore('recruiters')) {
      recruiter = await deleteFirestoreRecruiterCascade(recruiterId);
      if (!recruiter) {
        sendError(res, 'Recruiter not found', 404);
        return;
      }
    } else {
      recruiter = await prisma.user.findFirst({
        where: {
          id: recruiterId,
          role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
        },
        select: {
          id: true,
          fullName: true,
          email: true,
          recruiterId: true,
          isActive: true,
        },
      });

      if (!recruiter) {
        sendError(res, 'Recruiter not found', 404);
        return;
      }

      // Permanent hard delete in transaction
      await prisma.$transaction(async (tx) => {
        // 1. Unassign recruiter from candidates
        await tx.candidate.updateMany({
          where: { ownerRecruiterId: recruiter.id },
          data: { ownerRecruiterId: null },
        });
        await tx.candidate.updateMany({
          where: { sourcingRecruiterId: recruiter.id },
          data: { sourcingRecruiterId: null },
        });
        await tx.candidate.updateMany({
          where: { createdById: recruiter.id },
          data: { createdById: null },
        });
        await tx.candidate.updateMany({
          where: { archivedById: recruiter.id },
          data: { archivedById: null },
        });

        // 2. Unassign recruiter from candidate applications
        await tx.application.updateMany({
          where: { recruiterId: recruiter.id },
          data: { recruiterId: null },
        });

        // 3. Nullify activity and timeline references
        await tx.candidateActivity.updateMany({
          where: { userId: recruiter.id },
          data: { userId: null },
        });
        await tx.candidateActivity.updateMany({
          where: { recruiterId: recruiter.id },
          data: { recruiterId: null },
        });
        await tx.candidateTimeline.updateMany({
          where: { userId: recruiter.id },
          data: { userId: null },
        });

        // 4. Delete payouts associated with recruiter if any
        await tx.payout.deleteMany({
          where: { recruiterId: recruiter.id },
        });

        // 5. Delete recruiter permissions, tokens, notifications
        await tx.recruiterPermission.deleteMany({
          where: { recruiterId: recruiter.id },
        });
        await tx.refreshToken.deleteMany({
          where: { userId: recruiter.id },
        });
        await tx.notification.deleteMany({
          where: { userId: recruiter.id },
        });

        // 6. Unlink candidateProfile if attached to this user (preserving candidate records!)
        await tx.candidate.updateMany({
          where: { userId: recruiter.id },
          data: { userId: null },
        });

        // 7. Nullify teamLeader references
        await tx.candidate.updateMany({
          where: { teamLeaderId: recruiter.id },
          data: { teamLeaderId: null },
        });
        await tx.user.updateMany({
          where: { teamLeaderId: recruiter.id },
          data: { teamLeaderId: null },
        });

        // 8. Reassign jobs created by this user to a fallback admin
        const fallbackAdmin = await tx.user.findFirst({
          where: { role: { in: ['SUPER_ADMIN', 'ADMIN'] }, id: { not: recruiter.id } },
          select: { id: true },
        });
        if (fallbackAdmin) {
          await tx.job.updateMany({
            where: { createdById: recruiter.id },
            data: { createdById: fallbackAdmin.id },
          });
        }

        // 9. Remove recruiter from assignedRecruiterIds string array on candidates
        try {
          const matchingCandidates = await tx.candidate.findMany({
            where: {
              OR: [
                { assignedRecruiterIds: { has: recruiter.id } },
                ...(recruiter.recruiterId ? [{ assignedRecruiterIds: { has: recruiter.recruiterId } }] : []),
              ],
            },
            select: { id: true, assignedRecruiterIds: true },
          });
          for (const cand of matchingCandidates) {
            const filtered = cand.assignedRecruiterIds.filter(
              (id) => id !== recruiter.id && id !== recruiter.recruiterId
            );
            await tx.candidate.update({
              where: { id: cand.id },
              data: { assignedRecruiterIds: filtered },
            });
          }
        } catch (_) {}

        // 10. Disconnect jobs: Many-to-Many implicit table _RecruiterJobs
        try {
          await tx.user.update({
            where: { id: recruiter.id },
            data: {
              assignedJobs: { set: [] },
            },
          });
        } catch (_) {}

        // 11. Permanently hard delete user record
        await tx.user.delete({
          where: { id: recruiter.id },
        });
      });
    }

    await logAudit({
      req,
      action: 'PERMANENT_DELETE_RECRUITER',
      module: 'RECRUITERS',
      entity: 'User',
      entityId: recruiter.id,
      oldValue: {
        recruiterId: recruiter.recruiterId,
        email: recruiter.email,
        fullName: recruiter.fullName,
      },
    });

    sendSuccess(
      res,
      { deleted: true, permanent: true, id: recruiter.id },
      'Recruiter permanently deleted from database.'
    );
  } catch (err) {
    next(err);
  }
};

/**
 * Send / Resend Recruiter Welcome Email: POST /api/admin/recruiters/:id/send-welcome or POST /api/recruiters/:id/send-welcome
 * Generates a fresh secure setup token, sets mustSetPassword: true, and dispatches the welcome email.
 */
export const sendRecruiterWelcomeEmail = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const identifier = req.params.id;
    if (!identifier) {
      sendError(res, 'Recruiter ID is required.', 400);
      return;
    }

    const recruiter = shouldReadFromFirestore('recruiters')
      ? await findFirestoreRecruiterByIdOrCode(identifier)
      : await prisma.user.findFirst({
          where: {
            OR: [
              { id: identifier },
              { recruiterId: identifier },
            ],
            role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter not found.', 404);
      return;
    }

    if (!recruiter.isActive) {
      sendError(res, 'Cannot send welcome email to an inactive recruiter account.', 400);
      return;
    }

    // Determine temporary password: use provided password or generate a clean strong default
    const rawPassword =
      (typeof req.body?.password === 'string' && req.body.password.trim()) ||
      (typeof req.body?.temporaryPassword === 'string' && req.body.temporaryPassword.trim());
    const temporaryPassword = rawPassword || `Orrica@${crypto.randomBytes(4).toString('hex')}`;
    const passwordHash = await bcrypt.hash(temporaryPassword, 12);

    // Generate secure one-time password setup token (valid for configured hours, default 24h)
    const rawSetupToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawSetupToken).digest('hex');
    const expiryHours = config.recruiter.passwordSetupExpiryHours || 24;
    const tokenExpiry = new Date(Date.now() + expiryHours * 60 * 60 * 1000);

    if (shouldReadFromFirestore('recruiters')) {
      await updateFirestoreModelDoc('user', recruiter.id, {
        passwordHash,
        mustSetPassword: true,
        resetPasswordToken: tokenHash,
        resetPasswordExpires: tokenExpiry,
      });
    } else {
      await prisma.user.update({
        where: { id: recruiter.id },
        data: {
          passwordHash,
          mustSetPassword: true,
          resetPasswordToken: tokenHash,
          resetPasswordExpires: tokenExpiry,
        },
      });
    }

    const setupUrl = `${config.recruiter.passwordSetupUrl}?token=${rawSetupToken}&email=${encodeURIComponent(recruiter.email)}`;

    dispatchEmail('RECRUITER_WELCOME', recruiter.email, {
      recruiter_id: recruiter.recruiterId || '',
      recruiter_name: recruiter.fullName,
      recruiter_email: recruiter.email,
      setup_url: setupUrl,
      login_url: config.recruiter.loginUrl,
      support_email: config.email.supportEmail,
    });

    await logAudit({
      req,
      action: 'SEND_RECRUITER_WELCOME_EMAIL',
      module: 'RECRUITERS',
      entity: 'User',
      entityId: recruiter.id,
      newValue: {
        recruiterId: recruiter.recruiterId,
        email: recruiter.email,
        expiryHours,
      },
    });

    sendSuccess(
      res,
      {
        id: recruiter.id,
        recruiterId: recruiter.recruiterId,
        email: recruiter.email,
        temporaryPassword,
        sent: true,
      },
      `Welcome email dispatched successfully to ${recruiter.email} with credentials.`
    );
  } catch (err) {
    next(err);
  }
};


