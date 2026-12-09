import type { NextFunction, Request, Response } from 'express';
import { createReadStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config } from '../config';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { prisma } from '../prisma/client';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { findFirestoreCandidateBasicByIdentifier } from '../repositories/firestoreCandidateRepository';
import { invalidateFirestoreCache } from '../repositories/firestoreCoreRepository';
import { logAudit } from '../services/audit.service';
import { attachPostgresResume, driveUploadsEnabled, finalizeResume, resumeDrive, settleFailedResume, stageResume } from '../services/resumeBank';
import { candidateResumePath, parseResumeStorage, prepareResumePatch, type ResumeCandidate, type ResumeDraft } from '../services/resumeMetadata';
import { RESUME_MIME } from '../services/resumeValidation';
import { ResumeError, resumeUnavailable } from '../services/resumeErrors';
import { readLegacyS3Resume } from '../services/storage.service';
import { canAccessCandidate } from './candidate.controller';

type Candidate = ResumeCandidate & { fullName: string; userId?: string | null };

function notFound() {
  return new ResumeError(404, 'RESUME_NOT_FOUND', 'Candidate or resume not found.');
}

async function getCandidate(id: string): Promise<Candidate | null> {
  if (!/^[\w-]{1,100}$/.test(id)) return null;
  if (shouldReadFromFirestore('candidates')) {
    const found = await findFirestoreCandidateBasicByIdentifier(id);
    return found as Candidate | null;
  }
  return prisma.candidate.findFirst({
    where: { OR: [{ id }, { candidateCode: id }] },
    select: { id: true, fullName: true, userId: true, resumeUrl: true, resumeStorage: true },
  });
}

async function accessCandidate(req: Request): Promise<Candidate> {
  const user = req.user;
  if (!user) throw notFound();
  const [candidate, account] = await Promise.all([
    getCandidate(req.params.id),
    shouldReadFromFirestore('auth')
      ? requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.users).doc(user.userId).get().then((snap) => snap.data())
      : prisma.user.findUnique({ where: { id: user.userId }, select: { role: true, isActive: true } }),
  ]);
  if (!candidate || !account?.isActive || account.role !== user.role) throw notFound();
  if (user.role === 'CANDIDATE' ? candidate.userId !== user.userId : !await canAccessCandidate(req, candidate.id, candidate)) {
    throw notFound();
  }
  return candidate;
}

function legacyResume(candidate: Candidate, previous: string | null, allowCurrent = true) {
  const raw = previous || (allowCurrent ? candidate.resumeUrl : '') || '';
  if (!raw || raw === candidateResumePath(candidate.id)) return null;
  try {
    const url = new URL(raw, 'https://orricaedge.com');
    const name = decodeURIComponent(url.pathname.split('/').pop() || '');
    const extension = path.extname(name).toLowerCase() as keyof typeof RESUME_MIME;
    if (!Object.hasOwn(RESUME_MIME, extension)) return null;
    return { url, name, mimeType: RESUME_MIME[extension] };
  } catch {
    return null;
  }
}

export async function candidateResumeInfo(req: Request, res: Response, next: NextFunction) {
  try {
    const candidate = await accessCandidate(req);
    const stored = parseResumeStorage(candidate.resumeStorage);
    const versions = stored.versions
      .filter((entry) => entry.candidateId === candidate.id)
      .map(({ versionId, name, mimeType, size, uploadedAt }) => ({ versionId, name, mimeType, size, uploadedAt }));
    const active = versions.find((entry) => entry.versionId === stored.currentVersion);
    const legacy = legacyResume(candidate, stored.legacyUrl);
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, data: {
      current: active ?? (legacy ? { versionId: 'legacy', name: legacy.name, mimeType: legacy.mimeType } : null),
      legacy: legacy ? { versionId: 'legacy', name: legacy.name, mimeType: legacy.mimeType } : null,
      versions: [...versions].reverse(),
      canReplace: driveUploadsEnabled(),
    } });
  } catch (err) {
    next(err);
  }
}

const ownedUploadOrigins = new Set([
  'https://orricaedge.com', 'https://www.orricaedge.com', 'https://orrica-edge-backend-new.onrender.com',
]);

async function streamLegacy(url: URL, name: string) {
  if (ownedUploadOrigins.has(url.origin) && url.pathname.startsWith('/uploads/')) {
    if (!/^[\w.-]+\.(pdf|docx?)$/i.test(name) || url.pathname.slice('/uploads/'.length) !== encodeURIComponent(name)) {
      throw notFound();
    }
    try {
      const root = await fs.realpath(config.upload.dir);
      const filePath = await fs.realpath(path.join(root, name));
      if (path.dirname(filePath) !== root) throw notFound();
      const stats = await fs.stat(filePath);
      if (!stats.isFile()) throw notFound();
      return { stream: createReadStream(filePath), size: stats.size };
    } catch {
      throw notFound();
    }
  }
  try {
    const content = await readLegacyS3Resume(url);
    if (content && content.stream instanceof Readable) return { stream: content.stream, size: content.size };
  } catch {
    throw resumeUnavailable();
  }
  // Fetch only explicitly trusted storage origins. Third-party links cannot turn this into a proxy.
  const origins = new Set((process.env.RESUME_TRUSTED_LEGACY_ORIGINS || '').split(',').map((value) => value.trim()).filter(Boolean));
  if (!origins.has(url.origin) || url.protocol !== 'https:' || url.username || url.password) throw notFound();
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15_000) }).catch(() => { throw resumeUnavailable(); });
  if (!response.ok || !response.body) throw notFound();
  const contentType = response.headers.get('content-type')?.split(';')[0];
  if (contentType === 'text/html' || contentType === 'image/svg+xml') throw notFound();
  return { stream: Readable.fromWeb(response.body as any), size: Number(response.headers.get('content-length')) || undefined };
}

export function serveCandidateResume(inline: boolean) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const candidate = await accessCandidate(req);
      const stored = parseResumeStorage(candidate.resumeStorage);
      const requested = req.query.version;
      if (requested && (typeof requested !== 'string' || !/^(?:legacy|[a-f\d-]{36})$/i.test(requested))) throw notFound();
      const versionId = requested || stored.currentVersion;
      const version = stored.versions.find((entry) => entry.versionId === versionId && entry.candidateId === candidate.id);
      if (versionId && versionId !== 'legacy' && !version) throw notFound();
      const legacy = version ? null : legacyResume(candidate, stored.legacyUrl);
      const mime = version?.mimeType || legacy?.mimeType;
      if (!mime) throw notFound();
      if (inline && mime !== RESUME_MIME['.pdf']) {
        throw new ResumeError(415, 'RESUME_PREVIEW_UNSUPPORTED', 'Preview is available for PDF resumes. Download this Word file to view it.');
      }

      let content: { stream: Readable; size?: number };
      if (version) {
        const response = await resumeDrive().download(version.fileId, mime);
        content = { stream: Readable.fromWeb(response.body as any), size: version.size };
      } else if (legacy) {
        content = await streamLegacy(legacy.url, legacy.name);
      } else {
        throw notFound();
      }

      await logAudit({ req, action: inline ? 'PREVIEW_RESUME' : 'DOWNLOAD_RESUME', module: 'CANDIDATES',
        entity: 'Candidate', entityId: candidate.id, details: { versionId: version?.versionId || 'legacy' } });
      const stem = candidate.fullName.normalize('NFKD').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').slice(0, 80) || 'Candidate';
      const extension = Object.entries(RESUME_MIME).find(([, value]) => value === mime)?.[0] || '';
      const filename = stem + '-Resume' + extension;
      res.set({
        'Content-Type': mime,
        'Content-Disposition': (inline ? 'inline' : 'attachment') + '; filename="' + filename + '"',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
        'X-Robots-Tag': 'noindex, nofollow',
        'Content-Security-Policy': "sandbox; default-src 'none'",
      });
      if (content.size !== undefined) res.set('Content-Length', String(content.size));
      await pipeline(content.stream, res);
    } catch (error) {
      if (!res.headersSent && !res.destroyed) next(error);
      else console.warn('[RESUME] A file stream ended before completion');
    }
  };
}

export async function replaceCandidateResume(req: Request, res: Response, next: NextFunction) {
  let draft: ResumeDraft | null = null;
  let candidate: Candidate | null = null;
  try {
    candidate = await accessCandidate(req);
    if (!driveUploadsEnabled()) throw resumeUnavailable();
    if (!req.file) throw new ResumeError(422, 'RESUME_REQUIRED', 'Choose a resume to upload.');
    const id = candidate.id;
    const staged = await stageResume(req.file, candidate.fullName, Boolean(candidate.resumeUrl), req.body.resumeConsent);
    draft = staged.draft;
    if (!draft) throw resumeUnavailable();
    const stagedDraft = draft;

    // Re-check after the upload in case ownership changed while receiving or scanning the file.
    await accessCandidate(req);
    const metadata = shouldReadFromFirestore('candidates')
      ? await (async () => {
        const db = requireFirestoreDb();
        const ref = db.collection(FIRESTORE_COLLECTIONS.candidates).doc(id);
        const data = await db.runTransaction(async (tx) => {
          const snapshot = await tx.get(ref);
          if (!snapshot.exists) throw notFound();
          const patch = prepareResumePatch({ ...snapshot.data(), id }, stagedDraft, true);
          tx.update(ref, { ...patch, updatedAt: new Date().toISOString() });
          return patch.resumeStorage;
        });
        invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
        return data;
      })()
      : await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "candidates" WHERE "id" = ${id} FOR UPDATE`;
        const current = await tx.candidate.findUnique({ where: { id } });
        if (!current) throw notFound();
        return (await attachPostgresResume(tx, current, stagedDraft, true)).resumeStorage;
      });

    await finalizeResume(draft, metadata);
    const committed = parseResumeStorage(metadata);
    const active = committed.versions.find((version) => version.versionId === committed.currentVersion);
    await logAudit({ req, action: 'REPLACE_RESUME', module: 'CANDIDATES',
      entity: 'Candidate', entityId: id, details: { versionId: active?.versionId } });
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, data: { resumeUrl: candidateResumePath(id), fileName: active?.name } });
  } catch (error) {
    await settleFailedResume(draft, async () => candidate ? (await getCandidate(candidate.id))?.resumeStorage : null);
    next(error);
  }
}
