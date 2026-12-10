import { Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { prisma } from '../prisma/client';
import { attachPostgresResume, driveUploadsEnabled, finalizeSubmittedResume, findResumeOwner, settleFailedResume, stageResume } from '../services/resumeBank';
import type { ResumeDraft } from '../services/resumeMetadata';
import { sendSuccess, sendError } from '../utils/response';
import { createNotification, createNotifications } from '../services/notification.service';
import { generateCandidateCode, generateApplicationCode } from '../utils/codeGenerators';
import { normalizeIndianPhone } from '../utils/phone';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { createFirestoreModelDoc, updateFirestoreModelDoc } from '../repositories/firestoreCoreRepository';
import { listFirestoreActiveAdminUserIds } from '../repositories/firestoreRecruitmentRepository';
import {
  countFirestoreUniversalFormSubmissions,
  ensureFirestoreDefaultUniversalForm,
  findFirestoreUniversalFormById,
  findFirestoreUniversalFormBySlug,
  findFirestoreUniversalFormJob,
  getUniqueFirestoreUniversalFormSlug,
  listFirestoreUniversalFormsWithCounts,
  listFirestoreUniversalFormSubmissions,
  resolveFirestoreUniversalFormRecruiter,
  submitFirestorePublicUniversalFormAtomic,
} from '../repositories/firestoreOperationsRepository';

const universalFormBodySchema = z.object({
  name: z.string().min(2).max(120).optional(),
  slug: z.string().max(120).optional(),
  description: z.string().max(5000).optional().nullable(),
  fields: z.array(z.record(z.any())).min(1).optional(),
  successMessage: z.string().max(1000).optional().nullable(),
  isActive: z.boolean().optional(),
});

const defaultFields = [
  { key: 'fullName', label: 'Full Name', type: 'text', required: true, placeholder: 'Enter your full name' },
  { key: 'email', label: 'Email Address', type: 'email', required: true, placeholder: 'Enter your email address' },
  { key: 'phone', label: 'Phone Number', type: 'tel', required: true, placeholder: 'Enter your phone number' },
  { key: 'location', label: 'Current Location', type: 'text', required: true, placeholder: 'City, State' },
  { key: 'education', label: 'Highest Qualification', type: 'text', required: false },
  { key: 'experienceYears', label: 'Experience (Years)', type: 'number', required: false },
  { key: 'currentCompany', label: 'Current Company', type: 'text', required: false },
  { key: 'currentDesignation', label: 'Current Designation', type: 'text', required: false },
  { key: 'currentCtc', label: 'Current CTC', type: 'number', required: false },
  { key: 'expectedCtc', label: 'Expected CTC', type: 'number', required: false },
  { key: 'noticePeriodDays', label: 'Notice Period (Days)', type: 'number', required: false },
  { key: 'skills', label: 'Skills', type: 'text', required: false, placeholder: 'JavaScript, Excel, Customer Support' },
  { key: 'languages', label: 'Languages', type: 'text', required: false, placeholder: 'English, Hindi' },
  { key: 'resume', label: 'Resume', type: 'file', required: false },
];

const normalizeSlug = (value: string): string => {
  const normalized = value
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return normalized || 'candidates-form';
};

const getUniqueSlug = async (requestedSlug: string, excludeId?: string): Promise<string> => {
  const base = normalizeSlug(requestedSlug);
  if (shouldReadFromFirestore('universalForms')) {
    return getUniqueFirestoreUniversalFormSlug(base, excludeId);
  }
  let candidate = base;
  let counter = 2;

  while (true) {
    const existing = await prisma.universalForm.findUnique({
      where: { slug: candidate },
      select: { id: true },
    });

    if (!existing || existing.id === excludeId) {
      return candidate;
    }

    candidate = `${base}-${counter}`;
    counter += 1;
  }
};

const getDigits = (value: unknown): string => String(value ?? '').replace(/\D/g, '');

const getLast10Digits = (value: unknown): string => {
  return normalizeIndianPhone(value) || getDigits(value).slice(-10);
};

const parseList = (value: unknown): string[] => {
  if (Array.isArray(value)) {
    return value.map((item) => String(item).trim()).filter(Boolean);
  }

  if (typeof value !== 'string') {
    return [];
  }

  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) {
      return parsed.map((item) => String(item).trim()).filter(Boolean);
    }
  } catch {
    // Treat non-JSON strings as comma-separated values.
  }

  return value.split(',').map((item) => item.trim()).filter(Boolean);
};

const resolveRecruiterRef = async (value: unknown) => {
  const ref = String(value ?? '').trim();
  if (!ref) return null;

  try {
    if (shouldReadFromFirestore('universalForms')) {
      return await resolveFirestoreUniversalFormRecruiter(ref);
    }
    const recruiter = await prisma.user.findFirst({
      where: {
        role: { in: ['RECRUITER', 'FREELANCE_RECRUITER', 'TEAM_LEADER', 'ADMIN', 'SUPER_ADMIN'] },
        isActive: true,
        OR: [
          { recruiterId: { equals: ref, mode: 'insensitive' } },
          { id: ref },
        ],
      },
      select: {
        id: true,
        recruiterId: true,
        fullName: true,
        recruiterType: true,
      },
    });

    return recruiter || null;
  } catch (error: any) {
    console.warn('[RECRUITER REF LOOKUP NOTICE]:', error?.message || error);
    return null;
  }
};

const parseDate = (value: unknown): Date | undefined => {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const parseOptionalNumber = (value: unknown): number | undefined => {
  if (value === undefined || value === null || String(value).trim() === '') {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
};

const buildNextCandidateCode = async (client?: any): Promise<string> => {
  return generateCandidateCode(client);
};

const validateConfiguredFields = (fields: Array<Record<string, unknown>>): string | null => {
  const seen = new Set<string>();

  for (const field of fields) {
    const key = String(field.key ?? '').trim();
    const label = String(field.label ?? '').trim();

    if (!key || !label) {
      return 'Every Universal Form field must contain a key and label.';
    }

    if (!/^[a-zA-Z][a-zA-Z0-9_-]*$/.test(key)) {
      return `Invalid field key: ${key}`;
    }

    if (seen.has(key)) {
      return `Duplicate field key: ${key}`;
    }

    seen.add(key);
  }

  return null;
};

export const ensureDefaultUniversalForm = async (): Promise<void> => {
  try {
    if (shouldReadFromFirestore('universalForms')) {
      await ensureFirestoreDefaultUniversalForm(defaultFields);
      return;
    }
    const existing = await prisma.universalForm.findUnique({
      where: { slug: 'candidates-form' },
      select: { id: true },
    });

    if (!existing) {
      await prisma.universalForm.create({
        data: {
          name: 'Candidates Form',
          slug: 'candidates-form',
          description: 'General candidate registration form.',
          fields: defaultFields,
          successMessage: 'Thank you. Your candidate profile has been submitted successfully.',
          isActive: true,
        },
      });
      console.log('[UNIVERSAL FORM] Default candidates-form created.');
    }
  } catch (error) {
    console.error('[UNIVERSAL FORM] Default form initialization failed:', error);
  }
};

export const getUniversalForms = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const forms: any[] = shouldReadFromFirestore('universalForms')
      ? await listFirestoreUniversalFormsWithCounts()
      : await prisma.universalForm.findMany({
          where: {
            slug: { not: 'system-walk-in-locations' },
          },
          orderBy: { createdAt: 'desc' },
          include: {
            _count: { select: { submissions: true } },
          },
        });

    sendSuccess(res, {
      forms: forms.map((form) => ({
        id: form.id,
        name: form.name,
        slug: form.slug,
        description: form.description,
        fields: form.fields,
        successMessage: form.successMessage,
        isActive: form.isActive,
        createdById: form.createdById,
        createdAt: form.createdAt,
        updatedAt: form.updatedAt,
        submissionCount: form._count.submissions,
        publicPath: `/candidates-form/${form.slug}`,
      })),
    });
  } catch (err) {
    next(err);
  }
};

export const getUniversalFormById = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const useFirestore = shouldReadFromFirestore('universalForms');
    const form: any = useFirestore
      ? await (async () => {
          const found = await findFirestoreUniversalFormById(req.params.id);
          if (!found) return null;
          const subCount = await countFirestoreUniversalFormSubmissions(found.id);
          return { ...found, _count: { submissions: subCount } };
        })()
      : await prisma.universalForm.findUnique({
          where: { id: req.params.id },
          include: { _count: { select: { submissions: true } } },
        });

    if (!form) {
      sendError(res, 'Universal Form not found', 404);
      return;
    }

    sendSuccess(res, {
      form: {
        ...form,
        submissionCount: form._count.submissions,
        publicPath: `/candidates-form/${form.slug}`,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const createUniversalForm = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const data = universalFormBodySchema.parse(req.body);
    const fields = data.fields ?? defaultFields;
    const fieldError = validateConfiguredFields(fields);

    if (fieldError) {
      sendError(res, fieldError, 400);
      return;
    }

    const slug = await getUniqueSlug(data.slug || 'candidates-form');

    const form: any = shouldReadFromFirestore('universalForms')
      ? await createFirestoreModelDoc('universalForm', {
          name: data.name || 'Candidates Form',
          slug,
          description: data.description ?? null,
          fields,
          successMessage: data.successMessage ?? 'Thank you. Your candidate profile has been submitted successfully.',
          isActive: data.isActive ?? true,
          createdById: req.user?.userId || null,
        })
      : await prisma.universalForm.create({
          data: {
            name: data.name || 'Candidates Form',
            slug,
            description: data.description ?? null,
            fields,
            successMessage: data.successMessage ?? 'Thank you. Your candidate profile has been submitted successfully.',
            isActive: data.isActive ?? true,
            createdById: req.user?.userId || null,
          },
        });

    sendSuccess(
      res,
      {
        form: {
          ...form,
          publicPath: `/candidates-form/${form.slug}`,
          submissionCount: 0,
        },
      },
      'Universal Form created successfully',
      201
    );
  } catch (err) {
    next(err);
  }
};

export const updateUniversalForm = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const data = universalFormBodySchema.parse(req.body);

    const useFirestore = shouldReadFromFirestore('universalForms');
    const existing: any = useFirestore
      ? await findFirestoreUniversalFormById(req.params.id)
      : await prisma.universalForm.findUnique({
          where: { id: req.params.id },
        });

    if (!existing) {
      sendError(res, 'Universal Form not found', 404);
      return;
    }

    const fields = data.fields ?? existing.fields;
    if (!Array.isArray(fields)) {
      sendError(res, 'Form fields must be an array', 400);
      return;
    }

    const fieldError = validateConfiguredFields(fields as Array<Record<string, unknown>>);
    if (fieldError) {
      sendError(res, fieldError, 400);
      return;
    }

    const slug = data.slug ? await getUniqueSlug(data.slug, existing.id) : existing.slug;

    const updated: any = useFirestore
      ? await updateFirestoreModelDoc('universalForm', existing.id, {
          name: data.name ?? existing.name,
          slug,
          description: data.description === undefined ? existing.description : data.description,
          fields,
          successMessage:
            data.successMessage === undefined ? existing.successMessage : data.successMessage,
          isActive: data.isActive ?? existing.isActive,
        })
      : await prisma.universalForm.update({
          where: { id: existing.id },
          data: {
            name: data.name ?? existing.name,
            slug,
            description: data.description === undefined ? existing.description : data.description,
            fields,
            successMessage:
              data.successMessage === undefined ? existing.successMessage : data.successMessage,
            isActive: data.isActive ?? existing.isActive,
          },
        });

    const count = useFirestore
      ? await countFirestoreUniversalFormSubmissions(updated.id)
      : await prisma.universalFormSubmission.count({
          where: { formId: updated.id },
        });

    sendSuccess(res, {
      form: {
        ...updated,
        publicPath: `/candidates-form/${updated.slug}`,
        submissionCount: count,
      },
    }, 'Universal Form updated successfully');
  } catch (err) {
    next(err);
  }
};

export const deleteUniversalForm = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const useFirestore = shouldReadFromFirestore('universalForms');
    const existing: any = useFirestore
      ? await findFirestoreUniversalFormById(req.params.id)
      : await prisma.universalForm.findUnique({
          where: { id: req.params.id },
          select: { id: true, name: true, slug: true },
        });

    if (!existing) {
      sendError(res, 'Universal Form not found', 404);
      return;
    }

    const updated: any = useFirestore
      ? await updateFirestoreModelDoc(
          'universalForm',
          existing.id,
          { isActive: false },
          { skipUniqueFields: ['slug'] }
        )
      : await prisma.universalForm.update({
          where: { id: existing.id },
          data: { isActive: false },
        });

    sendSuccess(res, {
      form: {
        id: updated.id,
        name: updated.name,
        slug: updated.slug,
        isActive: updated.isActive,
        publicPath: `/candidates-form/${updated.slug}`,
      },
    }, 'Universal Form deactivated successfully');
  } catch (err) {
    next(err);
  }
};

export const getPublicUniversalForm = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const slug = normalizeSlug(req.params.slug);

    const form: any = shouldReadFromFirestore('universalForms')
      ? await findFirestoreUniversalFormBySlug(slug, true)
      : await prisma.universalForm.findFirst({
          where: {
            slug,
            isActive: true,
          },
          select: {
            id: true,
            name: true,
            slug: true,
            description: true,
            fields: true,
            successMessage: true,
          },
        });

    if (!form) {
      sendError(res, 'Candidate form not found or inactive', 404);
      return;
    }

    sendSuccess(res, {
      form: {
        ...form,
        publicPath: `/candidates-form/${form.slug}`,
      },
    });
  } catch (err) {
    next(err);
  }
};

export const submitPublicUniversalForm = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  let resumeDraft: ResumeDraft | null = null;
  let resumeEmail = '';
  let resumePhone = '';
  try {
    const slug = normalizeSlug(req.params.slug);

    const useFirestore = shouldReadFromFirestore('universalForms');

    // Support slug lookup with safe fallback to default 'candidates-form'
    const form: any = useFirestore
      ? (await findFirestoreUniversalFormBySlug(slug, true)) ||
        (await findFirestoreUniversalFormBySlug('candidates-form', true))
      : (await prisma.universalForm.findFirst({
          where: { slug, isActive: true },
        })) ||
        (await prisma.universalForm.findFirst({
          where: { slug: 'candidates-form', isActive: true },
        }));

    if (!form) {
      sendError(res, 'Candidate form not found or inactive', 404);
      return;
    }

    const body = req.body || {};

    // 1. Recruiter Referral Attribution (Optional: non-blocking)
    const recruiterRef = String(
      body.recruiterRef || body.recruiterId || body.ref || body.sourcingRecruiterId || req.query.ref || req.query.recruiterRef || ''
    ).trim();

    const recruiter = recruiterRef ? await resolveRecruiterRef(recruiterRef) : null;
    if (recruiterRef && !recruiter) {
      console.log(`[UNIVERSAL FORM] Recruiter referral "${recruiterRef}" not found or inactive. Proceeding with registration without blocking candidate.`);
    }

    // 2. Job Resolution (Optional / Graceful: handle invalid, inactive, deleted gracefully)
    const rawJobId = String(body.jobId || body.targetJobId || req.query.jobId || req.query.targetJobId || '').trim();
    let targetJob: { id: string; title: string; status: string } | null = null;
    let jobNotice: string | null = null;

    if (rawJobId) {
      try {
        targetJob = useFirestore
          ? await findFirestoreUniversalFormJob(rawJobId)
          : await prisma.job.findFirst({
              where: {
                OR: [
                  { id: rawJobId },
                  { jobCode: { equals: rawJobId, mode: 'insensitive' } },
                  { slug: { equals: rawJobId, mode: 'insensitive' } },
                ],
              },
              select: { id: true, title: true, status: true },
            });

        if (!targetJob) {
          jobNotice = `Referenced job "${rawJobId}" is no longer available. Candidate registered under general talent pool.`;
          console.log(`[UNIVERSAL FORM] ${jobNotice}`);
        } else if (String(targetJob.status).toUpperCase() !== 'PUBLISHED') {
          jobNotice = `Referenced job "${targetJob.title}" is ${targetJob.status}. Candidate registered under general talent pool.`;
          console.log(`[UNIVERSAL FORM] ${jobNotice}`);
        }
      } catch (jobErr: any) {
        console.warn('[UNIVERSAL FORM] Job lookup warning:', jobErr?.message || jobErr);
      }
    }

    // 3. Validation
    const fullName = String(body.fullName || '').trim();
    const email = String(body.email || '').trim().toLowerCase();
    const phone = String(body.phone || '').trim();

    const fullAddress = String(body.fullAddress || body.address || '').trim();
    const city = String(body.city || '').trim();
    const state = String(body.state || '').trim();
    const legacyLocation = String(body.location || body.currentLocation || '').trim();
    const location =
      legacyLocation ||
      [city, state].filter(Boolean).join(', ') ||
      fullAddress ||
      'Not Specified';

    if (!fullName || !email || !phone) {
      sendError(
        res,
        'Full name, email, and phone number are required.',
        400
      );
      return;
    }

    const emailCheck = z.string().email().safeParse(email);
    if (!emailCheck.success) {
      sendError(res, 'Please provide a valid email address.', 400);
      return;
    }

    const phoneDigits = normalizeIndianPhone(phone);
    if (!phoneDigits) {
      sendError(res, 'Please provide a valid 10-digit Indian phone number.', 400);
      return;
    }

    // Validate configured mandatory fields
    const configuredFields = Array.isArray(form.fields) ? (form.fields as Array<Record<string, unknown>>) : [];
    const resumeField = configuredFields.find((field) => String(field.key || field.id || '').trim().toLowerCase() === 'resume');
    if (resumeField?.enabled === false && req.file) {
      sendError(res, 'This application form does not accept resumes.', 422);
      return;
    }
    if (resumeField?.enabled !== false && resumeField?.required === true && !req.file) {
      sendError(res, 'Attach a resume before submitting.', 422);
      return;
    }
    for (const field of configuredFields) {
      const key = String(field.key || '').trim();
      if (key.toLowerCase() === 'resume' || field.enabled === false || !field.required) continue;

      const value = key === 'location'
        ? location
        : body[key];

      if (value === undefined || value === null || String(value).trim() === '') {
        sendError(res, `${String(field.label || key)} is required.`, 400);
        return;
      }
    }

    resumeEmail = email;
    resumePhone = phoneDigits;
    const previousResume = req.file && driveUploadsEnabled() ? await findResumeOwner(resumeEmail, resumePhone) : null;
    const { legacy: uploadResult, draft } = await stageResume(req.file, fullName, Boolean(previousResume?.resumeUrl),
      body.resumeConsent, { previous: previousResume });
    resumeDraft = draft;

    const totalExp = parseOptionalNumber(body.totalExperience ?? body.experienceYears) ?? 0;
    const relExp = parseOptionalNumber(body.relevantExperience) ?? 0;
    const highestQual = String(body.highestQualification || body.education || '').trim() || undefined;
    const currSal = parseOptionalNumber(body.currentSalary ?? body.currentCtc);
    const expSal = parseOptionalNumber(body.expectedSalary ?? body.expectedCtc);
    const noticeDays = parseOptionalNumber(body.noticePeriodDays);
    const noticePeriod = body.noticePeriod ? String(body.noticePeriod) : (noticeDays ? `${noticeDays} Days` : undefined);

    const candidateData = {
      name: fullName,
      fullName,
      phone: phoneDigits,
      fatherName: String(body.fatherName || '').trim() || undefined,
      location,
      currentLocation: location,
      preferredLocation: String(body.preferredLocation || '').trim() || undefined,
      highestQualification: highestQual,
      education: highestQual,
      totalExperience: totalExp,
      relevantExperience: relExp,
      experienceYears: totalExp,
      currentCompany: String(body.currentCompany || '').trim() || undefined,
      currentDesignation: String(body.currentDesignation || '').trim() || undefined,
      previousCompany: String(body.previousCompany || '').trim() || undefined,
      currentSalary: currSal,
      expectedSalary: expSal,
      currentCtc: currSal,
      expectedCtc: expSal,
      noticePeriod,
      noticePeriodDays: noticeDays,
      skills: parseList(body.skills),
      languages: parseList(body.languages).length ? parseList(body.languages) : ['English', 'Hindi'],
      source: String(body.source || '').trim() || 'Candidate Registration Form',
      tags: parseList(body.tags),
      notes: String(body.notes || body.recruiterRemarks || '').trim() || undefined,
      feedback: String(body.feedback || '').trim() || undefined,
      dateOfJoin: parseDate(body.dateOfJoin),
    };

    // 4. Persistence within Transaction
    const result: any = useFirestore
      ? await submitFirestorePublicUniversalFormAtomic({
          form,
          email,
          phoneDigits,
          candidateData,
          recruiter,
          targetJob,
          uploadResult,
          resumeDraft,
          body,
          rawJobId,
          jobNotice,
          recruiterRef,
          originalFileName: req.file?.originalname || null,
        })
      : await prisma.$transaction(async (tx) => {
          const existingByEmail = await tx.candidate.findUnique({
            where: { email },
          });

          const existingByPhone = existingByEmail
            ? null
            : await tx.candidate.findFirst({
                where: { phone: { endsWith: phoneDigits } },
              });

          const existing = existingByEmail || existingByPhone;
          // A public referral is attribution, not permission to take over an existing candidate.
          const applicationRecruiterId = existing
            ? existing.ownerRecruiterId || existing.sourcingRecruiterId || null
            : recruiter?.id || null;

          let candidate;
          if (existing) {
            candidate = await tx.candidate.update({
              where: { id: existing.id },
              data: {
                ...candidateData,
                email: existing.email,
                resumeUrl: uploadResult?.fileUrl || existing.resumeUrl,
              },
            });
          } else {
            const candidateCode = await generateCandidateCode(tx);

            candidate = await tx.candidate.create({
              data: {
                candidateCode,
                email,
                resumeUrl: uploadResult?.fileUrl || '',
                ...candidateData,
                ownerRecruiterId: recruiter?.id || null,
                createdById: recruiter?.id || null,
                sourcingRecruiterId: recruiter?.id || null,
                status: recruiter ? 'Screening' : 'New',
              },
            });
          }

          let application = null;
          const isJobActive = targetJob && String(targetJob.status).toUpperCase() === 'PUBLISHED';

          if (isJobActive && targetJob) {
            const existingApplication = await tx.application.findUnique({
              where: {
                jobId_candidateId: {
                  jobId: targetJob.id,
                  candidateId: candidate.id,
                },
              },
              select: { id: true },
            });

            if (!existingApplication) {
              const appCode = await generateApplicationCode(tx);
              application = await tx.application.create({
                data: {
                  applicationCode: appCode,
                  candidateId: candidate.id,
                  jobId: targetJob.id,
                  recruiterId: applicationRecruiterId,
                  stage: 'APPLIED',
                  status: 'Submitted',
                  timeline: [{
                    stage: 'APPLIED',
                    at: new Date().toISOString(),
                    by: recruiter?.id || 'PUBLIC_FORM',
                  }],
                },
              });
            } else {
              application = existingApplication;
            }
          }

          const draftForApplication = resumeDraft && application ? { ...resumeDraft, applicationId: application.id } : resumeDraft;
          candidate = await attachPostgresResume(tx, candidate, draftForApplication, false);
          const activity = await tx.candidateActivity.create({
            data: {
              candidateId: candidate.id,
              userId: recruiter?.id || null,
              recruiterId: recruiter?.id || null,
              applicationId: application?.id || null,
              jobId: isJobActive && targetJob ? targetJob.id : null,
              action: 'PUBLIC_FORM_SUBMITTED',
              notes: String(body.feedback || body.notes || jobNotice || '').trim() || null,
              metadata: {
                formSlug: form.slug,
                recruiterRef: recruiter?.recruiterId || recruiterRef || null,
                jobTitle: targetJob?.title || body.jobTitle || body.targetJobTitle || null,
                rawJobId: rawJobId || null,
                jobNotice: jobNotice || null,
                source: 'UNIVERSAL_PUBLIC_FORM',
              },
            },
          });

          const submission = await tx.universalFormSubmission.create({
            data: {
              formId: form.id,
              candidateId: candidate.id,
              payload: {
                ...body,
                recruiterRef: recruiter?.recruiterId || recruiterRef || null,
                jobId: targetJob?.id || rawJobId || null,
                jobTitle: targetJob?.title || body.jobTitle || body.targetJobTitle || null,
                jobNotice: jobNotice || null,
                resumeFileName: req.file?.originalname || null,
              },
              resumeUrl: uploadResult?.fileUrl || null,
              resumeFileName: req.file?.originalname || null,
            },
          });

          return { candidate, submission, application, activity };
        });

    await finalizeSubmittedResume(req, resumeDraft, result.candidate);
    resumeDraft = null;

    // 5. Post-Submission Notification (Safe)
    try {
      const adminUserIds = useFirestore
        ? await listFirestoreActiveAdminUserIds()
        : (
            await prisma.user.findMany({
              where: {
                role: { in: ['ADMIN', 'SUPER_ADMIN'] },
                isActive: true,
              },
              select: { id: true },
            })
          ).map((a) => a.id);

      const userIdsToNotify = new Set<string>();
      adminUserIds.forEach((uid) => userIdsToNotify.add(uid));
      if (recruiter?.id) userIdsToNotify.add(recruiter.id);

      if (userIdsToNotify.size > 0) {
        await createNotifications(
          Array.from(userIdsToNotify).map((uid) => ({
            userId: uid,
            title: 'New Candidate Registration',
            message: `${result.candidate.fullName} submitted their profile via ${form.name || form.slug}${targetJob ? ` for "${targetJob.title}"` : ''}.`,
            type: 'CANDIDATE_REGISTERED',
            link: `/admin/candidates?id=${result.candidate.id}`,
          }))
        );
      }
    } catch (notifErr: any) {
      console.warn('[UNIVERSAL FORM NOTIFICATION ERROR]:', notifErr.message);
    }


    sendSuccess(
      res,
      {
        candidateId: result.candidate.id,
        candidateCode: result.candidate.candidateCode,
        submissionId: result.submission.id,
        applicationId: result.application?.id || null,
        recruiter: recruiter
          ? {
              id: recruiter.id,
              recruiterId: recruiter.recruiterId,
              name: recruiter.fullName,
              recruiterType: recruiter.recruiterType,
            }
          : null,
        job: targetJob
          ? { id: targetJob.id, title: targetJob.title }
          : null,
        formSlug: form.slug,
        jobNotice: jobNotice || undefined,
      },
      form.successMessage || 'Your candidate profile has been submitted successfully.',
      201
    );
  } catch (err: any) {
    await settleFailedResume(resumeDraft, async () => (await findResumeOwner(resumeEmail, resumePhone))?.resumeStorage);
    if (err?.code === 'P2002') {
      sendError(res, 'A candidate with these details already exists. Please verify your email and phone number.', 409);
      return;
    }
    console.error('[UNIVERSAL FORM SUBMIT ERROR]:', {
      name: err?.name,
      code: err?.code,
      message: err?.message,
    });
    next(err);
  }
};

export const getUniversalFormSubmissions = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { page = '1', limit = '20' } = req.query;
    const pageNum = Math.max(1, Number.parseInt(String(page), 10) || 1);
    const limitNum = Math.min(100, Math.max(1, Number.parseInt(String(limit), 10) || 20));
    const useFirestore = shouldReadFromFirestore('universalForms');

    const form: any = useFirestore
      ? await findFirestoreUniversalFormById(req.params.id)
      : await prisma.universalForm.findUnique({
          where: { id: req.params.id },
          select: { id: true },
        });

    if (!form) {
      sendError(res, 'Universal Form not found', 404);
      return;
    }

    const [total, submissions] = useFirestore
      ? await (async () => {
          const r = await listFirestoreUniversalFormSubmissions(form.id, pageNum, limitNum);
          return [r.total, r.submissions] as const;
        })()
      : await (async () => {
          const skip = (pageNum - 1) * limitNum;
          return prisma.$transaction([
            prisma.universalFormSubmission.count({ where: { formId: form.id } }),
            prisma.universalFormSubmission.findMany({
              where: { formId: form.id },
              orderBy: { createdAt: 'desc' },
              skip,
              take: limitNum,
            }),
          ]);
        })();

    sendSuccess(res, {
      submissions,
      pagination: {
        total,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    next(err);
  }
};
