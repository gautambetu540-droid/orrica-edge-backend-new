import { Router } from 'express';
import {
  submitEmployerInquiry,
  submitRecruiterPartnerInquiry,
  submitContactInquiry,
  getInquiries,
} from '../controllers/inquiry.controller';
import { authenticateJwt, requireRoles } from '../middlewares/auth.middleware';

import { prisma } from "../prisma/client";
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
const router = Router();

// Public submission endpoints
router.post('/hire-talent', submitEmployerInquiry);
router.post('/recruiter-partner', submitRecruiterPartnerInquiry);
router.post('/contact', submitContactInquiry);

// Admin review endpoint
router.get('/', authenticateJwt, requireRoles('SUPER_ADMIN', 'ADMIN', 'SUB_ADMIN'), getInquiries);

export default router;

router.post('/newsletter', rateLimit({ windowMs: 600000, max: 20 }), async (req, res, next) => {
  try {
    const parsed = z.object({ email: z.string().trim().email().max(254), consent: z.literal(true) }).safeParse(req.body);
    if (!parsed.success) { res.status(400).json({success:false}); return; }
    const email = parsed.data.email.toLowerCase();
    await prisma.newsletterSubscriber.createMany({data:[{email}], skipDuplicates:true});
    res.json({success:true});
  } catch (error) { next(error); }
});

router.get('/newsletter', authenticateJwt, requireRoles('SUPER_ADMIN','ADMIN'), async (req,res,next) => {
  try {
    res.setHeader('Cache-Control','private, no-store');
    const page = Math.max(1, Math.min(100000, parseInt(String(req.query.page),10) || 1));
    const [total, subscribers] = await prisma.$transaction([
      prisma.newsletterSubscriber.count(),
      prisma.newsletterSubscriber.findMany({orderBy:[{subscribedAt:'desc'},{email:'asc'}],skip:(page-1)*50,take:50})
    ]);
    res.json({success:true,data:{total,subscribers}});
  } catch (error) { next(error); }
});
