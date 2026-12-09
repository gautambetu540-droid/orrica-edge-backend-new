import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ResumeError } from './resumeErrors';

const version = z.object({
  versionId: z.string().uuid(),
  fileId: z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/),
  name: z.string().max(180),
  mimeType: z.enum(['application/pdf', 'application/msword', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']),
  size: z.number().int().positive(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
  uploadedAt: z.string().datetime(),
  candidateId: z.string().max(180),
});
const storedResume = z.object({
  currentVersion: z.string().uuid().nullable(),
  legacyUrl: z.string().max(2000).nullable(),
  versions: z.array(version),
});

export type ResumeVersion = z.infer<typeof version>;
export type ResumeDraft = Omit<ResumeVersion, 'versionId' | 'candidateId'>;
export interface ResumeCandidate {
  id: string;
  resumeUrl?: string | null;
  resumeStorage?: unknown;
}

export function parseResumeStorage(data: unknown) {
  const result = storedResume.safeParse(data);
  if (result.success) return result.data;
  if (data !== undefined && data !== null) {
    throw new ResumeError(503, 'RESUME_METADATA_INVALID', 'Resume information is temporarily unavailable.');
  }
  return { currentVersion: null, legacyUrl: null, versions: [] } as z.infer<typeof storedResume>;
}

export function candidateResumePath(candidateId: string) {
  return '/api/v1/candidates/' + encodeURIComponent(candidateId) + '/resume/download';
}

export function prepareResumePatch(candidate: ResumeCandidate, draft: ResumeDraft, replace: boolean) {
  const stored = parseResumeStorage(candidate.resumeStorage);
  const legacyUrl = stored.legacyUrl || (candidate.resumeUrl && candidate.resumeUrl !== candidateResumePath(candidate.id) ? candidate.resumeUrl : null);
  const matching = stored.versions.find((entry) => entry.candidateId === candidate.id && entry.hash === draft.hash);
  if (!matching && stored.versions.length >= 30) {
    throw new ResumeError(409, 'RESUME_VERSION_LIMIT', 'The resume has reached its version limit. Contact an administrator.');
  }
  const item = matching || { ...draft, versionId: randomUUID(), candidateId: candidate.id };
  const currentVersion = replace || (!stored.currentVersion && !legacyUrl) ? item.versionId : stored.currentVersion;
  return {
    resumeStorage: { currentVersion, legacyUrl, versions: matching ? stored.versions : [...stored.versions, item] },
    resumeUrl: currentVersion ? candidateResumePath(candidate.id) : candidate.resumeUrl || '',
  };
}
