import { parseArgs } from 'node:util';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { prisma } from '../prisma/client';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { resumeDrive } from '../services/resumeBank';
import { parseResumeStorage } from '../services/resumeMetadata';

async function run() {
  if (process.env.RESUME_DRIVE_CREDENTIALS_ROTATED !== 'true') {
    throw new Error('The runtime must have verified, rotated Drive credentials.');
  }
  const { values } = parseArgs({
    options: {
      'candidate-id': { type: 'string' },
      'page-token': { type: 'string' },
      'repair-names': { type: 'boolean' },
    },
  });
  const candidateIdPattern = /^[a-z0-9_-]{1,100}$/i;
  const overrideId = values['candidate-id'];
  if (overrideId && !candidateIdPattern.test(overrideId)) throw new Error('Candidate ID is invalid.');
  const drive = resumeDrive();
  const reads = new Map<string, ReturnType<typeof parseResumeStorage>>();
  const { files, nextPageToken } = await drive.listStagedUploads(new Date(Date.now() - 24 * 60 * 60 * 1000), values['page-token']);
  const report = [];
  for (const file of files) {
    const candidateId = file.appProperties?.candidateRef || overrideId;
    if (!candidateId || !candidateIdPattern.test(candidateId)) {
      report.push({ fileId: file.id, createdTime: file.createdTime, status: 'unattributed' });
      continue;
    }
    let stored = reads.get(candidateId);
    if (!stored) {
      const row = shouldReadFromFirestore('candidates')
        ? (await requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.candidates).doc(candidateId).get()).data()
        : await prisma.candidate.findUnique({ where: { id: candidateId }, select: { resumeStorage: true } });
      stored = parseResumeStorage(row?.resumeStorage);
      reads.set(candidateId, stored);
    }
    const version = stored.versions.find((item) => item.fileId === file.id && item.candidateId === candidateId);
    let status = version ? 'linked' : 'unconfirmed';
    if (version?.storedName && values['repair-names']) {
      await drive.rename(file.id, version.storedName);
      status = 'name-repaired';
    }
    report.push({ fileId: file.id, candidateId, createdTime: file.createdTime,
      status });
  }
  console.log(JSON.stringify({ files: report, nextPageToken }, null, 2));
}

run().catch(() => {
  console.error('Resume reconciliation could not complete. Verify the runtime configuration and access.');
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
