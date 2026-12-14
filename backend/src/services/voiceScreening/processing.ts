import { randomUUID } from 'node:crypto';
import { Prisma, type VoiceScreening } from '@prisma/client';
import { prisma } from '../../prisma/client';
import { geminiResponseSchema } from './geminiSmoke';
import { UNIVERSAL_QUESTION } from './universal';
import { geminiReview, rubricSchema, voiceProcessor } from './config';
import { readVoiceFile, deleteVoiceFile } from './drive';
import { ASSESSMENT_INSTRUCTIONS, assessmentSchema } from './assessment';
import { syncVoiceSheet } from './sheets';

const MAX_ATTEMPTS = 4;
const ready = ['QUEUED', 'RETRY_SCHEDULED'] as const;
const nowAvailable = (now: Date): Prisma.VoiceScreeningWhereInput => ({
  OR: [
    { status: { in: [...ready] }, availableAt: { lte: now } },
    { status: 'PROCESSING', lockExpiresAt: { lte: now } },
  ],
});

class ProcessorError extends Error {
  constructor(readonly code: string, readonly retryable = false, readonly delayMs = 0) { super(code); }
}

export async function assess(row: VoiceScreening, processor: NonNullable<ReturnType<typeof voiceProcessor> | ReturnType<typeof geminiReview>>, readAudio: typeof readVoiceFile = readVoiceFile) {
  const rubric = rubricSchema.parse(row.rubric);
  const native = 'gemini' in processor;
  if (native && (row.createdById !== 'PUBLIC' || row.question !== UNIVERSAL_QUESTION ||
      row.technicalPrompt || !row.consentedAt || row.consentVersion !== processor.consentVersion)) {
    throw new ProcessorError('CONSENT_MISMATCH');
  }
  const bytes = await readAudio(row.driveId!);
  const response = await fetch(processor.url, native ? {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(40_000),
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': processor.bearer },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: ASSESSMENT_INSTRUCTIONS }] },
      contents: [{ role: 'user', parts: [
        { text: JSON.stringify({ question: UNIVERSAL_QUESTION, maximumScores: rubric,
          instructions: 'Sum the categories for overallScore. Use null technical. Score clarity only from observable speech. Give evidence for corrections. Do not guess or rank candidates.' }) },
        { inlineData: { mimeType: row.mimeType, data: bytes.toString('base64') } },
      ] }],
      generationConfig: { responseMimeType: 'application/json', responseJsonSchema: geminiResponseSchema, maxOutputTokens: 4096 },
    }),
  } : {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(18_000),
    headers: {
      Authorization: `Bearer ${processor.bearer}`, 'Content-Type': 'application/json',
      'Idempotency-Key': `voice-screening-${row.id}-${row.analysisRevision}`,
    },
    body: JSON.stringify({
      audio: { mimeType: row.mimeType, base64: bytes.toString('base64') },
      question: row.question, technicalPrompt: row.technicalPrompt, rubric, instructions: ASSESSMENT_INSTRUCTIONS,
    }),
  }).catch(() => { throw new ProcessorError('PROCESSOR_UNREACHABLE', true); });
  if (response.status === 429) {
    const retrySeconds = Number(response.headers.get('retry-after'));
    throw new ProcessorError('PROCESSOR_QUOTA', true, Number.isFinite(retrySeconds)
      ? Math.max(300_000, Math.min(retrySeconds * 1000, 86400_000)) : 300_000);
  }
  if (!response.ok) throw new ProcessorError('PROCESSOR_REQUEST_FAILED', response.status >= 500);
  // Bound output before parsing and persisting it.
  const stream = response.body?.getReader();
  if (!stream) throw new ProcessorError('INVALID_ASSESSMENT');
  let body = '';
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { value, done } = await stream.read();
      if (done) break;
      body += decoder.decode(value, { stream: true });
      if (body.length > 60_000) throw new ProcessorError('INVALID_ASSESSMENT');
    }
    body += decoder.decode();
  } finally { await stream.cancel().catch(() => undefined); }
  let json: unknown;
  try { json = JSON.parse(body); } catch { throw new ProcessorError('INVALID_ASSESSMENT'); }
  if (native) json = parseGeminiReview(json);
  const result = assessmentSchema(rubric).safeParse(json);
  if (!result.success || (!row.technicalPrompt && result.data.technical)) throw new ProcessorError('INVALID_ASSESSMENT');
  return result.data;
}

export function parseGeminiReview(value: unknown): unknown {
  const body = value as { candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }> };
  try {
    const candidate = body?.candidates?.[0];
    const raw = candidate?.content?.parts?.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text).join('');
    if (candidate?.finishReason === 'STOP' && raw && raw.length <= 30000) return JSON.parse(raw);
  } catch { /* fail closed */ }
  throw new ProcessorError('INVALID_ASSESSMENT');
}

async function finish(id: string, lockId: string, action: string, data: Prisma.VoiceScreeningUpdateManyMutationInput) {
  await prisma.$transaction(async tx => {
    const result = await tx.voiceScreening.updateMany({
      where: { id, lockId },
      data: { ...data, lockId: null, lockExpiresAt: null, sheetDirtyAt: new Date() },
    });
    if (result.count) await tx.voiceScreeningEvent.create({ data: { screeningId: id, action } });
  });
}

export async function expireOne(screeningId?: string) {
  const now = new Date();
  const where: Prisma.VoiceScreeningWhereInput = {
    ...(screeningId ? { id: screeningId } : {}), driveId: { not: null }, deleteAfter: { lte: now },
    OR: [{ lockExpiresAt: null }, { lockExpiresAt: { lte: now } }],
  };
  const record = await prisma.voiceScreening.findFirst({ where, orderBy: { deleteAfter: 'asc' } });
  if (!record?.driveId) return false;
  const lockId = randomUUID();
  const claim = await prisma.voiceScreening.updateMany({ where: { ...where, id: record.id },
    data: { lockId, lockExpiresAt: new Date(now.getTime() + 120_000), status: 'DELETION_PENDING' } });
  if (!claim.count) return false;
  try {
    await deleteVoiceFile(record.driveId);
    await finish(record.id, lockId, 'AUDIO_DELETED', {
      status: 'DELETED', driveId: null, audioHash: null, mimeType: null, audioBytes: null,
      assessment: Prisma.DbNull, manualAssessment: Prisma.DbNull, recruiterNotes: null, manualScore: null, publicName: null, publicPhone: null, publicLocation: null, publicDuplicateKey: null, errorCode: null, availableAt: null,
    });
  } catch {
    await prisma.voiceScreening.updateMany({ where: { id: record.id, lockId }, data: { errorCode: 'DELETION_RETRY' } });
  }
  return true;
}

async function processOne() {
  const now = new Date();
  const where: Prisma.VoiceScreeningWhereInput = {
    ...nowAvailable(now), submittedAt: { not: null }, driveId: { not: null }, deleteAfter: { gt: now },
  };
  const row = await prisma.voiceScreening.findFirst({ where, orderBy: { availableAt: 'asc' } });
  if (!row) return false;
  const lockId = randomUUID();
  const claim = await prisma.voiceScreening.updateMany({
    where: { ...where, id: row.id }, data: { status: 'PROCESSING', lockId,
      lockExpiresAt: new Date(now.getTime() + 120_000), attempts: { increment: 1 } },
  });
  if (!claim.count) return false;
  try {
    const processor = row.createdById === 'PUBLIC' ? geminiReview() : voiceProcessor();
    if (!processor || row.consentVersion !== processor.consentVersion) {
      await finish(row.id, lockId, 'MANUAL_REVIEW_REQUIRED', { status: 'MANUAL_REVIEW_REQUIRED', errorCode: null });
      return true;
    }
    if (row.attempts >= MAX_ATTEMPTS) throw new ProcessorError('ATTEMPT_LIMIT');
    const result = await assess(row, processor);
    const status = result.outcome === 'scored' ? 'ANALYSIS_COMPLETED' : 'MANUAL_REVIEW_REQUIRED';
    await finish(row.id, lockId, status, { status, assessment: result, errorCode: null });
  } catch (err) {
    const error = err instanceof ProcessorError ? err : new ProcessorError('ASSESSMENT_UNAVAILABLE');
    if (error.retryable && row.attempts + 1 < MAX_ATTEMPTS) {
      const delay = Math.max(60_000 * 2 ** row.attempts, error.delayMs);
      await finish(row.id, lockId, 'RETRY_SCHEDULED', { status: 'RETRY_SCHEDULED', availableAt: new Date(Date.now() + delay), errorCode: error.code });
    } else {
      await finish(row.id, lockId, 'ANALYSIS_FAILED', { status: row.createdById === 'PUBLIC' ? 'MANUAL_REVIEW_REQUIRED' : 'ANALYSIS_FAILED', errorCode: error.code });
    }
  }
  return true;
}

let running = false;
export async function runVoiceMaintenance() {
  if (running) return { busy: true };
  running = true;
  try {
    // Public forms that were abandoned before acquiring a Drive ID may contain contact data.
    // Never delete ATS records; redact only expired, unsubmitted public screening metadata.
    const abandoned = await prisma.voiceScreening.updateMany({
      where: { publicPhone: { not: null }, submittedAt: null, driveId: null, expiresAt: { lte: new Date() } },
      data: { status: 'DELETED', publicName: null, publicPhone: null, publicLocation: null, publicDuplicateKey: null, audioHash: null },
    });
    let deleted = 0;
    for (let step = 0; step < 3 && await expireOne(); step++) deleted++;
    let processed = 0;
    const limit = (voiceProcessor() || geminiReview()) ? 1 : 12;
    for (let step = 0; step < limit && await processOne(); step++) processed++;
    const synced = await syncVoiceSheet().catch(() => null);
    const deletionBacklog = await prisma.voiceScreening.count({ where: { driveId: { not: null }, deleteAfter: { lte: new Date() } } });
    return { deleted, processed, synced, abandoned: abandoned.count, deletionBacklog };
  } finally { running = false; }
}
