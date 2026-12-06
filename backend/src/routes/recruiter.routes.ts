import { Router, Request, Response, NextFunction } from 'express';
import {
  createRecruiter,
  getRecruiters,
  getRecruiterById,
  updateRecruiter,
  deleteRecruiter,
  getMyRecruiterProfile,
  updateMyRecruiterProfile,
  updateRecruiterStatus,
  getRecruiterJobs,
  updateRecruiterJobs,
  getRecruiterAnalytics,
  getRecruiterProductivity,
  sendRecruiterWelcomeEmail,
} from '../controllers/recruiter.controller';
import {
  getMyRecruiterPermissions,
  getRecruiterPermissions,
  updateRecruiterPermissions,
} from '../controllers/recruiterPermission.controller';
import { getRecruiterDashboard } from '../controllers/dashboard.controller';
import { prisma } from '../prisma/client';
import { requireFirestoreDb } from '../config/firebase';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import {
  authenticateJwt,
  requireRoles,
  requireRecruiterPermission,
  requirePermission,
} from '../middlewares/auth.middleware';

const router = Router();

const requireRecruiterSelfOrAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  const user = req.user;

  if (!user) {
    res.status(401).json({ success: false, message: 'Unauthorized' });
    return;
  }

  if (user.role === 'SUPER_ADMIN' || user.role === 'ADMIN') {
    next();
    return;
  }

  if (user.role === 'SUB_ADMIN') {
    let isAssigned: { id: string } | null = null;
    if (shouldReadFromFirestore('recruiters')) {
      const snap = await requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.users).doc(req.params.id).get();
      const row = snap.data();
      if (snap.exists && row && (row.subAdminId === user.userId || row.teamLeaderId === user.userId)) {
        isAssigned = { id: snap.id };
      }
    } else {
      isAssigned = await prisma.user.findFirst({
        where: {
          id: req.params.id,
          OR: [
            { subAdminId: user.userId },
            { teamLeaderId: user.userId },
          ],
        },
        select: { id: true },
      });
    }

    if (isAssigned) {
      next();
      return;
    }

    res.status(403).json({
      success: false,
      message: 'Forbidden: You may access only recruiters assigned to you.',
    });
    return;
  }

  if (
    (user.role === 'RECRUITER' || user.role === 'FREELANCE_RECRUITER') &&
    user.userId === req.params.id
  ) {
    next();
    return;
  }

  if (user.role === 'TEAM_LEADER') {
    let isMemberOfPod: { id: string } | null = null;
    if (shouldReadFromFirestore('recruiters')) {
      const snap = await requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.users).doc(req.params.id).get();
      const row = snap.data();
      if (snap.exists && row && row.teamLeaderId === user.userId) {
        isMemberOfPod = { id: snap.id };
      }
    } else {
      isMemberOfPod = await prisma.user.findFirst({
        where: {
          id: req.params.id,
          teamLeaderId: user.userId,
        },
        select: { id: true },
      });
    }

    if (isMemberOfPod) {
      next();
      return;
    }
  }

  res.status(403).json({
    success: false,
    message: 'Forbidden: Recruiters may access only their own data.',
  });
};

router.get(
  '/dashboard',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  getRecruiterDashboard
);

router.post(
  '/',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  createRecruiter
);

router.get(
  '/',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('recruiters'),
  getRecruiters
);

router.get(
  '/me/profile',
  authenticateJwt,
  requireRoles('RECRUITER', 'FREELANCE_RECRUITER'),
  getMyRecruiterProfile
);

router.put(
  '/me/profile',
  authenticateJwt,
  requireRoles('RECRUITER', 'FREELANCE_RECRUITER'),
  updateMyRecruiterProfile
);

router.patch(
  '/me/profile',
  authenticateJwt,
  requireRoles('RECRUITER', 'FREELANCE_RECRUITER'),
  updateMyRecruiterProfile
);

router.get(
  '/me/permissions',
  authenticateJwt,
  requireRoles('RECRUITER', 'FREELANCE_RECRUITER'),
  getMyRecruiterPermissions
);

router.get(
  '/:id',
  authenticateJwt,
  requireRecruiterSelfOrAdmin,
  getRecruiterById
);

router.put(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  updateRecruiter
);

router.patch(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  updateRecruiter
);

router.delete(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  deleteRecruiter
);

router.patch(
  '/:id/status',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  updateRecruiterStatus
);

router.get(
  '/:id/analytics',
  authenticateJwt,
  requireRecruiterSelfOrAdmin,
  requireRecruiterPermission('dashboard'),
  getRecruiterAnalytics
);

router.get(
  '/:id/productivity',
  authenticateJwt,
  requireRecruiterSelfOrAdmin,
  requireRecruiterPermission('dashboard'),
  getRecruiterProductivity
);

router.get(
  '/:id/jobs',
  authenticateJwt,
  requireRecruiterSelfOrAdmin,
  requireRecruiterPermission('jobs'),
  getRecruiterJobs
);

router.put(
  '/:id/jobs',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  updateRecruiterJobs
);

router.get(
  '/:id/permissions',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  getRecruiterPermissions
);

router.put(
  '/:id/permissions',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  updateRecruiterPermissions
);

router.post(
  '/:id/send-welcome',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  sendRecruiterWelcomeEmail
);

router.post(
  '/:id/resend-welcome',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  sendRecruiterWelcomeEmail
);

export default router;

