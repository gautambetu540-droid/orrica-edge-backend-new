import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { Prisma, VoiceScreeningDecision, VoiceScreeningStatus } from '@prisma/client';
import { z } from 'zod';
import { generateCandidateCode } from '../utils/codeGenerators';
import { prisma } from '../prisma/client';
import { authenticateJwt, requireRoles } from '../middlewares/auth.middleware';
import { identifyAudio } from '../services/voiceScreening/audio';
import { geminiReview, CONSENT_VERSION, DEFAULT_PROFILES, DEFAULT_RUBRIC, hash, inviteToken, publicScreeningOrigin, rubricSchema, validToken, voiceEnabled, voiceLimits, voiceProcessor } from '../services/voiceScreening/config';
import { readVoiceFile, reserveVoiceFileId, storeVoiceFile, provisionProductionVoiceRoot } from '../services/voiceScreening/drive';
import { UNIVERSAL_QUESTION, UNIVERSAL_CONSENT, universalEnabled, normalizeIndianMobile, publicInput, manualAssessmentSchema, totalManualScore, proficiency } from '../services/voiceScreening/universal';
import { runVoiceMaintenance, expireOne } from '../services/voiceScreening/processing';

const router = Router();
const staff = [authenticateJwt, requireRoles('ADMIN', 'SUPER_ADMIN', 'RECRUITER', 'FREELANCE_RECRUITER')];
const admin = requireRoles('ADMIN', 'SUPER_ADMIN');
const run = (handler: (req: Request, res: Response) => Promise<unknown>): RequestHandler =>
  (req, res, next) => { void handler(req, res).catch(next); };
const fail = (res: Response, status: number, message: string) => res.status(status).json({ success: false, message });
const ok = (res: Response, data: unknown, status = 200) => res.status(status).json({ success: true, data });
const isAdmin = (req: Request) => req.user?.role === 'ADMIN' || req.user?.role === 'SUPER_ADMIN';
const window = 15 * 60_000;
const publicLimit = rateLimit({ windowMs: window, max: 50, standardHeaders: true, legacyHeaders: false });
const uploadLimit = rateLimit({ windowMs: window, max: 15, standardHeaders: true, legacyHeaders: false });

export const checkVoiceOrigin: RequestHandler = (req, res, next) => {
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' });
  if (!voiceEnabled()) { fail(res, 404, 'Voice screening is unavailable'); return; }
  const origin = req.get('origin');
  if (origin && origin !== publicScreeningOrigin()) { fail(res, 403, 'Origin is not permitted'); return; }
  next();
};

const recruiterFields = { select: { id: true, fullName: true } } satisfies Prisma.UserDefaultArgs;

async function candidateScope(req: Request): Promise<Prisma.CandidateWhereInput | null> {
  const actor = await prisma.user.findUnique({
    where: { id: req.user!.userId },
    select: { isActive: true, role: true, recruiterId: true },
  });
  if (!actor?.isActive || actor.role !== req.user!.role) return null;
  if (isAdmin(req)) return {};
  const ids = [req.user!.userId, ...(actor.recruiterId ? [actor.recruiterId] : [])];
  return { isArchived: false, OR: [
    { ownerRecruiterId: { in: ids } }, { sourcingRecruiterId: { in: ids } }, { createdById: { in: ids } },
    { assignedRecruiterIds: { hasSome: ids } }, { applications: { some: { recruiterId: { in: ids } } } },
    { tags: { hasSome: ids.map(id => `assignedRecruiter:${id}`) } },
  ] };
}

const rowFields = {
  id: true, roleTitle: true, status: true, decision: true, manualScore: true, submittedAt: true,
  createdAt: true, expiresAt: true, updatedAt: true, errorCode: true, assessment: true, deleteAfter: true,
  publicName: true, publicPhone: true, publicLocation: true, recordingSeconds: true, assignedRecruiterId: true, manualAssessment: true,
  candidate: { select: { id: true, candidateCode: true, fullName: true, phone: true, currentLocation: true, location: true, isArchived: true, ownerRecruiter: recruiterFields } },
  application: { select: { recruiter: { select: { id: true, fullName: true } } } },
} satisfies Prisma.VoiceScreeningSelect;

router.get('/public', publicLimit, run(async (req, res) => {
  const token = req.get('authorization')?.match(/^Voice ([A-Za-z0-9_-]+)$/)?.[1] || '';
  if (!validToken(token)) return fail(res, 404, 'This screening link is invalid or expired');
  const record = await prisma.voiceScreening.findUnique({
    where: { tokenHash: hash(token) },
    select: { expiresAt: true, status: true, submittedAt: true, question: true, technicalPrompt: true,
      seconds: true, roleTitle: true, candidate: { select: { fullName: true, phone: true, relevantExperience: true, experienceYears: true, isArchived: true } } },
  });
  if (!record || record.expiresAt <= new Date() || !record.candidate || record.candidate.isArchived ||
      record.status === 'REVOKED' || record.status === 'DELETED' || record.status === 'DELETION_PENDING') {
    return fail(res, 404, 'This screening link is invalid or expired');
  }
  if (record.submittedAt) return ok(res, { submitted: true });
  const { fullName, phone, relevantExperience, experienceYears } = record.candidate;
  const processor = voiceProcessor();
  return ok(res, {
    fullName, phone, experienceYears: relevantExperience ?? experienceYears, roleTitle: record.roleTitle,
    question: record.question, technicalPrompt: record.technicalPrompt,
    seconds: record.seconds, maxBytes: voiceLimits().maxBytes, retentionDays: voiceLimits().retentionDays,
    consentVersion: processor?.consentVersion || CONSENT_VERSION,
    processorName: processor?.serviceName,
  });
}));

const multipart: RequestHandler = (req, res, next) => {
  const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: voiceLimits().maxBytes, fields: 5, parts: 8, fieldSize: 256 } }).single('audio');
  upload(req, res, (error) => {
    if (!error) { next(); return; }
    fail(res, error instanceof multer.MulterError && error.code === 'LIMIT_FILE_SIZE' ? 413 : 400, 'Upload a single audio file within the indicated size limit');
  });
};
let uploading = 0;
const capacity: RequestHandler = (_req, res, next) => {
  if (uploading >= 3) { res.setHeader('Retry-After', '10'); fail(res, 429, 'Upload capacity reached. Please try again shortly.'); return; }
  uploading += 1;
  let released = false;
  const release = () => { if (!released) { uploading -= 1; released = true; } };
  res.once('finish', release);
  res.once('close', release);
  next();
};

const checkInvite: RequestHandler = (req, res, next) => {
  const token = req.get('authorization')?.match(/^Voice ([A-Za-z0-9_-]+)$/)?.[1] || '';
  if (!validToken(token)) { fail(res, 404, 'This screening link is invalid or expired'); return; }
  void prisma.voiceScreening.findUnique({
    where: { tokenHash: hash(token) }, include: { candidate: { select: { isArchived: true } } },
  }).then(record => {
    if (!record || record.expiresAt <= new Date() || !record.candidate || record.candidate.isArchived ||
        ['REVOKED', 'DELETED', 'DELETION_PENDING'].includes(record.status)) {
      fail(res, 404, 'This screening link is invalid or expired'); return;
    }
    if (record.submittedAt) { ok(res, { submitted: true }); return; }
    res.locals.voice = record;
    next();
  }).catch(next);
};

// Local review never authorizes an external processing job.
const LOCAL_CONSENT = 'voice-local-gemini-nano-adult-optin-v1';
function publicReviewConsent(input: unknown, approved: ReturnType<typeof geminiReview>) {
  if (approved && input === approved.consentVersion) return approved.consentVersion;
  if (!approved && input === LOCAL_CONSENT) return LOCAL_CONSENT;
  return UNIVERSAL_CONSENT;
}

router.get('/universal', publicLimit, run(async (_req, res) => {
  if (!universalEnabled() || voiceLimits().maxSeconds < 180) return fail(res, 404, 'Public screening is unavailable');
  return ok(res, { question: UNIVERSAL_QUESTION, seconds: 180, minSeconds: 60, maxBytes: voiceLimits().maxBytes,
    retentionDays: voiceLimits().retentionDays, consentVersion: UNIVERSAL_CONSENT, geminiConsentVersion: geminiReview()?.consentVersion,
    localConsentVersion: geminiReview() ? undefined : LOCAL_CONSENT });
}));

const universalGate: RequestHandler = (req, res, next) => {
  if (!universalEnabled() || voiceLimits().maxSeconds < 180) { fail(res, 404, 'Public screening is unavailable'); return; }
  if (req.get('origin') !== publicScreeningOrigin()) { fail(res, 403, 'Origin is not permitted'); return; }
  next();
};
// Scoped to one screening, not an ATS account or a public lookup token.
function receiptFor(record: { id: string; publicName: string | null }, submittedAt: Date) {
  if (!record.publicName) return undefined;
  const id = record.id.toUpperCase();
  return { name: record.publicName, submittedAt,
    candidateRef: 'OE-C-' + id.slice(-12), assessmentRef: 'OE-VS-' + id.slice(0, 13) };
}

const universalClaim = run(async (req, res) => {
  const approved = geminiReview();
  const requestedConsent = publicReviewConsent(req.body?.consent, approved);
  const parsed = publicInput.extend({ consent: z.literal(requestedConsent) }).safeParse(req.body);
  const audio = req.file?.buffer && identifyAudio(req.file.buffer);
  if (!parsed.success || !audio?.seconds || audio.seconds < 60 || audio.seconds > 181) {
    return fail(res, 422, 'Enter valid details, consent and an audio recording of 60–180 seconds');
  }
  const data = parsed.data;
  const tokenHash = hash('universal:' + data.submissionKey);
  const duplicateKey = hash(data.phone + ':' + new Date().toISOString().slice(0, 10));
  let record = await prisma.voiceScreening.findUnique({ where: { tokenHash }, include: { candidate: { select: { isArchived: true } } } });
  if (!record) {
    try {
      record = await prisma.voiceScreening.create({
        data: { createdById: 'PUBLIC', tokenHash, publicName: data.fullName, publicPhone: data.phone,
          publicLocation: data.location, publicDuplicateKey: duplicateKey, expiresAt: new Date(Date.now() + 72 * 3600_000),
          question: UNIVERSAL_QUESTION, roleTitle: 'General Screening', seconds: 180, rubric: DEFAULT_RUBRIC,
          recordingSeconds: Math.round(audio.seconds), audioHash: hash(req.file!.buffer),
          events: { create: { action: 'PUBLIC_UPLOAD_STARTED' } } },
        include: { candidate: { select: { isArchived: true } } },
      });
    } catch (error) {
      if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
      record = await prisma.voiceScreening.findUnique({ where: { tokenHash }, include: { candidate: { select: { isArchived: true } } } });
    }
  }
  if (!record || record.publicPhone !== data.phone || record.publicName !== data.fullName ||
      record.publicLocation !== data.location || (record.audioHash && record.audioHash !== hash(req.file!.buffer))) {
    return fail(res, 409, 'A screening for this mobile number has already been started today. Contact our recruitment team if you need help.');
  }
  if (record.submittedAt) return ok(res, { submitted: true, receipt: receiptFor(record, record.submittedAt) });
  if (record.expiresAt <= new Date() || !['INVITED','UPLOADING'].includes(record.status)) return fail(res, 409, 'This submission has expired');
  res.locals.voice = record;
  return submitRecording(req, res);
});
router.post('/universal', universalGate, uploadLimit, capacity, multipart, universalClaim);
router.post('/public', uploadLimit, checkInvite, capacity, multipart, run(submitRecording));

async function submitRecording(req: Request, res: Response) {
  const record = res.locals.voice as Prisma.VoiceScreeningGetPayload<{ include: { candidate: { select: { isArchived: true } } } }>;
  const file = req.file;
  const approved = geminiReview();
  const processor = record.publicPhone
    ? (approved && req.body?.consent === approved.consentVersion ? approved : null)
    : voiceProcessor();
  const consentVersion = processor?.consentVersion || (record.publicPhone ? publicReviewConsent(req.body?.consent, approved) : CONSENT_VERSION);
  if (req.body?.consent !== consentVersion || !file?.buffer) return fail(res, 400, 'Consent and an audio recording are required');
  const audio = identifyAudio(file.buffer);
  if (!audio || (audio.seconds !== undefined && (audio.seconds < (record.publicPhone ? 60 : 0.35) || audio.seconds > record.seconds + 1))) {
    return fail(res, 422, 'Upload a valid audio recording within the allowed duration');
  }
  const digest = hash(file.buffer);
  if (record.audioHash && record.audioHash !== digest) return fail(res, 409, 'Retry with the original recording or ask your recruiter for a new link');
  const now = new Date();
  if (record.lockExpiresAt && record.lockExpiresAt > now) {
    res.setHeader('Retry-After', '5');
    return fail(res, 409, 'Your recording is still being uploaded. Retry with the same recording shortly.');
  }
  const lockId = randomUUID();
  const driveId = record.driveId || await reserveVoiceFileId().catch(() => null);
  if (!driveId) return fail(res, 503, 'Recording storage is temporarily unavailable. Keep your recording and retry.');
  const claim = await prisma.voiceScreening.updateMany({
    where: { id: record.id, expiresAt: { gt: now }, submittedAt: null, status: { in: ['INVITED', 'UPLOADING'] },
      OR: [{ lockExpiresAt: null }, { lockExpiresAt: { lte: now } }], audioHash: record.audioHash },
    data: { driveId, audioHash: digest, audioBytes: file.size, recordingSeconds: audio.seconds == null ? null : Math.round(audio.seconds), mimeType: audio.mime, status: 'UPLOADING', lockId,
      lockExpiresAt: new Date(now.getTime() + 180_000), consentVersion, consentedAt: now,
      deleteAfter: record.deleteAfter || new Date(now.getTime() + voiceLimits().retentionDays * 86400_000) },
  });
  if (claim.count !== 1) {
    const latest = await prisma.voiceScreening.findUnique({ where: { id: record.id }, select: { submittedAt: true } });
    return latest?.submittedAt ? ok(res, { submitted: true, receipt: receiptFor(record, latest.submittedAt) }) : fail(res, 409, 'Submission in progress. Retry with the same recording.');
  }
  res.setTimeout(100_000);
  try {
    await storeVoiceFile(driveId, record.publicPhone ? record.id : record.candidateId!, record.createdAt, file.buffer, audio, digest);
    const submittedAt = new Date();
    await prisma.$transaction(async (tx) => {
      const changed = await tx.voiceScreening.updateMany({
        where: { id: record.id, lockId, status: 'UPLOADING' },
        data: { submittedAt, lockId: null, lockExpiresAt: null, status: processor ? 'QUEUED' : 'MANUAL_REVIEW_REQUIRED',
          availableAt: processor ? submittedAt : null, sheetDirtyAt: submittedAt },
      });
      if (changed.count !== 1) throw new Error('Voice submission lease changed');
      await tx.voiceScreeningEvent.create({ data: { screeningId: record.id, action: 'SUBMITTED' } });
    });
    return ok(res, { submitted: true, receipt: receiptFor(record, submittedAt) }, 201);
  } catch {
    await prisma.voiceScreening.updateMany({ where: { id: record.id, lockId }, data: { lockId: null, lockExpiresAt: null } }).catch(() => undefined);
    return fail(res, 503, 'Recording storage is temporarily unavailable. Keep your recording and retry.');
  }
}

const inputTemplate = z.object({
  name: z.string().trim().min(2).max(100), question: z.string().trim().min(10).max(1000),
  technicalPrompt: z.string().trim().max(1000).nullable().optional(), seconds: z.number().int().min(30).max(180),
  rubric: rubricSchema, minimumScore: z.number().int().min(0).max(100).nullable().optional(),
}).strict();

router.get('/templates', ...staff, run(async (req, res) => {
  if (!(await candidateScope(req))) return fail(res, 403, 'Account unavailable');
  const custom = await prisma.voiceScreeningTemplate.findMany({ orderBy: { name: 'asc' }, take: 100 });
  return ok(res, [...custom, ...DEFAULT_PROFILES.filter(p => !custom.some(c => c.name === p.name))]);
}));

router.post('/templates', ...staff, admin, run(async (req, res) => {
  if (!(await candidateScope(req))) return fail(res, 403, 'Account unavailable');
  const input = inputTemplate.safeParse(req.body);
  if (!input.success || input.data.seconds > voiceLimits().maxSeconds) return fail(res, 400, 'Invalid assessment profile');
  return ok(res, await prisma.voiceScreeningTemplate.upsert({
    where: { name: input.data.name }, create: input.data, update: input.data,
  }));
}));

const code = z.string().trim().min(3).max(100);
router.get('/candidate', ...staff, run(async (req, res) => {
  const key = code.safeParse(req.query.code);
  const scope = await candidateScope(req);
  if (!key.success || !scope) return fail(res, 404, 'Candidate not found');
  const candidate = await prisma.candidate.findFirst({
    where: { AND: [scope, { isArchived: false, OR: [{ candidateCode: key.data.toUpperCase() }, { id: key.data }] }] },
    select: { id: true, fullName: true, applications: { take: 40, orderBy: { appliedAt: 'desc' }, select: { id: true, job: { select: { title: true } } } } },
  });
  return candidate ? ok(res, candidate) : fail(res, 404, 'Candidate not found');
}));

const inviteInput = z.object({
  candidateId: code, applicationId: z.string().uuid().optional(), roleTitle: z.string().trim().min(2).max(120).optional(),
  templateId: z.string().trim().min(2).max(100), question: z.string().trim().min(10).max(1000).optional(),
  seconds: z.number().int().min(30).max(180).optional(),
}).strict();

function inviteResponse(id: string, token: string, seconds: number, expiresAt: Date) {
  const url = `${publicScreeningOrigin()}/screening#${token}`;
  return { id, url, expiresAt, message: `Hi, thank you for your interest in this opportunity. Please complete a quick ${seconds}-second English voice screening using the link below.\n\nNo preparation or app installation is required. Just speak naturally.\n\n${url}` };
}

router.post('/invite', ...staff, run(async (req, res) => {
  const input = inviteInput.safeParse(req.body);
  if (!input.success) return fail(res, 400, 'Invalid screening invitation');
  const scope = await candidateScope(req);
  const data = input.data;
  if (!scope) return fail(res, 403, 'Account unavailable');
  const candidate = await prisma.candidate.findFirst({
    where: { AND: [scope, { id: data.candidateId, isArchived: false }] }, select: { id: true },
  });
  if (!candidate) return fail(res, 404, 'Candidate not found');
  const application = data.applicationId ? await prisma.application.findFirst({
    where: { id: data.applicationId, candidateId: candidate.id }, select: { id: true, job: { select: { title: true } } },
  }) : null;
  if ((data.applicationId && !application) || (!application && !data.roleTitle)) return fail(res, 400, 'Choose an application or enter the role');
  const template = await prisma.voiceScreeningTemplate.findUnique({ where: { id: data.templateId } })
    || DEFAULT_PROFILES.find(item => item.id === data.templateId);
  if (!template) return fail(res, 404, 'Assessment profile not found');
  const seconds = data.seconds ?? template.seconds;
  if (seconds > voiceLimits().maxSeconds) return fail(res, 400, 'Recording length exceeds the configured limit');
  const token = inviteToken();
  const expiresAt = new Date(Date.now() + 72 * 3600_000);
  const record = await prisma.voiceScreening.create({ data: {
    candidateId: candidate.id, applicationId: application?.id, roleTitle: application?.job.title || data.roleTitle!,
    question: data.question || template.question, technicalPrompt: template.technicalPrompt, seconds,
    rubric: rubricSchema.parse(template.rubric), minimumScore: template.minimumScore,
    tokenHash: hash(token), expiresAt, createdById: req.user!.userId,
    events: { create: { action: 'INVITED', actorId: req.user!.userId } },
  }, select: { id: true } });
  return ok(res, inviteResponse(record.id, token, seconds, expiresAt), 201);
}));

router.get('/recruiters', ...staff, admin, run(async (req, res) => {
  if (!(await candidateScope(req))) return fail(res, 403, 'Account unavailable');
  return ok(res, await prisma.user.findMany({
    where: { isActive: true, OR: [
      { role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] } },
      { ownedCandidates: { some: { voiceScreenings: { some: {} } } } },
      { assignedApplications: { some: { voiceScreenings: { some: {} } } } },
    ] },
    select: recruiterFields.select,
    orderBy: [{ fullName: 'asc' }, { id: 'asc' }],
    take: 250,
  }));
}));

router.get('/records', ...staff, run(async (req, res) => {
  const scope = await candidateScope(req);
  if (!scope) return fail(res, 403, 'Account unavailable');
  const page = Math.min(1000, Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1));
  const query = String(req.query.q || '').trim().slice(0, 100);
  const status = z.nativeEnum(VoiceScreeningStatus).safeParse(req.query.status);
  if (req.query.status && !status.success) return fail(res, 400, 'Invalid status filter');
  const recruiter = code.safeParse(req.query.recruiterId);
  if (req.query.recruiterId && !isAdmin(req)) return fail(res, 403, 'Recruiter filtering is limited to administrators');
  if (req.query.recruiterId && !recruiter.success) return fail(res, 400, 'Invalid recruiter filter');
  const accessible: Prisma.VoiceScreeningWhereInput = isAdmin(req) ? {} : { OR: [{ publicPhone: null, candidate: { is: scope } }, { assignedRecruiterId: req.user!.userId }] };
  const recruiterScope: Prisma.VoiceScreeningWhereInput = recruiter.success ? { OR: [
    { assignedRecruiterId: recruiter.data },
    { application: { is: { recruiterId: recruiter.data } } },
    { AND: [
      { OR: [{ applicationId: null }, { application: { is: { recruiterId: null } } }] },
      { candidate: { is: { ownerRecruiterId: recruiter.data } } },
    ] },
  ] } : {};
  const dateRange = z.object({ from: z.string().date().optional(), to: z.string().date().optional(),
    minScore: z.coerce.number().int().min(0).max(100).optional(), maxScore: z.coerce.number().int().min(0).max(100).optional(),
    sort: z.enum(['newest','oldest','score']).default('newest') }).safeParse({
      from: req.query.from || undefined, to: req.query.to || undefined, minScore: req.query.minScore || undefined,
      maxScore: req.query.maxScore || undefined, sort: req.query.sort || undefined,
    });
  if (!dateRange.success) return fail(res, 400, 'Invalid date or score filter');
  const filters = dateRange.data;
  const submittedAt = { ...(filters.from ? { gte: new Date(filters.from + 'T00:00:00Z') } : {}),
    ...(filters.to ? { lt: new Date(new Date(filters.to + 'T00:00:00Z').getTime() + 86400_000) } : {}) };
  const manualScore = { ...(filters.minScore != null ? { gte: filters.minScore } : {}), ...(filters.maxScore != null ? { lte: filters.maxScore } : {}) };
  const where: Prisma.VoiceScreeningWhereInput = { AND: [accessible,
    Object.keys(submittedAt).length ? { submittedAt } : {}, Object.keys(manualScore).length ? { manualScore } : {}, { OR: [{ publicPhone: null }, { submittedAt: { not: null } }] }, recruiterScope, status.success ? { status: status.data } : {}, query ? {
    OR: [
      ...(/^OE-VS-[0-9a-f]{8}-[0-9a-f]{4}$/i.test(query) ? [{ id: { startsWith: query.slice(6).toLowerCase() } }] : []),
      ...(/^OE-C-[0-9a-f]{12}$/i.test(query) ? [{ id: { endsWith: query.slice(5).toLowerCase() } }] : []),
      { publicName: { contains: query, mode: 'insensitive' } }, { publicPhone: { contains: query } }, { publicLocation: { contains: query, mode: 'insensitive' } }, { roleTitle: { contains: query, mode: 'insensitive' } }, { candidate: { is: { OR: [
      { currentLocation: { contains: query, mode: 'insensitive' } }, { fullName: { contains: query, mode: 'insensitive' } }, { candidateCode: { contains: query, mode: 'insensitive' } }, { phone: { contains: query } },
    ] } } }],
  } : {}] };
  const [rows, total, groups] = await Promise.all([
    prisma.voiceScreening.findMany({ where, select: rowFields, take: 20, skip: (page - 1) * 20, orderBy: filters.sort === 'score' ? [{ manualScore: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }] : [{ createdAt: filters.sort === 'oldest' ? 'asc' : 'desc' }, { id: 'desc' }] }),
    prisma.voiceScreening.count({ where }),
    prisma.voiceScreening.groupBy({ by: ['status', 'decision'], where: { AND: [accessible, recruiterScope, { submittedAt: { not: null } }] }, _count: { _all: true } }),
  ]);
  const assignedIds = [...new Set(rows.flatMap(row => row.assignedRecruiterId ? [row.assignedRecruiterId] : []))];
  const assignedUsers = assignedIds.length ? await prisma.user.findMany({ where: { id: { in: assignedIds } }, select: recruiterFields.select }) : [];
  return ok(res, { rows: rows.map(({ assessment, ...row }) => {
    const scores = assessment as { overallScore?: number; technical?: { score?: number } } | null;
    return { ...row, receipt: row.submittedAt ? receiptFor(row, row.submittedAt) : undefined, assignedRecruiter: assignedUsers.find(user => user.id === row.assignedRecruiterId), englishScore: row.manualScore ?? scores?.overallScore, proficiency: proficiency(row.manualScore ?? scores?.overallScore), technicalScore: scores?.technical?.score };
  }),
    total, page, pageSize: 20, groups });
}));

async function staffRecord(req: Request) {
  const scope = await candidateScope(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!scope || !id.success) return null;
  return prisma.voiceScreening.findFirst({
    where: { id: id.data, ...(isAdmin(req) ? {} : { OR: [{ publicPhone: null, candidate: { is: scope } }, { assignedRecruiterId: req.user!.userId }] }) },
    select: { ...rowFields, driveId: true, mimeType: true, lockExpiresAt: true, lockId: true, candidateId: true, consentVersion: true,
      applicationId: true, question: true, technicalPrompt: true, seconds: true, rubric: true, minimumScore: true,
      recruiterNotes: true, events: { select: { id: true, action: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 50 } },
  });
}

router.get('/records/:id', ...staff, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record) return fail(res, 404, 'Screening not found');
  const { driveId, lockId, lockExpiresAt, consentVersion, ...safe } = record;
  const audioAvailable = Boolean(driveId && record.submittedAt && record.deleteAfter && record.deleteAfter > new Date() && !['DELETION_PENDING','DELETED'].includes(record.status));
  return ok(res, { ...safe, audioAvailable, receipt: record.submittedAt ? receiptFor(record, record.submittedAt) : undefined,
    localReviewAllowed: audioAvailable && Boolean(record.publicPhone) && consentVersion === LOCAL_CONSENT,
    canReanalyze: isAdmin(req) && audioAvailable && Boolean(consentVersion && (record.publicPhone ? geminiReview() : voiceProcessor())?.consentVersion === consentVersion) });
}));

router.get('/records/:id/audio', ...staff, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record?.driveId || !record.submittedAt || !record.deleteAfter || record.deleteAfter <= new Date() ||
      record.status === 'DELETION_PENDING' || record.status === 'DELETED') return fail(res, 404, 'Recording unavailable');
  const extensions: Record<string, string> = { 'audio/webm': 'webm', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/wav': 'wav' };
  const extension = extensions[record.mimeType || ''];
  if (!extension) return fail(res, 404, 'Recording unavailable');
  const bytes = await readVoiceFile(record.driveId).catch(() => null);
  if (!bytes) return fail(res, 503, 'Recording storage is temporarily unavailable');
  await prisma.voiceScreeningEvent.create({ data: { screeningId: record.id, action: 'AUDIO_ACCESSED', actorId: req.user!.userId } });
  res.type(record.mimeType!).setHeader('Content-Disposition', `attachment; filename="screening.${extension}"`);
  return res.send(bytes);
}));

const reviewInput = z.object({
  decision: z.nativeEnum(VoiceScreeningDecision),
  manualScore: z.number().int().min(0).max(100).nullable(),
  manualAssessment: manualAssessmentSchema.optional(),
  markManualReview: z.boolean().optional(),
  recruiterNotes: z.string().trim().max(3000).nullable(),
  updatedAt: z.string().datetime(),
}).strict();

router.patch('/records/:id/review', ...staff, run(async (req, res) => {
  const record = await staffRecord(req);
  const input = reviewInput.safeParse(req.body);
  if (!record) return fail(res, 404, 'Screening not found');
  if (!input.success || !record.submittedAt || ['DELETED','DELETION_PENDING'].includes(record.status)) return fail(res, 400, 'Invalid review');
  const { updatedAt, manualAssessment, markManualReview, ...data } = input.data;
  if (manualAssessment) data.manualScore = totalManualScore(manualAssessment.scores);
  const changed = await prisma.$transaction(async tx => {
    const result = await tx.voiceScreening.updateMany({
      where: { id: record.id, updatedAt: new Date(updatedAt) },
      data: { ...data, ...(manualAssessment ? { manualAssessment } : {}), ...(markManualReview ? { status: 'MANUAL_REVIEW_REQUIRED' as const } : manualAssessment ? { status: 'ANALYSIS_COMPLETED' as const } : {}), sheetDirtyAt: new Date() },
    });
    if (result.count) await tx.voiceScreeningEvent.create({ data: { screeningId: record.id, action: `REVIEW_${data.decision}`, actorId: req.user!.userId } });
    return result.count;
  });
  return changed ? ok(res, { saved: true }) : fail(res, 409, 'This screening changed. Reload it before saving your review.');
}));

router.patch('/records/:id/assign', ...staff, admin, run(async (req, res) => {
  const record = await staffRecord(req);
  const input = z.object({ recruiterId: z.string().uuid().nullable() }).strict().safeParse(req.body);
  if (!record?.submittedAt || !input.success || ['DELETED','DELETION_PENDING'].includes(record.status)) return fail(res, 400, 'Invalid assignment');
  if (input.data.recruiterId && !await prisma.user.findFirst({ where: { id: input.data.recruiterId, isActive: true, role: { in: ['RECRUITER','FREELANCE_RECRUITER'] } } })) return fail(res, 404, 'Active recruiter not found');
  await prisma.$transaction(async tx => {
    await tx.voiceScreening.update({ where: { id: record.id }, data: { assignedRecruiterId: input.data.recruiterId } });
    await tx.voiceScreeningEvent.create({ data: { screeningId: record.id, actorId: req.user!.userId, action: 'RECRUITER_ASSIGNED' } });
  });
  return ok(res, { saved: true });
}));

router.get('/records/:id/ats-matches', ...staff, admin, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record?.publicPhone) return fail(res, 404, 'Public screening not found');
  const matches = await prisma.$queryRaw<Array<{ id: string; fullName: string; candidateCode: string }>>`
    SELECT id, "fullName", "candidateCode" FROM candidates WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${record.publicPhone} LIMIT 20`;
  return ok(res, matches);
}));

router.post('/records/:id/link', ...staff, admin, run(async (req, res) => {
  const record = await staffRecord(req);
  const input = z.object({ candidateId: z.string().uuid() }).strict().safeParse(req.body);
  if (!record?.submittedAt || !record.publicPhone || !input.success || record.candidateId || ['DELETED','DELETION_PENDING'].includes(record.status)) return fail(res, 400, 'Invalid candidate link');
  const candidate = await prisma.candidate.findUnique({ where: { id: input.data.candidateId }, select: { phone: true, isArchived: true } });
  if (!candidate || candidate.isArchived || normalizeIndianMobile(candidate.phone) !== record.publicPhone) return fail(res, 409, 'Candidate mobile does not match');
  const changed = await prisma.$transaction(async tx => {
    const updated = await tx.voiceScreening.updateMany({ where: { id: record.id, candidateId: null }, data: { candidateId: input.data.candidateId } });
    if (updated.count) await tx.voiceScreeningEvent.create({ data: { screeningId: record.id, actorId: req.user!.userId, action: 'ATS_LINKED' } });
    return updated.count;
  });
  return changed ? ok(res, { saved: true }) : fail(res, 409, 'Screening already linked');
}));

router.post('/records/:id/convert', ...staff, admin, run(async (req, res) => {
  const record = await staffRecord(req);
  const input = z.object({ email: z.string().trim().email().max(254) }).strict().safeParse(req.body);
  if (!record?.submittedAt || !record.publicPhone || !record.publicName || record.candidateId ||
      ['DELETED','DELETION_PENDING'].includes(record.status) || !input.success) return fail(res, 400, 'Enter the candidate’s real email and choose an unlinked screening');
  const normalized = record.publicPhone;
  const email = input.data.email.toLowerCase();
  try {
    const candidate = await prisma.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'voice-convert:' + normalized}))`;
      const current = await tx.voiceScreening.findUnique({ where: { id: record.id }, select: { candidateId: true, status: true } });
      if (!current || current.candidateId || ['DELETED','DELETION_PENDING'].includes(current.status)) return null;
      const matches = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM candidates WHERE right(regexp_replace(phone, '[^0-9]', '', 'g'), 10) = ${normalized} OR lower(email) = ${email} LIMIT 1`;
      if (matches.length) return null;
      const candidateCode = await generateCandidateCode(tx);
      const created = await tx.candidate.create({ data: {
        candidateCode, fullName: record.publicName!, name: record.publicName!, phone: normalized, email,
        currentLocation: record.publicLocation, location: record.publicLocation || '', source: 'Voice Screening',
        createdById: req.user!.userId, ownerRecruiterId: record.assignedRecruiterId,
      }, select: { id: true, candidateCode: true } });
      const changed = await tx.voiceScreening.updateMany({ where: { id: record.id, candidateId: null, status: { notIn: ['DELETED','DELETION_PENDING'] } }, data: { candidateId: created.id } });
      if (!changed.count) throw new Error('SCREENING_CHANGED');
      await tx.voiceScreeningEvent.create({ data: { screeningId: record.id, actorId: req.user!.userId, action: 'ATS_CONVERTED' } });
      return created;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    return candidate ? ok(res, candidate, 201) : fail(res, 409, 'An ATS candidate already exists or this screening was linked. Use the matching workflow.');
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && ['P2002','P2034'].includes(error.code)) return fail(res, 409, 'A matching candidate or concurrent change exists. Refresh and link instead.');
    throw error;
  }
}));

router.post('/records/:id/reissue', ...staff, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record?.candidateId || record.publicPhone || record.candidate?.isArchived) return fail(res, 404, 'Active candidate not found');
  if (record.lockExpiresAt && record.lockExpiresAt > new Date()) return fail(res, 409, 'Wait for processing to complete');
  const token = inviteToken();
  const expiresAt = new Date(Date.now() + 72 * 3600_000);
  const result = await prisma.$transaction(async tx => {
    const changed = await tx.voiceScreening.updateMany({ where: { id: record.id, updatedAt: record.updatedAt },
      data: record.submittedAt ? { decision: 'NEW_RECORDING_REQUESTED', sheetDirtyAt: new Date() } :
        record.driveId ? { expiresAt: new Date() } : { status: 'REVOKED' } });
    if (!changed.count) return null;
    await tx.voiceScreeningEvent.create({ data: { screeningId: record.id, action: 'REISSUED', actorId: req.user!.userId } });
    return tx.voiceScreening.create({ data: {
      candidateId: record.candidateId, applicationId: record.applicationId, roleTitle: record.roleTitle,
      question: record.question, technicalPrompt: record.technicalPrompt, seconds: record.seconds,
      rubric: rubricSchema.parse(record.rubric), minimumScore: record.minimumScore, expiresAt, tokenHash: hash(token),
      createdById: req.user!.userId, events: { create: { action: 'INVITED', actorId: req.user!.userId } },
    }, select: { id: true } });
  });
  return result ? ok(res, inviteResponse(result.id, token, record.seconds, expiresAt), 201) : fail(res, 409, 'This screening changed. Reload it and try again.');
}));

router.post('/records/:id/reanalyze', ...staff, admin, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record?.submittedAt || !record.driveId || !record.deleteAfter || record.deleteAfter <= new Date()) return fail(res, 404, 'Recording unavailable');
  if (!record.consentVersion || (record.publicPhone ? geminiReview() : voiceProcessor())?.consentVersion !== record.consentVersion) return fail(res, 409, 'Approved analysis is unavailable for this recording');
  const updated = await prisma.voiceScreening.updateMany({
    where: { id: record.id, updatedAt: record.updatedAt, status: { in: ['ANALYSIS_COMPLETED', 'MANUAL_REVIEW_REQUIRED', 'ANALYSIS_FAILED'] } },
    data: { status: 'QUEUED', attempts: 0, analysisRevision: { increment: 1 }, availableAt: new Date(), errorCode: null,
      assessment: Prisma.DbNull, sheetDirtyAt: new Date() },
  });
  if (!updated.count) return fail(res, 409, 'Analysis cannot be rescheduled in this state');
  await prisma.voiceScreeningEvent.create({ data: { screeningId: record.id, action: 'ANALYSIS_REQUESTED', actorId: req.user!.userId } });
  return ok(res, { queued: true });
}));

router.delete('/records/:id/audio', ...staff, admin, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record?.driveId) return fail(res, 404, 'Recording unavailable');
  const updated = await prisma.voiceScreening.updateMany({
    where: { id: record.id, updatedAt: record.updatedAt, OR: [{ lockExpiresAt: null }, { lockExpiresAt: { lte: new Date() } }] },
    data: { status: 'DELETION_PENDING', deleteAfter: new Date(), lockId: null, lockExpiresAt: null },
  });
  if (!updated.count) return fail(res, 409, 'The recording is being processed. Try again shortly.');
  await prisma.voiceScreeningEvent.create({ data: { screeningId: record.id, action: 'DELETION_REQUESTED', actorId: req.user!.userId } });
  // Attempt only this explicitly selected recording. The scheduled worker retries any failure.
  await expireOne(record.id);
  const latest = await prisma.voiceScreening.findUnique({ where: { id: record.id }, select: { status: true } });
  return latest?.status === 'DELETED' ? ok(res, { deleted: true }) : ok(res, { queued: true }, 202);
}));

// Deliberate, worker-only setup. Refuse whenever public screening or AI is enabled.
router.post('/internal/provision-drive-folder', run(async (req, res) => {
  if (process.env.VOICE_SCREENING_STORAGE_SETUP_APPROVED !== 'true' ||
      publicScreeningOrigin() !== 'https://www.orricaedge.com' || universalEnabled() || voiceProcessor()) {
    return fail(res, 404, 'Storage setup unavailable');
  }
  const expected = process.env.VOICE_SCREENING_WORKER_SECRET || '';
  const provided = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1] || '';
  if (expected.length < 32 || !timingSafeEqual(Buffer.from(hash(expected)), Buffer.from(hash(provided)))) {
    return fail(res, 401, 'Unauthorized');
  }
  const folderId = await provisionProductionVoiceRoot().catch(() => null);
  return folderId ? ok(res, { folderId, private: true }) : fail(res, 503, 'Private storage setup failed');
}));

router.post('/maintenance', run(async (req, res) => {
  const expected = process.env.VOICE_SCREENING_WORKER_SECRET || '';
  const provided = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1] || '';
  if (expected.length < 32 || !timingSafeEqual(Buffer.from(hash(expected)), Buffer.from(hash(provided)))) return fail(res, 401, 'Unauthorized');
  res.setTimeout(100_000);
  return ok(res, await runVoiceMaintenance());
}));

export default router;
