import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client';
import { sendSuccess, sendError } from '../utils/response';
import { logAudit } from '../services/audit.service';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import {
  findFirestoreUserById,
  findFirestoreRecruiterPermission,
  upsertFirestoreRecruiterPermission,
} from '../repositories/firestoreAuthRepository';

const useFirestoreRecruiterPerms = () => shouldReadFromFirestore('recruiters');

const permissionsSchema = z.object({
  dashboard: z.boolean(),
  candidates: z.boolean(),
  jobs: z.boolean(),
  applications: z.boolean(),
  interviews: z.boolean(),
  payouts: z.boolean(),
  reports: z.boolean(),
  settings: z.boolean(),
});

const getRecruiterIdParam = (req: Request): string => req.params.id;

const getPermissions = (permissions: Record<string, any>) => ({
  dashboard: Boolean(permissions.dashboard),
  candidates: Boolean(permissions.candidates),
  jobs: Boolean(permissions.jobs),
  applications: Boolean(permissions.applications),
  interviews: Boolean(permissions.interviews),
  payouts: Boolean(permissions.payouts),
  reports: Boolean(permissions.reports),
  settings: Boolean(permissions.settings),
});

export const getRecruiterPermissions = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = getRecruiterIdParam(req);

    const recruiter = useFirestoreRecruiterPerms()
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
            fullName: true,
            email: true,
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    const permissions = useFirestoreRecruiterPerms()
      ? await findFirestoreRecruiterPermission(recruiter.id)
      : await prisma.recruiterPermission.findUnique({
          where: { recruiterId: recruiter.id },
        });

    if (!permissions) {
      sendError(res, 'Recruiter permissions not found', 404);
      return;
    }

    sendSuccess(res, {
      recruiter: {
        id: recruiter.id,
        recruiterId: recruiter.recruiterId,
        fullName: recruiter.fullName,
        email: recruiter.email,
      },
      permissions: getPermissions(permissions),
    });
  } catch (err) {
    next(err);
  }
};

export const getMyRecruiterPermissions = async (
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

    const recruiter = useFirestoreRecruiterPerms()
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
            fullName: true,
            email: true,
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter account not found', 404);
      return;
    }

    const permissions = useFirestoreRecruiterPerms()
      ? await findFirestoreRecruiterPermission(recruiter.id)
      : await prisma.recruiterPermission.findUnique({
          where: { recruiterId: recruiter.id },
        });

    if (!permissions) {
      sendError(res, 'Recruiter permissions not found', 404);
      return;
    }

    sendSuccess(res, {
      recruiter: {
        id: recruiter.id,
        recruiterId: recruiter.recruiterId,
        fullName: recruiter.fullName,
        email: recruiter.email,
      },
      permissions: getPermissions(permissions),
    });
  } catch (err) {
    next(err);
  }
};

export const updateRecruiterPermissions = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    const recruiterId = getRecruiterIdParam(req);
    const data = permissionsSchema.parse(req.body);

    const recruiter = useFirestoreRecruiterPerms()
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
            fullName: true,
            email: true,
          },
        });

    if (!recruiter) {
      sendError(res, 'Recruiter not found', 404);
      return;
    }

    const existingPermissions = useFirestoreRecruiterPerms()
      ? await findFirestoreRecruiterPermission(recruiter.id)
      : await prisma.recruiterPermission.findUnique({
          where: { recruiterId: recruiter.id },
        });

    const permissions = useFirestoreRecruiterPerms()
      ? await upsertFirestoreRecruiterPermission(recruiter.id, data)
      : await prisma.recruiterPermission.upsert({
          where: { recruiterId: recruiter.id },
          create: {
            recruiterId: recruiter.id,
            ...data,
          },
          update: data,
        });

    await logAudit({
      req,
      action: 'UPDATE_RECRUITER_PERMISSIONS',
      module: 'RECRUITERS',
      entity: 'RecruiterPermission',
      entityId: permissions.id,
      oldValue: existingPermissions
        ? getPermissions(existingPermissions)
        : null,
      newValue: getPermissions(permissions),
    });

    sendSuccess(
      res,
      {
        recruiter: {
          id: recruiter.id,
          recruiterId: recruiter.recruiterId,
          fullName: recruiter.fullName,
          email: recruiter.email,
        },
        permissions: getPermissions(permissions),
      },
      'Recruiter permissions updated successfully.'
    );
  } catch (err) {
    next(err);
  }
};
