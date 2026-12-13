import { prisma } from '../../prisma/client';
import { driveToken } from '../storage.service';

const fields = ['Candidate ID', 'Candidate Name', 'Mobile Number', 'Job Role', 'Recruiter', 'Submission Date',
  'English Score', 'Fluency Score', 'Grammar Score', 'Pronunciation Score', 'Vocabulary Score',
  'Sentence Formation Score', 'Clarity Score', 'AI Feedback Summary', 'Processing Status', 'Recruiter Decision', 'Last Updated'];

export async function syncVoiceSheet() {
  const spreadsheet = process.env.VOICE_SCREENING_SHEET_ID?.trim();
  if (!spreadsheet) return 0;
  if (!/^[A-Za-z0-9_-]{20,200}$/.test(spreadsheet)) throw new Error('Invalid screening sheet ID');
  const dirty = await prisma.voiceScreening.findMany({
    where: { sheetDirtyAt: { not: null }, candidateId: { not: null } },
    select: { id: true, candidateId: true, sheetDirtyAt: true }, orderBy: { sheetDirtyAt: 'asc' }, take: 20,
  });
  if (!dirty.length) return 0;

  const credentials = {
    client_id: process.env.VOICE_SCREENING_SHEETS_CLIENT_ID,
    client_secret: process.env.VOICE_SCREENING_SHEETS_CLIENT_SECRET,
    refresh_token: process.env.VOICE_SCREENING_SHEETS_REFRESH_TOKEN,
  };
  const separateAuthorization = Object.values(credentials).some(Boolean);
  if (separateAuthorization && Object.values(credentials).some(value => !value?.trim())) {
    throw new Error('Dedicated voice reporting OAuth configuration is incomplete');
  }
  const token = await driveToken(separateAuthorization ? credentials : undefined);
  const sharing = await fetch(`https://www.googleapis.com/drive/v3/files/${spreadsheet}/permissions?fields=nextPageToken,permissions(type)&pageSize=100`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10000),
  });
  if (!sharing.ok) throw new Error('Voice reporting sheet sharing could not be verified');
  const access = (await sharing.json()) as { nextPageToken?: string; permissions?: Array<{ type: string }> };
  if (access.nextPageToken || !access.permissions?.length || access.permissions.some(item => item.type !== 'user' && item.type !== 'group')) {
    throw new Error('Voice reporting requires an explicitly shared spreadsheet');
  }
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheet}/values`;
  const sheet = "'Voice Screenings'";
  const request = (path: string, init?: RequestInit) => fetch(url + path, {
    ...init, headers: { ...init?.headers, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000),
  });
  const current = await request('/' + encodeURIComponent(`${sheet}!A:A`));
  if (!current.ok) throw new Error('Voice reporting sheet unavailable');
  const existing = (await current.json() as { values?: string[][] }).values || [];
  if (existing[0]?.[0] && existing[0][0] !== fields[0]) throw new Error('Unexpected voice reporting sheet headers');
  const positions = new Map<string, number>();
  for (let index = 1; index < existing.length; index++) {
    const id = existing[index][0];
    if (id && positions.has(id)) throw new Error('Duplicate candidate ID in the reporting sheet');
    if (id) positions.set(id, index + 1);
  }
  const candidateIds = [...new Set(dirty.flatMap(x => x.candidateId || []))];
  const latest = await prisma.candidate.findMany({
    where: { id: { in: candidateIds } },
    select: {
      id: true, fullName: true, phone: true, ownerRecruiter: { select: { fullName: true } },
      voiceScreenings: { where: { submittedAt: { not: null } }, orderBy: [{ submittedAt: 'desc' }, { id: 'desc' }], take: 1,
        select: { submittedAt: true, assessment: true, manualScore: true, roleTitle: true, status: true, decision: true,
          updatedAt: true, deleteAfter: true, application: { select: { recruiter: { select: { fullName: true } } } } } },
    },
  });
  let nextRow = Math.max(existing.length + 1, 2);
  const upserts = existing.length ? [] : [{ range: `${sheet}!A1:Q1`, values: [fields as Array<string | number>] }];
  for (const candidate of latest) {
    const record = candidate.voiceScreenings[0];
    const previous = positions.get(candidate.id);
    if (!record || !record.deleteAfter || record.deleteAfter <= new Date() || ['DELETED', 'DELETION_PENDING'].includes(record.status)) {
      if (previous) upserts.push({ range: `${sheet}!A${previous}:Q${previous}`, values: [Array(fields.length).fill('')] });
      continue;
    }
    const assessment = record.assessment as { overallScore?: number; scores?: Record<string, number>; improvements?: string[] } | null;
    const scores = assessment?.scores;
    const row = previous || nextRow++;
    upserts.push({
      range: `${sheet}!A${row}:Q${row}`,
      values: [[candidate.id, candidate.fullName, candidate.phone, record.roleTitle,
        record.application?.recruiter?.fullName || candidate.ownerRecruiter?.fullName || '',
        record.submittedAt?.toISOString() || '', record.manualScore ?? assessment?.overallScore ?? '',
        scores?.fluency ?? '', scores?.grammar ?? '', scores?.intelligibility ?? '', scores?.vocabulary ?? '',
        scores?.sentenceFormation ?? '', scores?.clarity ?? '',
        (assessment?.improvements || []).slice(0, 2).join(' ').slice(0, 200),
        record.status, record.decision, record.updatedAt.toISOString()]],
    });
  }
  if (upserts.length) {
    const result = await request(':batchUpdate', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ valueInputOption: 'RAW', data: upserts }) });
    if (!result.ok) throw new Error('Voice reporting sheet update failed');
  }
  await prisma.$transaction(dirty.map(({ id, sheetDirtyAt }) =>
    prisma.voiceScreening.updateMany({ where: { id, sheetDirtyAt }, data: { sheetDirtyAt: null } }),
  ));
  return dirty.length;
}
