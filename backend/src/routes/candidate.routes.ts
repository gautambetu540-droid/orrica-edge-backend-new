import { Router, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import { candidateResumeInfo, replaceCandidateResume, serveCandidateResume } from '../controllers/resume.controller';
import {
  getCandidates,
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
import { resumeSubmissionLimit, uploadResume, uploadSpreadsheet } from '../middlewares/upload.middleware';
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

const router = Router();

const resumeRoles = requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER', 'CANDIDATE');
const resumeReadLimit = rateLimit({ windowMs: 60_000, limit: 60, standardHeaders: 'draft-7', legacyHeaders: false });
const resumeWriteLimit = rateLimit({ windowMs: 60_000, limit: 8, standardHeaders: 'draft-7', legacyHeaders: false });
const recruiterResumePermission = requireRecruiterPermission('candidates');
const resumePermissions: RequestHandler[] = [
  resumeRoles, requirePermission('candidates'),
  (req, res, next) => req.user?.role === 'CANDIDATE' ? next() : recruiterResumePermission(req, res, next),
];

router.get('/:id/resume', authenticateJwt, resumeReadLimit, ...resumePermissions, candidateResumeInfo);
router.get('/:id/resume/preview', authenticateJwt, resumeReadLimit, ...resumePermissions, serveCandidateResume(true));
router.get('/:id/resume/download', authenticateJwt, resumeReadLimit, ...resumePermissions, serveCandidateResume(false));
router.post('/:id/resume', authenticateJwt, resumeWriteLimit, ...resumePermissions, uploadResume.single('resume'), replaceCandidateResume);

// Duplicate Candidate Check API
router.post(
  '/check-duplicate',
  authenticateJwt,
  requirePermission('candidates'),
  checkDuplicateCandidate
);

router.post(
  '/recruiter-submit',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  resumeSubmissionLimit,
  uploadResume.single('resume'),
  recruiterSubmitCandidate
);

router.get(
  '/',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidates
);

router.get(
  '/walk-ins',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('walkins'),
  requireRecruiterPermission('candidates'),
  getCandidates
);

// Sub Admin-wise Selected Candidates Management Routes
router.get(
  '/sub-admin/list',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  getSubAdminsList
);

router.get(
  '/sub-admin/selected-candidates',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  requirePermission('reports'),
  getSubAdminSelectedCandidates
);

router.get(
  '/sub-admin/export',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  blockSubAdminExport,
  exportSubAdminSelectedCandidates
);

router.post(
  '/',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  resumeSubmissionLimit,
  uploadResume.single('resume'),
  createCandidate
);

router.get(
  '/:id/activities',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateActivities
);

router.post(
  '/:id/activities',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  addCandidateActivity
);



// Archived Candidates Real Count (Must precede /:id)
router.get(
  '/archived/count',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getArchivedCandidatesCount
);

// Bulk Archive Candidates API (Must precede /:id)
router.post(
  '/bulk-archive',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireRecruiterPermission('candidates'),
  bulkArchiveCandidates
);

// Single Candidate Archive API
router.post(
  '/:id/archive',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireRecruiterPermission('candidates'),
  archiveCandidate
);

// Single Candidate Restore API
router.post(
  '/:id/restore',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requireRecruiterPermission('candidates'),
  restoreCandidate
);

// Bulk Job Assignment API (Must be before /:id routes)
router.post(
  '/bulk-assign-job',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  bulkAssignJobToCandidates
);

// Single Candidate Job Assignment API
router.post(
  '/:id/assign-job',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  assignJobToCandidate
);

router.patch(
  '/:id/assign-recruiter',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER'),
  assignCandidate
);

router.get(
  '/changes',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  getCandidateChanges
);

router.get(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateById
);

router.put(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidate
);

router.patch(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidate
);



router.post(
  '/status/bulk',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  bulkUpdateCandidateStatus
);

router.patch(
  '/:id/status',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidateStatus
);

router.put(
  '/:id/status',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  updateCandidateStatus
);

router.get(
  '/:id/timeline',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateTimeline
);

router.get(
  '/:id/history',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  requirePermission('candidates'),
  requireRecruiterPermission('candidates'),
  getCandidateTimeline
);

router.delete(
  '/:id',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'),
  deleteCandidate
);


// Walk-in Management & Confirmation routes
router.post(
  '/:id/resend-walk-in-email',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  resendWalkInEmail
);

router.post(
  '/:id/send-walk-in-invitation',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  sendWalkInInvitation
);

router.post(
  '/:id/approve-walk-in-reschedule',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'),
  approveWalkInReschedule
);


// Candidate Import Template Download
router.get(
  '/template/download',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
  blockSubAdminExport,
  downloadCandidateImportTemplate
);

// Bulk Candidate Import Dry-Run Validation API
router.post(
  '/bulk-import-validate',
  authenticateJwt,
  requireRoles('SUPER_ADMIN', 'ADMIN'),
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
  blockSubAdminExport,
  uploadSpreadsheet.single('file'),
  bulkImportCandidates
);

export default router;
