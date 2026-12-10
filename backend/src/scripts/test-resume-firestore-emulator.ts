import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

async function run() {
  if (!/^(?:localhost|127\.0\.0\.1):\d+$/.test(process.env.FIRESTORE_EMULATOR_HOST || '')) {
    throw new Error('Start a loopback Firestore emulator before running this test.');
  }
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  process.env.FIREBASE_PROJECT_ID = 'demo-orrica-resumes';
  process.env.DATA_STORE_MODE = 'firestore';
  const { requireFirestoreDb } = await import('../config/firebase.js');
  const { FIRESTORE_COLLECTIONS } = await import('../migration/firestoreSchema.js');
  const { submitFirestoreJobApplication } = await import('../repositories/firestoreRecruitmentRepository.js');
  const { submitFirestorePublicUniversalFormAtomic } = await import('../repositories/firestoreOperationsRepository.js');
  const { createFirestoreCandidateAtomic, recruiterSubmitFirestoreCandidateAtomic } = await import('../repositories/firestoreCandidateRepository.js');
  const db = requireFirestoreDb();
  const tag = randomUUID();
  const job = { id: randomUUID(), title: 'Dummy job', status: 'PUBLISHED' };
  const secondJob = { ...job, id: randomUUID() };
  const thirdJob = { ...job, id: randomUUID() };
  const recruiter = { id: randomUUID(), fullName: 'Dummy Recruiter', recruiterId: 'OE-R-DUMMY' };
  const unrelatedRecruiter = { id: randomUUID(), fullName: 'Other recruiter' };
  const day = new Date().toISOString();
  const makeDraft = (text: string) => ({ fileId: randomUUID(), name: 'Dummy Resume.pdf',
    mimeType: 'application/pdf' as const, size: text.length, uploadedAt: day, hash: createHash('sha256').update(text).digest('hex') });
  const readCandidate = async (id: string) => (await db.collection(FIRESTORE_COLLECTIONS.candidates).doc(id).get()).data()!;
  try {
    await db.collection(FIRESTORE_COLLECTIONS.jobs).doc(job.id).set(job);
    await db.collection(FIRESTORE_COLLECTIONS.jobs).doc(secondJob.id).set(secondJob);
    await db.collection(FIRESTORE_COLLECTIONS.jobs).doc(thirdJob.id).set(thirdJob);
    await db.collection(FIRESTORE_COLLECTIONS.users).doc(recruiter.id).set({ ...recruiter, role: 'RECRUITER', isActive: true });
    const initial = makeDraft('first dummy PDF');
    const application = await submitFirestoreJobApplication({
      job, data: { email: 'dummy-' + tag + '@example.invalid', phone: '8000000123', skills: [], languages: ['English'] },
      candidateName: 'Dummy Candidate', candidateLocation: 'Noida', qual: null, currSal: null, expSal: null,
      notice: null, experience: 0, uploadUrl: null, resumeDraft: initial,
      atsMatch: { score: 0, matchReason: '', missingSkills: [] },
    });
    const original = await readCandidate(application.candidate.id);
    assert.equal(original.resumeStorage.versions[0].fileId, initial.fileId);
    assert.equal(original.resumeStorage.versions[0].applicationId, application.application.id);
    assert.equal(original.resumeStorage.currentVersion, original.resumeStorage.versions[0].versionId);

    const publicDraft = makeDraft('second dummy PDF');
    const registration = await submitFirestorePublicUniversalFormAtomic({
      form: { id: randomUUID(), slug: 'dummy' }, email: original.email, phoneDigits: original.phone,
      candidateData: { fullName: 'Dummy Candidate', phone: original.phone }, recruiter: unrelatedRecruiter, targetJob: secondJob,
      uploadResult: null, resumeDraft: publicDraft, body: {}, rawJobId: secondJob.id, jobNotice: null, recruiterRef: 'OTHER',
    });
    const afterPublic = await readCandidate(original.id);
    assert.equal(afterPublic.resumeStorage.versions.length, 2);
    assert.equal(afterPublic.resumeStorage.currentVersion, original.resumeStorage.currentVersion);
    assert.notEqual(afterPublic.ownerRecruiterId, unrelatedRecruiter.id);
    assert.notEqual(registration.application?.recruiterId, unrelatedRecruiter.id);

    const candidate = { id: original.id, ...afterPublic };
    const trusted = makeDraft('third dummy PDF');
    const submitted = await recruiterSubmitFirestoreCandidateAtomic({
      existingCandidate: candidate, candidatePayload: { ownerRecruiterId: recruiter.id }, recruiter, teamLeaderId: null,
      job: thirdJob, recruiterRemarks: '', uploadedUrl: null, resumeDraft: trusted, actorRole: 'RECRUITER',
    });
    const final = await readCandidate(submitted.candidate.id);
    assert.equal(final.resumeStorage.versions.length, 3);
    assert.equal(final.resumeStorage.versions.find((entry: any) => entry.versionId === final.resumeStorage.currentVersion).fileId, trusted.fileId);
    assert.equal(final.resumeStorage.versions.find((entry: any) => entry.fileId === trusted.fileId).applicationId, submitted.application.id);

    const adminDraft = makeDraft('admin creation dummy PDF');
    const created = await createFirestoreCandidateAtomic({
      candidatePayload: { fullName: 'Dummy Admin Candidate', email: 'admin-dummy-' + tag + '@example.invalid',
        phone: '8000000124', status: 'Not Called' }, targetJob: null, actorUserId: null, resumeDraft: adminDraft,
    });
    const adminCandidate = await readCandidate(created.id);
    assert.equal(adminCandidate.resumeStorage.versions[0].fileId, adminDraft.fileId);
    assert.match(adminCandidate.resumeStorage.versions[0].storedName, /_v1\.pdf$/);

    console.log('Firestore emulator passed: job uploads, referral isolation, metadata visibility, public version preservation and recruiter replacement.');
  } finally {
    await db.terminate();
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
