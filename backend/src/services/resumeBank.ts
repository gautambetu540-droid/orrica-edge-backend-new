import { createHash, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { config } from '../config';
import { requireFirestoreDb } from '../config/firebase';
import { prisma } from '../prisma/client';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { findByUniqueField } from '../repositories/firestoreCoreRepository';
import { GoogleResumeDrive, readResumeDriveCredentials } from './googleResumeDrive';
import { ResumeCandidate, ResumeDraft, parseResumeStorage, prepareResumePatch } from './resumeMetadata';
import { inspectResume, scanResume } from './resumeValidation';
import { ResumeError, resumeUnavailable } from './resumeErrors';
import { uploadResumeFile, type UploadFileResult } from './storage.service';
import { logAudit } from './audit.service';

export function driveUploadsEnabled() {
  return process.env.RESUME_STORAGE_PROVIDER === 'google-drive';
}

async function reserveFolderId(pathKey: string, suggestedId: string): Promise<string> {
  const key = createHash('sha256').update(pathKey).digest('hex');
  if (shouldReadFromFirestore('candidates')) {
    const db = requireFirestoreDb();
    const ref = db.collection('resumeDriveFolders').doc(key);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = snap.data()?.fileId;
      if (typeof existing === 'string') return existing;
      tx.create(ref, { fileId: suggestedId });
      return suggestedId;
    });
  }
  const record = await prisma.resumeDriveFolder.upsert({
    where: { key }, create: { key, fileId: suggestedId }, update: {},
  }).catch(async (error) => {
    if (error?.code !== 'P2002') throw error;
    return prisma.resumeDriveFolder.findUniqueOrThrow({ where: { key } });
  });
  return record.fileId;
}

let drive: GoogleResumeDrive | undefined;
export function resumeDrive() {
  if (!drive) drive = new GoogleResumeDrive(readResumeDriveCredentials(), reserveFolderId, fetch, undefined,
    process.env.GOOGLE_DRIVE_RESUME_FOLDER_ID?.trim() || undefined);
  return drive;
}

export type StagedResume = { legacy: UploadFileResult | null; draft: ResumeDraft | null };

export async function findResumeOwner(email: string, phone?: string): Promise<ResumeCandidate | null> {
  if (shouldReadFromFirestore('candidates')) {
    const db = requireFirestoreDb();
    const candidate = await findByUniqueField<ResumeCandidate>('candidate', 'email', email, db);
    if (candidate || !phone) return candidate;
    const result = await db.collection('candidates').where('phoneNormalized', '==', phone).limit(1).get();
    const doc = result.docs[0];
    return doc ? { ...doc.data(), id: doc.id } : null;
  }
  const select = { id: true, resumeUrl: true, resumeStorage: true } as const;
  const candidate = await prisma.candidate.findUnique({ where: { email }, select });
  return candidate || (phone ? prisma.candidate.findFirst({ where: { phone: { endsWith: phone } }, select }) : null);
}

export async function stageResume(
  file: Express.Multer.File | undefined,
  candidateName: string,
  updating: boolean,
  consent: unknown,
  options: { uploadedBy?: string; previous?: ResumeCandidate | null } = {},
): Promise<StagedResume> {
  if (!file) return { legacy: null, draft: null };
  const { name, mimeType, size, hash, extension } = await inspectResume(
    file.buffer, file.originalname, config.upload.maxFileSizeMb * 1024 * 1024,
  );
  if (!driveUploadsEnabled()) {
    if (process.env.RESUME_CLAMD_SOCKET || process.env.RESUME_CLAMD_HOST) await scanResume(file.buffer);
    return { legacy: await uploadResumeFile(file, candidateName), draft: null };
  }
  if (process.env.RESUME_DRIVE_CREDENTIALS_ROTATED !== 'true') throw resumeUnavailable();
  if (consent !== 'true' && consent !== true) {
    throw new ResumeError(422, 'RESUME_CONSENT_REQUIRED', 'Confirm consent to store the resume before uploading it.');
  }
  const { previous, uploadedBy } = options;
  if (previous) {
    const duplicate = parseResumeStorage(previous.resumeStorage).versions.find((version) =>
      version.candidateId === previous.id && version.hash === hash);
    if (duplicate) {
      return { legacy: null, draft: { fileId: duplicate.fileId, name, mimeType, size, hash,
        uploadedAt: duplicate.uploadedAt, reusedFrom: previous.id } };
    }
  }
  await scanResume(file.buffer);
  const now = new Date();
  const store = resumeDrive();
  const parent = await store.folder(now, updating);
  const fileId = await store.upload({ name: 'Resume-' + randomUUID() + extension, mimeType, bytes: file.buffer }, parent, previous?.id);
  return { legacy: null, draft: { fileId, name, mimeType, size, hash, uploadedAt: now.toISOString(),
    ...(uploadedBy ? { uploadedBy } : {}) } };
}

export async function attachPostgresResume<Candidate extends ResumeCandidate>(
  tx: Prisma.TransactionClient, candidate: Candidate, draft: ResumeDraft | null, replace: boolean,
): Promise<Candidate> {
  if (!draft) return candidate;
  const patch = prepareResumePatch(candidate, draft, replace);
  await tx.candidate.update({ where: { id: candidate.id }, data: patch, select: { id: true } });
  return { ...candidate, ...patch };
}

export async function finalizeResume(draft: ResumeDraft | null, committed: unknown): Promise<void> {
  if (!draft || draft.reusedFrom) return;
  try {
    const saved = parseResumeStorage(committed).versions.find((entry) => entry.fileId === draft.fileId);
    if (!saved) await resumeDrive().trash(draft.fileId);
    else if (saved.storedName) await resumeDrive().rename(saved.fileId, saved.storedName);
  } catch {
    console.warn('[RESUME] Staged Drive file needs reconciliation');
  }
}

export async function finalizeSubmittedResume(req: Request, draft: ResumeDraft | null, candidate: ResumeCandidate): Promise<void> {
  if (!draft || draft.reusedFrom) return;
  await finalizeResume(draft, candidate.resumeStorage);
  const version = parseResumeStorage(candidate.resumeStorage).versions.find((entry) => entry.fileId === draft.fileId);
  if (version) {
    await logAudit({ req, action: 'STORE_RESUME', module: 'CANDIDATES', entity: 'Candidate', entityId: candidate.id,
      details: { versionId: version.versionId, consentRecordedAt: version.uploadedAt } });
  }
}

export async function trashDeletedCandidateResumes(candidate: ResumeCandidate): Promise<void> {
  if (!candidate.resumeStorage) return;
  try {
    const versions = parseResumeStorage(candidate.resumeStorage).versions;
    for (const version of versions) {
      if (version.candidateId !== candidate.id) continue;
      await resumeDrive().trash(version.fileId).catch(() => {
        console.warn('[RESUME] Deleted candidate files need retention reconciliation');
      });
    }
  } catch {
    console.warn('[RESUME] Invalid metadata requires retention reconciliation');
  }
}

export async function settleFailedResume(draft: ResumeDraft | null, lookup: () => Promise<unknown>): Promise<void> {
  if (!draft || draft.reusedFrom) return;
  try {
    await finalizeResume(draft, await lookup());
  } catch {
    console.warn('[RESUME] Unable to verify staged file after database failure');
  }
}
