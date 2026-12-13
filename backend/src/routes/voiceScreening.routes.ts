import { randomUUID, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response, type NextFunction, type RequestHandler } from 'express';
import rateLimit from 'express-rate-limit';
import multer from 'multer';
import { Prisma, VoiceScreeningDecision, VoiceScreeningStatus } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../prisma/client';
import { authenticateJwt, requireRoles } from '../middlewares/auth.middleware';
import { identifyAudio } from '../services/voiceScreening/audio';
import { CONSENT_VERSION, DEFAULT_PROFILES, hash, inviteToken, publicScreeningOrigin, rubricSchema, validToken, voiceEnabled, voiceLimits, voiceProcessor } from '../services/voiceScreening/config';
import { readVoiceFile, reserveVoiceFileId, storeVoiceFile } from '../services/voiceScreening/drive';
import { runVoiceMaintenance } from '../services/voiceScreening/processing';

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
  candidate: { select: { id: true, candidateCode: true, fullName: true, phone: true, isArchived: true, ownerRecruiter: recruiterFields } },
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
  const upload = multer({ storage: multer.memoryStorage(), limits: { files: 1, fileSize: voiceLimits().maxBytes, fields: 2, parts: 4, fieldSize: 120 } }).single('audio');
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

router.post('/public', uploadLimit, checkInvite, capacity, multipart, run(async (req, res) => {
  const record = res.locals.voice as Prisma.VoiceScreeningGetPayload<{ include: { candidate: { select: { isArchived: true } } } }>;
  const file = req.file;
  const processor = voiceProcessor();
  const consentVersion = processor?.consentVersion || CONSENT_VERSION;
  if (req.body?.consent !== consentVersion || !file?.buffer) return fail(res, 400, 'Consent and an audio recording are required');
  const audio = identifyAudio(file.buffer);
  if (!audio || (audio.seconds !== undefined && (audio.seconds < 0.35 || audio.seconds > record.seconds + 1))) {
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
    data: { driveId, audioHash: digest, audioBytes: file.size, mimeType: audio.mime, status: 'UPLOADING', lockId,
      lockExpiresAt: new Date(now.getTime() + 180_000), consentVersion, consentedAt: now,
      deleteAfter: record.deleteAfter || new Date(now.getTime() + voiceLimits().retentionDays * 86400_000) },
  });
  if (claim.count !== 1) {
    const latest = await prisma.voiceScreening.findUnique({ where: { id: record.id }, select: { submittedAt: true } });
    return latest?.submittedAt ? ok(res, { submitted: true }) : fail(res, 409, 'Submission in progress. Retry with the same recording.');
  }
  res.setTimeout(100_000);
  try {
    await storeVoiceFile(driveId, record.candidateId!, record.createdAt, file.buffer, audio, digest);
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
    return ok(res, { submitted: true }, 201);
  } catch {
    await prisma.voiceScreening.updateMany({ where: { id: record.id, lockId }, data: { lockId: null, lockExpiresAt: null } }).catch(() => undefined);
    return fail(res, 503, 'Recording storage is temporarily unavailable. Keep your recording and retry.');
  }
}));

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
    where: { OR: [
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
  const accessible: Prisma.VoiceScreeningWhereInput = isAdmin(req) ? {} : { candidate: { is: scope } };
  const recruiterScope: Prisma.VoiceScreeningWhereInput = recruiter.success ? { OR: [
    { application: { is: { recruiterId: recruiter.data } } },
    { AND: [
      { OR: [{ applicationId: null }, { application: { is: { recruiterId: null } } }] },
      { candidate: { is: { ownerRecruiterId: recruiter.data } } },
    ] },
  ] } : {};
  const where: Prisma.VoiceScreeningWhereInput = { AND: [accessible, recruiterScope, status.success ? { status: status.data } : {}, query ? {
    OR: [{ roleTitle: { contains: query, mode: 'insensitive' } }, { candidate: { is: { OR: [
      { fullName: { contains: query, mode: 'insensitive' } }, { candidateCode: { contains: query, mode: 'insensitive' } }, { phone: { contains: query } },
    ] } } }],
  } : {}] };
  const [rows, total, groups] = await Promise.all([
    prisma.voiceScreening.findMany({ where, select: rowFields, take: 20, skip: (page - 1) * 20, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] }),
    prisma.voiceScreening.count({ where }),
    prisma.voiceScreening.groupBy({ by: ['status', 'decision'], where: { AND: [accessible, recruiterScope, { submittedAt: { not: null } }] }, _count: { _all: true } }),
  ]);
  return ok(res, { rows: rows.map(({ assessment, ...row }) => {
    const scores = assessment as { overallScore?: number; technical?: { score?: number } } | null;
    return { ...row, englishScore: scores?.overallScore, technicalScore: scores?.technical?.score };
  }),
    total, page, pageSize: 20, groups });
}));

async function staffRecord(req: Request) {
  const scope = await candidateScope(req);
  const id = z.string().uuid().safeParse(req.params.id);
  if (!scope || !id.success) return null;
  return prisma.voiceScreening.findFirst({
    where: { id: id.data, ...(isAdmin(req) ? {} : { candidate: { is: scope } }) },
    select: { ...rowFields, driveId: true, mimeType: true, lockExpiresAt: true, lockId: true, candidateId: true, consentVersion: true,
      applicationId: true, question: true, technicalPrompt: true, seconds: true, rubric: true, minimumScore: true,
      recruiterNotes: true, events: { select: { id: true, action: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 50 } },
  });
}

router.get('/records/:id', ...staff, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record) return fail(res, 404, 'Screening not found');
  const { driveId, lockId, lockExpiresAt, consentVersion, ...safe } = record;
  const audioAvailable = Boolean(driveId && record.submittedAt && record.deleteAfter && record.deleteAfter > new Date() && record.status !== 'DELETION_PENDING');
  return ok(res, { ...safe, audioAvailable,
    canReanalyze: isAdmin(req) && audioAvailable && Boolean(consentVersion && voiceProcessor()?.consentVersion === consentVersion) });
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
  recruiterNotes: z.string().trim().max(3000).nullable(),
  updatedAt: z.string().datetime(),
}).strict();

router.patch('/records/:id/review', ...staff, run(async (req, res) => {
  const record = await staffRecord(req);
  const input = reviewInput.safeParse(req.body);
  if (!record) return fail(res, 404, 'Screening not found');
  if (!input.success || !record.submittedAt || ['DELETED','DELETION_PENDING'].includes(record.status)) return fail(res, 400, 'Invalid review');
  const { updatedAt, ...data } = input.data;
  const changed = await prisma.$transaction(async tx => {
    const result = await tx.voiceScreening.updateMany({
      where: { id: record.id, updatedAt: new Date(updatedAt) },
      data: { ...data, sheetDirtyAt: new Date() },
    });
    if (result.count) await tx.voiceScreeningEvent.create({ data: { screeningId: record.id, action: `REVIEW_${data.decision}`, actorId: req.user!.userId } });
    return result.count;
  });
  return changed ? ok(res, { saved: true }) : fail(res, 409, 'This screening changed. Reload it before saving your review.');
}));

router.post('/records/:id/reissue', ...staff, run(async (req, res) => {
  const record = await staffRecord(req);
  if (!record?.candidateId || record.candidate?.isArchived) return fail(res, 404, 'Active candidate not found');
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
  if (!record.consentVersion || voiceProcessor()?.consentVersion !== record.consentVersion) return fail(res, 409, 'Approved analysis is unavailable for this recording');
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
  return ok(res, { queued: true }, 202);
}));

router.post('/maintenance', run(async (req, res) => {
  const expected = process.env.VOICE_SCREENING_WORKER_SECRET || '';
  const provided = req.get('authorization')?.match(/^Bearer (.+)$/)?.[1] || '';
  if (expected.length < 32 || !timingSafeEqual(Buffer.from(hash(expected)), Buffer.from(hash(provided)))) return fail(res, 401, 'Unauthorized');
  res.setTimeout(100_000);
  return ok(res, await runVoiceMaintenance());
}));

export default router;
