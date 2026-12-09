import { Router } from 'express';
import {
  getUniversalForms,
  getUniversalFormById,
  createUniversalForm,
  updateUniversalForm,
  deleteUniversalForm,
  getPublicUniversalForm,
  submitPublicUniversalForm,
  getUniversalFormSubmissions,
} from '../controllers/universal-form.controller';
import { authenticateJwt, requireRoles } from '../middlewares/auth.middleware';
import { resumeSubmissionLimit, uploadResume } from '../middlewares/upload.middleware';

const router = Router();

// Public candidate-facing endpoints. Keep these above /:id routes.
router.get('/public/:slug', getPublicUniversalForm);
router.post('/public/:slug/submit', resumeSubmissionLimit, uploadResume.single('resume'), submitPublicUniversalForm);

// Universal form management and candidate submissions contain sensitive data.
router.get('/', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'), getUniversalForms);
router.post('/', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'), createUniversalForm);
router.get('/:id', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'), getUniversalFormById);
router.get('/:id/submissions', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'), getUniversalFormSubmissions);
router.put('/:id', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'), updateUniversalForm);
router.delete('/:id', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'), deleteUniversalForm);

export default router;
