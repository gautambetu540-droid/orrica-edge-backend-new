import { Router, RequestHandler } from 'express';
import {
  getCandidates,
  canAccessCandidate,
  createCandidate,
  getCandidateById,
  updateCandidate,
  deleteCandidate,
  assignCandidate,
  assignJobToCandidate,
  bulkAssignJobToCandidates,
  addCandidateActivity,
  getCandidateActivities,
  recruiterSubmitCandidate,
  checkDuplicateCandidate,
  getCandidateTimeline,
  updateCandidateStatus,
  bulkUpdateCandidateStatus,
  getCandidateChanges,
  resendWalkInEmail,
  sendWalkInInvitation,
  approveWalkInReschedule,
  bulkImportCandidates,
  downloadCandidateImportTemplate,
  archiveCandidate,
  bulkArchiveCandidates,
  restoreCandidate,
  getArchivedCandidatesCount,
} from '../controllers/candidate.controller';
import { uploadResume, uploadSpreadsheet } from '../middlewares/upload.middleware';
import {
  authenticateJwt,
  requireRoles,
  requireRecruiterPermission,
  requirePermission,
  blockSubAdminExport,
} from '../middlewares/auth.middleware';
import {
  getSubAdminsList,
  getSubAdminSelectedCandidates,
  exportSubAdminSelectedCandidates,
} from '../controllers/sub-admin-selection.controller';

import { prisma } from '../prisma/client';
import { getDirectoryRevision } from '../utils/live';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { findFirestoreUserById } from '../repositories/firestoreAuthRepository';
import { readDriveResume } from '../services/storage.service';

const router = Router();

const requireCurrentDirectoryAccount: RequestHandler = async (req, res, next) => {
  try {
    const user = shouldReadFromFirestore('auth') ? await findFirestoreUserById(req.user!.userId) :
      await prisma.user.findUnique({ where: { id: req.user!.userId }, select: { isActive: true, role: true } });
    res.set('Cache-Control', 'private, no-store');
    if (!user?.isActive || user.role !== req.user!.role) {
      res.status(403).json({ success: false, message: 'Session access changed. Sign in again.' }); return;
    }
    next();
  } catch (error) { next(error); }
};

// Private resume: admin access and strictly ownership-scoped recruiter access.
router.get('/:id/resume', authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount, requirePermission('candidates'), requireRecruiterPermission('candidates'),
  async (req, res, next) => {
    try {
      if (!(await canAccessCandidate(req, req.params.id))) {
        res.status(403).json({ success: false, message: 'Access denied' }); return;
      }
      const candidate = await prisma.candidate.findUnique({ where: { id: req.params.id }, select: { resumeUrl: true } });
      if (!candidate?.resumeUrl?.startsWith('drive:')) {
        res.status(404).json({ success: false, message: 'Resume unavailable; please upload again' }); return;
      }
      const file = await readDriveResume(candidate.resumeUrl);
      res.set('Cache-Control', 'private, no-store');
      res.set('X-Content-Type-Options', 'nosniff');
      res.attachment('resume' + file.ext);
      res.send(file.bytes);
    } catch (error) { next(error); }
  });

// Cheap authorization-checked change token for in-memory directory snapshots.
router.get('/revision', authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount, requirePermission('candidates'), requireRecruiterPermission('candidates'), async (_req, res, next) => {
    try { res.json({ success: true, data: { revision: await getDirectoryRevision() } }); }
    catch (error) { next(error); }
  });

// Duplicate Candidate Check API
router.post(
  '/check-duplicate',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  checkDuplicateCandidate
);

router.post(
  '/recruiter-submit',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  uploadResume.single('resume'),
  recruiterSubmitCandidate
);

router.get(
  '/',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidates
);

router.get(
  '/walk-ins',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('walkins'),
  requireRecruiterPermission('candidates'),
  getCandidates
);

// Sub Admin-wise Selected Candidates Management Routes
router.get(
  '/sub-admin/list',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  requireCurrentDirectoryAccount,
  getSubAdminsList
);

router.get(
  '/sub-admin/selected-candidates',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  requireCurrentDirectoryAccount,
  requirePermission('reports'),
  getSubAdminSelectedCandidates
);

router.get(
  '/sub-admin/export',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  requireCurrentDirectoryAccount,
  blockSubAdminExport,
  exportSubAdminSelectedCandidates
);

router.post(
  '/',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  createCandidate
);

router.get(
  '/:id/activities',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateActivities
);

router.post(
  '/:id/activities',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  addCandidateActivity
);



// Archived Candidates Real Count (Must precede /:id)
router.get(
  '/archived/count',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getArchivedCandidatesCount
);

// Bulk Archive Candidates API (Must precede /:id)
router.post(
  '/bulk-archive',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requireRecruiterPermission('candidates'),
  bulkArchiveCandidates
);

// Single Candidate Archive API
router.post(
  '/:id/archive',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requireRecruiterPermission('candidates'),
  archiveCandidate
);

// Single Candidate Restore API
router.post(
  '/:id/restore',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requireRecruiterPermission('candidates'),
  restoreCandidate
);

// Bulk Job Assignment API (Must be before /:id routes)
router.post(
  '/bulk-assign-job',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  bulkAssignJobToCandidates
);

// Single Candidate Job Assignment API
router.post(
  '/:id/assign-job',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  assignJobToCandidate
);

router.patch(
  '/:id/assign-recruiter',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER'),
  requireCurrentDirectoryAccount,
  assignCandidate
);

router.get(
  '/changes',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateChanges
);

router.get(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateById
);

router.put(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidate
);

router.patch(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidate
);



router.post(
  '/status/bulk',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  bulkUpdateCandidateStatus
);

router.patch(
  '/:id/status',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidateStatus
);

router.put(
  '/:id/status',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidateStatus
);

router.get(
  '/:id/timeline',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateTimeline
);

router.get(
  '/:id/history',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateTimeline
);

router.delete(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  requireCurrentDirectoryAccount,
  deleteCandidate
);


// Walk-in Management & Confirmation routes
router.post(
  '/:id/resend-walk-in-email',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  resendWalkInEmail
);

router.post(
  '/:id/send-walk-in-invitation',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  sendWalkInInvitation
);

router.post(
  '/:id/approve-walk-in-reschedule',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireCurrentDirectoryAccount,
  approveWalkInReschedule
);


// Candidate Import Template Download
router.get(
  '/template/download',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  requireCurrentDirectoryAccount,
  blockSubAdminExport,
  downloadCandidateImportTemplate
);

// Bulk Candidate Import Dry-Run Validation API
router.post(
  '/bulk-import-validate',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  requireCurrentDirectoryAccount,
  blockSubAdminExport,
  uploadSpreadsheet.single('file'),
  (req, res, next) => {
    req.body = req.body || {};
    req.body.dryRun = true;
    return bulkImportCandidates(req, res, next);
  }
);

// Bulk Candidate Import Execution API
router.post(
  '/bulk-import',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  requireCurrentDirectoryAccount,
  blockSubAdminExport,
  uploadSpreadsheet.single('file'),
  bulkImportCandidates
);

export default router;
