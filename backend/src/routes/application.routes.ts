import { Router } from 'express';
import {
  applyForJob,
  getApplications,
  updateApplicationStage,
} from '../controllers/application.controller';
import { resumeSubmissionLimit, uploadResume } from '../middlewares/upload.middleware';
import { authenticateJwt, requireRoles, requireRecruiterPermission } from '../middlewares/auth.middleware';

const router = Router();

// Public candidate job application with resume upload
router.post('/apply', resumeSubmissionLimit, uploadResume.single('resume'), applyForJob);

// Protected ATS Pipeline endpoints
router.get('/', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'), requireRecruiterPermission('applications'), getApplications);
router.patch('/:id/stage', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER'), requireRecruiterPermission('applications'), updateApplicationStage);

export default router;
