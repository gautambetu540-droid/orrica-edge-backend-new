import { randomUUID } from 'node:crypto';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS, buildUniqueLockKeys } from '../migration/firestoreSchema';
import { normalizeIndianPhone } from '../utils/phone';
import {
  generateCandidateCode,
  generateApplicationCode,
} from '../utils/codeGenerators';
import {
  FirestoreHttpError,
  assertValidDocId,
  createFirestoreModelDoc,
  fetchDocsByIds,
  findByUniqueField,
  getUniqueLockOwner,
  invalidateFirestoreCache,
  isUuidString,
  listCollectionCached,
  runFirestoreTransaction,
  toDateOrNull,
  updateFirestoreModelDoc,
} from './firestoreCoreRepository';

const pickUserSummary = (user: Record<string, any> | undefined | null) =>
  user
    ? {
        id: String(user.id),
        fullName: user.fullName ?? null,
        email: user.email ?? null,
        recruiterType: user.recruiterType ?? undefined,
        recruiterId: user.recruiterId ?? undefined,
        phone: user.phone ?? undefined,
        teamLeaderId: user.teamLeaderId ?? null,
      }
    : null;

const getActiveCandidatesByLookup = async (
  rawEmail: string | null,
  normalizedPhone: string | null,
  excludeCandidateId?: string | null
): Promise<Record<string, any>[]> => {
  const db = requireFirestoreDb();
  const candidatesMap = new Map<string, Record<string, any>>();
  const candidateIdsToFetch = new Set<string>();

  if (rawEmail) {
    const emailOwner = await getUniqueLockOwner(FIRESTORE_COLLECTIONS.candidates, 'email', rawEmail, db);
    if (emailOwner) {
      candidateIdsToFetch.add(emailOwner);
    } else {
      const snap = await db
        .collection(FIRESTORE_COLLECTIONS.candidates)
        .where('emailNormalized', '==', rawEmail)
        .limit(5)
        .get();
      snap.docs.forEach((d) => candidatesMap.set(d.id, { id: d.id, ...d.data() }));
    }
  }

  if (normalizedPhone) {
    const phoneLockVariants = [
      normalizedPhone,
      `+91${normalizedPhone}`,
      `+91 ${normalizedPhone.slice(0, 5)} ${normalizedPhone.slice(5)}`,
    ];
    for (const phoneVariant of phoneLockVariants) {
      const phoneOwner = await getUniqueLockOwner(FIRESTORE_COLLECTIONS.candidates, 'phone', phoneVariant, db);
      if (phoneOwner) {
        candidateIdsToFetch.add(phoneOwner);
      }
    }

    const phoneSnap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('phoneNormalized', '==', normalizedPhone)
      .limit(10)
      .get();
    phoneSnap.docs.forEach((d) => candidatesMap.set(d.id, { id: d.id, ...d.data() }));

    if (candidatesMap.size === 0 && candidateIdsToFetch.size === 0) {
      const exactSnap = await db
        .collection(FIRESTORE_COLLECTIONS.candidates)
        .where('phone', 'in', phoneLockVariants)
        .limit(10)
        .get();
      exactSnap.docs.forEach((d) => candidatesMap.set(d.id, { id: d.id, ...d.data() }));
    }
  }

  if (candidateIdsToFetch.size > 0) {
    const fetched = await fetchDocsByIds<Record<string, any>>(
      FIRESTORE_COLLECTIONS.candidates,
      Array.from(candidateIdsToFetch),
      db
    );
    fetched.forEach((doc, id) => candidatesMap.set(id, doc));
  }

  return Array.from(candidatesMap.values()).filter((c) => {
    if (c.isArchived === true) return false;
    if (excludeCandidateId && c.id === excludeCandidateId) return false;
    return true;
  });
};

export async function findFirestoreDuplicateCandidateRecord(input: {
  email?: string | null;
  phone?: string | null;
  excludeCandidateId?: string | null;
}): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const rawEmail = input.email ? String(input.email).trim().toLowerCase() : null;
  const normalizedPhone = normalizeIndianPhone(input.phone);

  const matches = await getActiveCandidatesByLookup(
    rawEmail,
    normalizedPhone,
    input.excludeCandidateId
  );

  // If no fast index hit matched (e.g. legacy unnormalized endsWith phone format), scan safely once
  let candidate: Record<string, any> | null = matches[0] || null;
  if (!candidate && normalizedPhone) {
    const fallbackSnap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('isArchived', '==', false)
      .select(
        'id',
        'candidateCode',
        'name',
        'fullName',
        'email',
        'phone',
        'phoneNormalized',
        'status',
        'operationalStatus',
        'pipelineStage',
        'sourcingRecruiterId',
        'teamLeaderId',
        'ownerRecruiterId',
        'currentCompany',
        'totalExperience',
        'noticePeriod',
        'currentSalary',
        'isArchived'
      )
      .get();

    for (const doc of fallbackSnap.docs) {
      if (input.excludeCandidateId && doc.id === input.excludeCandidateId) continue;
      const data = doc.data();
      const candPhoneNorm = normalizeIndianPhone(data.phone);
      const rawPhone = String(data.phone || '');
      if (
        candPhoneNorm === normalizedPhone ||
        rawPhone.endsWith(normalizedPhone)
      ) {
        candidate = { id: doc.id, ...data };
        break;
      }
    }
  }

  if (!candidate) return null;

  const userIds = [
    candidate.sourcingRecruiterId,
    candidate.teamLeaderId,
    candidate.ownerRecruiterId,
  ].filter(Boolean) as string[];

  const [userMap, appsSnap] = await Promise.all([
    fetchDocsByIds<Record<string, any>>(FIRESTORE_COLLECTIONS.users, userIds, db),
    db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('candidateId', '==', candidate.id)
      .get(),
  ]);

  const rawApps = appsSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
      const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
      return tb - ta;
    });

  const jobIds = rawApps.map((a) => a.jobId).filter(Boolean) as string[];
  const jobMap = await fetchDocsByIds<Record<string, any>>(
    FIRESTORE_COLLECTIONS.jobs,
    jobIds,
    db
  );

  return {
    ...candidate,
    sourcingRecruiter: candidate.sourcingRecruiterId
      ? pickUserSummary(userMap.get(String(candidate.sourcingRecruiterId)))
      : null,
    teamLeader: candidate.teamLeaderId
      ? pickUserSummary(userMap.get(String(candidate.teamLeaderId)))
      : null,
    ownerRecruiter: candidate.ownerRecruiterId
      ? pickUserSummary(userMap.get(String(candidate.ownerRecruiterId)))
      : null,
    applications: rawApps.map((app) => {
      const job = app.jobId ? jobMap.get(String(app.jobId)) : null;
      return {
        ...app,
        job: job
          ? {
              id: job.id,
              jobCode: job.jobCode ?? null,
              title: job.title ?? null,
              department: job.department ?? null,
            }
          : null,
      };
    }),
  };
}

export async function findFirestoreCandidateForStatus(
  candidateIdOrCode: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const clean = String(candidateIdOrCode || '').trim();
  if (!clean) return null;

  let candidate: Record<string, any> | null = null;
  if (isUuidString(clean)) {
    const snap = await db.collection(FIRESTORE_COLLECTIONS.candidates).doc(clean).get();
    if (snap.exists) {
      candidate = { id: snap.id, ...snap.data() };
    }
  }

  if (!candidate) {
    candidate = await findByUniqueField<Record<string, any>>(
      'candidate',
      'candidateCode',
      clean,
      db
    );
  }

  if (!candidate) {
    const snap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('candidateCode', '==', clean)
      .limit(1)
      .get();
    if (!snap.empty) {
      candidate = { id: snap.docs[0].id, ...snap.docs[0].data() };
    }
  }

  if (!candidate) return null;

  const owner = candidate.ownerRecruiterId
    ? await fetchDocsByIds<Record<string, any>>(
        FIRESTORE_COLLECTIONS.users,
        [String(candidate.ownerRecruiterId)],
        db
      )
    : new Map<string, Record<string, any>>();

  return {
    ...candidate,
    ownerRecruiter: candidate.ownerRecruiterId
      ? pickUserSummary(owner.get(String(candidate.ownerRecruiterId)))
      : null,
  };
}

export async function executeFirestoreCandidateStatusTransaction(params: {
  existing: Record<string, any>;
  updateData: Record<string, any>;
  incrementCallAttempts: boolean;
  userId?: string | null;
  sourceActivity?: string;
  finalRemarks: string;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const candidateId = String(params.existing.id);

  const updatedCandidate = await runFirestoreTransaction(async (tx) => {
    const appsSnap = await tx.get(
      db.collection(FIRESTORE_COLLECTIONS.applications).where('candidateId', '==', candidateId)
    );
    const appDocs = appsSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);

    const nextPatch: Record<string, any> = { ...params.updateData };
    if (params.incrementCallAttempts) {
      nextPatch.callAttempts = Number(params.existing.callAttempts || 0) + 1;
    }

    const savedCandidate = await updateFirestoreModelDoc<Record<string, any>>(
      'candidate',
      candidateId,
      nextPatch,
      {
        db,
        tx,
        skipUniqueFields: ['email', 'phone', 'candidateCode'],
      }
    );

    if (
      nextPatch.pipelineStage !== undefined &&
      nextPatch.pipelineStage !== params.existing.pipelineStage
    ) {
      await createFirestoreModelDoc(
        'candidateStageTransition',
        {
          id: randomUUID(),
          candidateId,
          fromStage: params.existing.pipelineStage || null,
          toStage: nextPatch.pipelineStage,
          changedById: params.userId || null,
          sourceActivity: params.sourceActivity || 'MANUAL_UPDATE',
          notes: params.finalRemarks || null,
        },
        { db, tx }
      );
    }

    const nowIso = new Date().toISOString();
    for (const app of appDocs) {
      await updateFirestoreModelDoc(
        'application',
        String(app.id),
        {
          status: nextPatch.status,
          updatedAt: nowIso,
        },
        {
          db,
          tx,
          skipUniqueFields: ['applicationCode', 'jobId_candidateId'],
        }
      );
    }

    return savedCandidate;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);

  return {
    ...updatedCandidate,
    ownerRecruiter: params.existing.ownerRecruiter || null,
  };
}

export async function findFirestorePublishedJobById(
  jobId: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(jobId, 'jobId');
  const snap = await db.collection(FIRESTORE_COLLECTIONS.jobs).doc(safeId).get();
  if (!snap.exists) return null;
  const data = snap.data();
  if (!data || data.status !== 'PUBLISHED') return null;
  return { id: snap.id, ...data };
}

export async function submitFirestoreJobApplication(params: {
  job: Record<string, any>;
  data: Record<string, any>;
  candidateName: string;
  candidateLocation: string;
  qual: string | null;
  currSal: number | null;
  expSal: number | null;
  notice: string | null;
  experience: number;
  uploadUrl: string | null;
  atsMatch: { score: number; matchReason: string; missingSkills: string[] };
}): Promise<{ candidate: Record<string, any>; application: Record<string, any> }> {
  const db = requireFirestoreDb();
  const normalizedEmail = String(params.data.email || '').trim().toLowerCase();

  // Check if candidate already exists outside transaction for sequence optimization
  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 1');
  const preExisting = await findByUniqueField<Record<string, any>>(
    'candidate',
    'email',
    normalizedEmail,
    db
  );

  // Legacy rows may predate unique locks. Check them before the transaction;
  // all new applications still acquire the composite lock atomically.
  if (preExisting) {
    const legacyDuplicate = await db.collection(FIRESTORE_COLLECTIONS.applications)
      .where('candidateId', '==', String(preExisting.id)).get();
    if (legacyDuplicate.docs.some(doc => doc.data().jobId === params.job.id)) {
      throw new Error('DUPLICATE_APPLICATION');
    }
  }

  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 2');
  const generatedCandidateCode = preExisting?.candidateCode
    ? String(preExisting.candidateCode)
    : await generateCandidateCode();
  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 3');
  const generatedApplicationCode = await generateApplicationCode();

  const nowIso = new Date().toISOString();

  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 4');
  const result = await runFirestoreTransaction(async (tx) => {
  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 5');
    const currentJob = await tx.get(db.collection(FIRESTORE_COLLECTIONS.jobs).doc(String(params.job.id)));
    if (!currentJob.exists || currentJob.data()?.status !== 'PUBLISHED') {
      throw new FirestoreHttpError(404, 'Target job opening is unavailable or closed.');
    }
    const emailOwnerLockRef = preExisting
      ? null
      : db
          .collection(FIRESTORE_COLLECTIONS.uniqueLocks)
          .doc(
            buildUniqueLockKeys(
              { id: 'lookup', email: normalizedEmail },
              {
                prismaModel: 'candidate',
                pgTable: 'candidates',
                firestoreCollection: FIRESTORE_COLLECTIONS.candidates,
                uniqueKeys: ['email'],
                decimalFields: [],
                dateFields: [],
              }
            )[0]?.lockId || '__none__'
          );

    let existingCandidate = preExisting;
    if (!existingCandidate && emailOwnerLockRef) {
      const lockSnap = await tx.get(emailOwnerLockRef);
      if (lockSnap.exists && lockSnap.data()?.docId) {
        const candSnap = await tx.get(
          db.collection(FIRESTORE_COLLECTIONS.candidates).doc(String(lockSnap.data()!.docId))
        );
        if (candSnap.exists) {
          existingCandidate = { id: candSnap.id, ...candSnap.data() };
        }
      }
    }

    const commonCandidateFields = {
      name: params.candidateName,
      fullName: params.candidateName,
      phone: params.data.phone,
      currentLocation: params.candidateLocation,
      location: params.candidateLocation,
      skills: params.data.skills,
      languages: params.data.languages,
      totalExperience: params.experience,
      experienceYears: params.experience,
      currentCompany: params.data.currentCompany ?? null,
      currentDesignation: params.data.currentDesignation ?? null,
      currentSalary: params.currSal,
      expectedSalary: params.expSal,
      currentCtc: params.currSal,
      expectedCtc: params.expSal,
      noticePeriod: params.notice,
      noticePeriodDays: params.data.noticePeriodDays ?? null,
      highestQualification: params.qual,
      education: params.qual,
      source: params.data.source || 'Website Direct',
      notes: params.data.notes ?? null,
    };

    const candidateId = existingCandidate ? String(existingCandidate.id) : randomUUID();

    // Check duplicate application for (jobId, candidateId) before any writes
    const appLockSpec = {
      prismaModel: 'application',
      pgTable: 'applications',
      firestoreCollection: FIRESTORE_COLLECTIONS.applications,
      uniqueKeys: ['jobId_candidateId'],
      decimalFields: [],
      dateFields: [],
    };
    const appDuplicateLock = buildUniqueLockKeys(
      { id: 'lookup', jobId: params.job.id, candidateId },
      appLockSpec
    )[0];
    if (appDuplicateLock) {
      const dupSnap = await tx.get(
        db.collection(FIRESTORE_COLLECTIONS.uniqueLocks).doc(appDuplicateLock.lockId)
      );
      if (dupSnap.exists) {
        throw new Error('DUPLICATE_APPLICATION');
      }
    }

  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 6');
    let savedCandidate: Record<string, any>;
    if (existingCandidate) {
      savedCandidate = await updateFirestoreModelDoc(
        'candidate',
        candidateId,
        {
          ...commonCandidateFields,
          ...(params.uploadUrl ? { resumeUrl: params.uploadUrl } : {}),
        },
        {
          db,
          tx,
          skipUniqueFields: ['phone', 'candidateCode', 'email'],
        }
      );
    } else {
      savedCandidate = await createFirestoreModelDoc(
        'candidate',
        {
          id: candidateId,
          candidateCode: generatedCandidateCode,
          email: normalizedEmail,
          resumeUrl: params.uploadUrl || '',
          status: 'Submitted',
          isArchived: false,
          ...commonCandidateFields,
        },
        {
          db,
          tx,
          skipUniqueFields: ['phone'],
        }
      );
    }

  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 7');
    const appId = randomUUID();
    const savedApp = await createFirestoreModelDoc(
      'application',
      {
        id: appId,
        applicationCode: generatedApplicationCode,
        jobId: params.job.id,
        candidateId,
        recruiterId:
          savedCandidate.sourcingRecruiterId ||
          savedCandidate.ownerRecruiterId ||
          null,
        teamLeaderId: savedCandidate.teamLeaderId || null,
        status: 'Submitted',
        stage: 'APPLIED',
        reviewStatus: 'PENDING_TL_REVIEW',
        appliedDate: nowIso,
        appliedAt: nowIso,
        atsScore: params.atsMatch.score,
        matchReason: params.atsMatch.matchReason,
        missingSkills: params.atsMatch.missingSkills,
        timeline: [
          {
            stage: 'Submitted',
            timestamp: nowIso,
            action: 'Application submitted online',
          },
        ],
      },
      { db, tx }
    );

  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 8');
    await createFirestoreModelDoc(
      'candidateTimeline',
      {
        id: randomUUID(),
        candidateId,
        applicationId: appId,
        action: 'Application Submitted',
        newStatus: 'Submitted',
        remarks: `Candidate applied online for ${params.job.title} (${savedApp.applicationCode})`,
      },
      { db, tx }
    );

  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 9');
    return { candidate: savedCandidate, application: savedApp };
  }, db);

  if (process.env.NODE_ENV === 'test') console.log('[PUBLIC APPLY TRACE] step 10');
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  return result;
}

export async function listFirestoreActiveAdminUserIds(): Promise<string[]> {
  const users = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30
  );
  return users
    .filter(
      (u) =>
        u.isActive !== false &&
        (u.role === 'ADMIN' || u.role === 'SUPER_ADMIN')
    )
    .map((u) => String(u.id));
}

export async function listFirestoreApplications(params: {
  jobId?: string;
  stage?: string;
  status?: string;
  reviewStatus?: string;
  recruiterId?: string;
  teamLeaderId?: string;
  search?: string;
  pageNum: number;
  limitNum: number;
  user?: { userId: string; role: string };
}): Promise<{ applications: Record<string, any>[]; total: number }> {
  const db = requireFirestoreDb();
  let query: FirebaseFirestore.Query = db.collection(FIRESTORE_COLLECTIONS.applications);

  if (params.jobId) {
    query = query.where('jobId', '==', params.jobId);
  } else if (params.recruiterId) {
    query = query.where('recruiterId', '==', params.recruiterId);
  } else if (params.reviewStatus) {
    query = query.where('reviewStatus', '==', params.reviewStatus);
  } else if (params.stage) {
    query = query.where('stage', '==', params.stage);
  }

  const [appsSnap, allUsers, allJobs] = await Promise.all([
    query.get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
  ]);

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));

  let apps = appsSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);

  if (params.jobId) apps = apps.filter((a) => a.jobId === params.jobId);
  if (params.stage) apps = apps.filter((a) => a.stage === params.stage);
  if (params.status) apps = apps.filter((a) => a.status === params.status);
  if (params.reviewStatus) apps = apps.filter((a) => a.reviewStatus === params.reviewStatus);
  if (params.recruiterId) apps = apps.filter((a) => a.recruiterId === params.recruiterId);
  if (params.teamLeaderId) apps = apps.filter((a) => a.teamLeaderId === params.teamLeaderId);

  const candidateIds = Array.from(
    new Set(apps.map((a) => a.candidateId).filter(Boolean).map(String))
  );
  const candidateMap = await fetchDocsByIds<Record<string, any>>(
    FIRESTORE_COLLECTIONS.candidates,
    candidateIds,
    db
  );

  let hydrated: Record<string, any>[] = apps.map((app) => {
    const candidate = app.candidateId ? candidateMap.get(String(app.candidateId)) : null;
    const job = app.jobId ? jobMap.get(String(app.jobId)) : null;
    const recruiter = app.recruiterId ? userMap.get(String(app.recruiterId)) : null;
    const teamLeader = app.teamLeaderId ? userMap.get(String(app.teamLeaderId)) : null;
    return {
      ...app,
      job: job
        ? {
            id: job.id,
            title: job.title,
            jobCode: job.jobCode,
            department: job.department,
            location: job.location,
          }
        : null,
      candidate: candidate
        ? {
            id: candidate.id,
            candidateCode: candidate.candidateCode,
            name: candidate.name,
            fullName: candidate.fullName,
            email: candidate.email,
            phone: candidate.phone,
            currentLocation: candidate.currentLocation,
            location: candidate.location,
            totalExperience: candidate.totalExperience,
            experienceYears: candidate.experienceYears,
            highestQualification: candidate.highestQualification,
            currentCompany: candidate.currentCompany,
            noticePeriod: candidate.noticePeriod,
            currentSalary: candidate.currentSalary,
            expectedSalary: candidate.expectedSalary,
            skills: candidate.skills,
            resumeUrl: candidate.resumeUrl,
            status: candidate.status,
            sourcingRecruiterId: candidate.sourcingRecruiterId,
            ownerRecruiterId: candidate.ownerRecruiterId,
            teamLeaderId: candidate.teamLeaderId,
          }
        : null,
      recruiter: recruiter
        ? {
            id: recruiter.id,
            fullName: recruiter.fullName,
            email: recruiter.email,
            recruiterType: recruiter.recruiterType,
            teamLeaderId: recruiter.teamLeaderId,
          }
        : null,
      teamLeader: teamLeader
        ? {
            id: teamLeader.id,
            fullName: teamLeader.fullName,
            email: teamLeader.email,
          }
        : null,
    };
  });

  if (
    params.user?.role === 'RECRUITER' ||
    params.user?.role === 'FREELANCE_RECRUITER'
  ) {
    const uid = params.user.userId;
    hydrated = hydrated.filter(
      (a) =>
        a.recruiterId === uid ||
        a.candidate?.sourcingRecruiterId === uid ||
        a.candidate?.ownerRecruiterId === uid
    );
  } else if (params.user?.role === 'TEAM_LEADER') {
    const uid = params.user.userId;
    hydrated = hydrated.filter(
      (a) =>
        a.teamLeaderId === uid ||
        a.recruiter?.teamLeaderId === uid ||
        a.candidate?.teamLeaderId === uid ||
        a.candidate?.sourcingRecruiterId === uid
    );
  }

  if (params.search) {
    const q = params.search.trim().toLowerCase();
    hydrated = hydrated.filter((a) => {
      const hay = [
        a.applicationCode,
        a.candidate?.name,
        a.candidate?.fullName,
        a.candidate?.email,
        a.candidate?.phone,
        a.candidate?.candidateCode,
        a.job?.title,
        a.job?.jobCode,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }

  hydrated.sort((a, b) => {
    const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
    const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
    return tb - ta;
  });

  const total = hydrated.length;
  const skip = (params.pageNum - 1) * params.limitNum;
  const paginated = hydrated.slice(skip, skip + params.limitNum).map((item) => ({
    id: item.id,
    applicationCode: item.applicationCode,
    status: item.status,
    stage: item.stage,
    reviewStatus: item.reviewStatus,
    sendBackReason: item.sendBackReason ?? null,
    sendBackRemarks: item.sendBackRemarks ?? null,
    appliedDate: item.appliedDate,
    appliedAt: item.appliedAt,
    atsScore: item.atsScore,
    matchReason: item.matchReason,
    missingSkills: item.missingSkills,
    job: item.job,
    candidate: item.candidate
      ? {
          id: item.candidate.id,
          candidateCode: item.candidate.candidateCode,
          name: item.candidate.name,
          fullName: item.candidate.fullName,
          email: item.candidate.email,
          phone: item.candidate.phone,
          currentLocation: item.candidate.currentLocation,
          location: item.candidate.location,
          totalExperience: item.candidate.totalExperience,
          experienceYears: item.candidate.experienceYears,
          highestQualification: item.candidate.highestQualification,
          currentCompany: item.candidate.currentCompany,
          noticePeriod: item.candidate.noticePeriod,
          currentSalary: item.candidate.currentSalary,
          expectedSalary: item.candidate.expectedSalary,
          skills: item.candidate.skills,
          resumeUrl: item.candidate.resumeUrl,
          status: item.candidate.status,
        }
      : null,
    recruiter: item.recruiter
      ? {
          id: item.recruiter.id,
          fullName: item.recruiter.fullName,
          email: item.recruiter.email,
          recruiterType: item.recruiter.recruiterType,
        }
      : null,
    teamLeader: item.teamLeader,
  }));

  return { applications: paginated, total };
}

export async function findFirestoreApplicationWithCandidateAndJob(
  applicationId: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(applicationId, 'applicationId');
  const snap = await db.collection(FIRESTORE_COLLECTIONS.applications).doc(safeId).get();
  if (!snap.exists) return null;
  const app = { id: snap.id, ...snap.data() } as Record<string, any>;

  const [candMap, jobMap] = await Promise.all([
    app.candidateId
      ? fetchDocsByIds<Record<string, any>>(
          FIRESTORE_COLLECTIONS.candidates,
          [String(app.candidateId)],
          db
        )
      : Promise.resolve(new Map<string, Record<string, any>>()),
    app.jobId
      ? fetchDocsByIds<Record<string, any>>(
          FIRESTORE_COLLECTIONS.jobs,
          [String(app.jobId)],
          db
        )
      : Promise.resolve(new Map<string, Record<string, any>>()),
  ]);

  const candidate = app.candidateId ? candMap.get(String(app.candidateId)) : null;
  const job = app.jobId ? jobMap.get(String(app.jobId)) : null;

  return {
    ...app,
    candidate: candidate
      ? {
          id: candidate.id,
          candidateCode: candidate.candidateCode,
          fullName: candidate.fullName,
          name: candidate.name,
          email: candidate.email,
          sourcingRecruiterId: candidate.sourcingRecruiterId ?? null,
          teamLeaderId: candidate.teamLeaderId ?? null,
          ownerRecruiterId: candidate.ownerRecruiterId ?? null,
        }
      : null,
    job: job
      ? {
          id: job.id,
          title: job.title,
          jobCode: job.jobCode,
          clientId: job.clientId ?? null,
        }
      : null,
  };
}

export async function updateFirestoreApplicationStageAtomic(params: {
  application: Record<string, any>;
  stageString: string;
  enumStage: string;
  rejectionReason: string | null;
  internalNotes: any[];
  timeline: any[];
  previousStatus: string;
  note?: string;
  actorUserId: string | null;
  actorEmail?: string;
  actorRole?: string;
  isAdmin: boolean;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const appId = String(params.application.id);
  const candidateId = String(params.application.candidateId);

  const updated = await runFirestoreTransaction(async (tx) => {
    const candidateRef = db.collection(FIRESTORE_COLLECTIONS.candidates).doc(candidateId);
    const candidateSnapshot = await tx.get(candidateRef);
    if (!candidateSnapshot.exists) throw new Error('Linked candidate not found');
    const nextApplication = await updateFirestoreModelDoc<Record<string, any>>(
      'application',
      appId,
      {
        status: params.stageString,
        stage: params.enumStage,
        rejectionReason: params.rejectionReason,
        internalNotes: params.internalNotes,
        timeline: params.timeline,
      },
      {
        db,
        tx,
        skipUniqueFields: ['applicationCode', 'jobId_candidateId'],
      }
    );

    tx.update(candidateRef, { status: params.stageString, updatedAt: new Date().toISOString() });

    await createFirestoreModelDoc(
      'candidateTimeline',
      {
        id: randomUUID(),
        candidateId,
        applicationId: appId,
        userId: params.actorUserId,
        userName: params.actorEmail || null,
        userRole: params.actorRole || null,
        action: 'Stage Changed',
        previousStatus: params.previousStatus,
        newStatus: params.stageString,
        remarks:
          params.note ||
          `Candidate stage moved to ${params.stageString} by ${params.actorEmail || 'User'}`,
      },
      { db, tx }
    );

    const upper = params.stageString.toUpperCase();
    await createFirestoreModelDoc(
      'candidateActivity',
      {
        id: randomUUID(),
        candidateId,
        userId: params.actorUserId,
        recruiterId: params.application.recruiterId || null,
        applicationId: appId,
        jobId: params.application.jobId,
        action:
          upper === 'SELECTED'
            ? 'SELECTED'
            : upper === 'JOINED'
              ? 'JOINED'
              : upper === 'REJECTED'
                ? 'REJECTED'
                : 'STATUS_UPDATED',
        notes: params.note || null,
        metadata: {
          previousStage: params.application.stage,
          newStage: params.stageString,
          updatedBy: params.actorUserId,
          adminOverride: params.isAdmin,
        },
      },
      { db, tx }
    );

    return nextApplication;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  return updated;
}

export async function getFirestoreApplicationForInterview(
  applicationId: string
): Promise<Record<string, any> | null> {
  const app = await findFirestoreApplicationWithCandidateAndJob(applicationId);
  if (!app) return null;

  let client: Record<string, any> | null = null;
  if (app.job?.clientId) {
    const clientMap = await fetchDocsByIds<Record<string, any>>(
      FIRESTORE_COLLECTIONS.clients,
      [String(app.job.clientId)]
    );
    client = clientMap.get(String(app.job.clientId)) || null;
  }

  return {
    ...app,
    job: app.job
      ? {
          id: app.job.id,
          title: app.job.title,
          client: client ? { companyName: client.companyName } : null,
        }
      : null,
  };
}

export async function isFirestoreRecruiterInTLPod(
  recruiterId: string,
  teamLeaderId: string
): Promise<boolean> {
  const users = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30
  );
  return users.some((u) => u.id === recruiterId && u.teamLeaderId === teamLeaderId);
}

export async function scheduleFirestoreInterviewAtomic(params: {
  application: Record<string, any>;
  roundName: string;
  scheduledAt: Date;
  interviewerName: string;
  meetingLink?: string;
  notes?: string;
  actorUserId: string | null;
  effectiveRecruiterId: string | null;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const interviewId = randomUUID();

  const created = await runFirestoreTransaction(async (tx) => {
    const appRef = db.collection(FIRESTORE_COLLECTIONS.applications).doc(String(params.application.id));
    const candidateRef = db.collection(FIRESTORE_COLLECTIONS.candidates).doc(String(params.application.candidateId));
    const [appSnapshot, candidateSnapshot] = await tx.getAll(appRef, candidateRef);
    if (!appSnapshot.exists || !candidateSnapshot.exists) throw new Error('Linked application or candidate not found');
    const doc = await createFirestoreModelDoc<Record<string, any>>(
      'interview',
      {
        id: interviewId,
        applicationId: params.application.id,
        roundName: params.roundName,
        scheduledAt: params.scheduledAt.toISOString(),
        interviewerName: params.interviewerName,
        meetingLink: params.meetingLink ?? null,
        status: 'SCHEDULED',
      },
      { db, tx }
    );

    const updatedAt = new Date().toISOString();
    tx.update(appRef, { stage: 'INTERVIEW', recruiterId: params.effectiveRecruiterId, updatedAt });
    tx.update(candidateRef, { status: 'INTERVIEW', updatedAt });

    await createFirestoreModelDoc(
      'candidateActivity',
      {
        id: randomUUID(),
        candidateId: params.application.candidateId,
        userId: params.actorUserId,
        recruiterId: params.effectiveRecruiterId,
        applicationId: params.application.id,
        jobId: params.application.jobId,
        action: 'INTERVIEW_SCHEDULED',
        notes: params.notes || null,
        metadata: { interviewId, roundName: params.roundName },
      },
      { db, tx }
    );

    return doc;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.interviews);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  return created;
}

export async function findFirestoreInterviewWithApplication(
  interviewId: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(interviewId, 'interviewId');
  const snap = await db.collection(FIRESTORE_COLLECTIONS.interviews).doc(safeId).get();
  if (!snap.exists) return null;
  const interview = { id: snap.id, ...snap.data() } as Record<string, any>;
  const app = interview.applicationId
    ? await findFirestoreApplicationWithCandidateAndJob(String(interview.applicationId))
    : null;
  return {
    ...interview,
    application: app,
  };
}

export async function updateFirestoreInterviewRecord(
  interviewId: string,
  patch: {
    status: string;
    feedbackRating?: number;
    feedbackNotes?: string | null;
  }
): Promise<Record<string, any>> {
  return updateFirestoreModelDoc('interview', interviewId, patch);
}

export async function canTLAccessFirestoreApplication(
  userId: string,
  userRole: string,
  applicationId: string
): Promise<boolean> {
  if (userRole === 'ADMIN' || userRole === 'SUPER_ADMIN') {
    return true;
  }
  if (userRole !== 'TEAM_LEADER') {
    return false;
  }

  const app = await findFirestoreApplicationWithCandidateAndJob(applicationId);
  if (!app) return false;

  if (app.teamLeaderId === userId || app.candidate?.teamLeaderId === userId) {
    return true;
  }

  if (app.recruiterId) {
    return isFirestoreRecruiterInTLPod(String(app.recruiterId), userId);
  }

  return false;
}

export async function listFirestorePendingApprovals(params: {
  user: { userId: string; role: string };
  search?: string;
  jobId?: string;
  pageNum: number;
  limitNum: number;
}): Promise<{ applications: Record<string, any>[]; total: number }> {
  const db = requireFirestoreDb();
  const [submittedSnap, pendingSnap, allUsers, allJobs] = await Promise.all([
    db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('status', '==', 'Submitted')
      .get(),
    db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('reviewStatus', '==', 'PENDING_TL_REVIEW')
      .get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
  ]);

  const rawMap = new Map<string, Record<string, any>>();
  for (const d of submittedSnap.docs) rawMap.set(d.id, { id: d.id, ...d.data() });
  for (const d of pendingSnap.docs) rawMap.set(d.id, { id: d.id, ...d.data() });

  let apps = Array.from(rawMap.values());
  if (params.jobId) {
    apps = apps.filter((a) => a.jobId === params.jobId);
  }

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));
  const candidateIds = Array.from(
    new Set(apps.map((a) => a.candidateId).filter(Boolean).map(String))
  );
  const candidateMap = await fetchDocsByIds<Record<string, any>>(
    FIRESTORE_COLLECTIONS.candidates,
    candidateIds,
    db
  );

  let hydrated: Record<string, any>[] = apps.map((app) => {
    const candidate = app.candidateId ? candidateMap.get(String(app.candidateId)) : null;
    const job = app.jobId ? jobMap.get(String(app.jobId)) : null;
    const recruiter = app.recruiterId ? userMap.get(String(app.recruiterId)) : null;
    const teamLeader = app.teamLeaderId ? userMap.get(String(app.teamLeaderId)) : null;
    const candSourcing = candidate?.sourcingRecruiterId
      ? userMap.get(String(candidate.sourcingRecruiterId))
      : null;
    const candTL = candidate?.teamLeaderId
      ? userMap.get(String(candidate.teamLeaderId))
      : null;

    return {
      ...app,
      candidate: candidate
        ? {
            id: candidate.id,
            candidateCode: candidate.candidateCode,
            name: candidate.name,
            fullName: candidate.fullName,
            phone: candidate.phone,
            email: candidate.email,
            gender: candidate.gender,
            currentLocation: candidate.currentLocation,
            location: candidate.location,
            totalExperience: candidate.totalExperience,
            relevantExperience: candidate.relevantExperience,
            experienceYears: candidate.experienceYears,
            highestQualification: candidate.highestQualification,
            education: candidate.education,
            currentCompany: candidate.currentCompany,
            currentDesignation: candidate.currentDesignation,
            noticePeriod: candidate.noticePeriod,
            currentSalary: candidate.currentSalary,
            expectedSalary: candidate.expectedSalary,
            skills: candidate.skills,
            resumeUrl: candidate.resumeUrl,
            status: candidate.status,
            teamLeaderId: candidate.teamLeaderId ?? null,
            sourcingRecruiter: candSourcing
              ? { id: candSourcing.id, fullName: candSourcing.fullName, email: candSourcing.email }
              : null,
            teamLeader: candTL
              ? { id: candTL.id, fullName: candTL.fullName, email: candTL.email }
              : null,
          }
        : null,
      job: job
        ? {
            id: job.id,
            jobCode: job.jobCode,
            title: job.title,
            department: job.department,
            location: job.location,
            workMode: job.workMode,
            experienceMin: job.experienceMin,
            experienceMax: job.experienceMax,
            salaryText: job.salaryText,
          }
        : null,
      recruiter: recruiter
        ? {
            id: recruiter.id,
            fullName: recruiter.fullName,
            email: recruiter.email,
            recruiterType: recruiter.recruiterType,
            teamLeaderId: recruiter.teamLeaderId ?? null,
          }
        : null,
      teamLeader: teamLeader
        ? {
            id: teamLeader.id,
            fullName: teamLeader.fullName,
            email: teamLeader.email,
          }
        : null,
    };
  });

  if (params.user.role === 'TEAM_LEADER') {
    const uid = params.user.userId;
    hydrated = hydrated.filter(
      (a) =>
        a.teamLeaderId === uid ||
        a.recruiter?.teamLeaderId === uid ||
        a.candidate?.teamLeaderId === uid
    );
  }

  if (params.search) {
    const q = params.search.trim().toLowerCase();
    hydrated = hydrated.filter((a) => {
      const hay = [
        a.applicationCode,
        a.candidate?.name,
        a.candidate?.fullName,
        a.candidate?.candidateCode,
        a.candidate?.email,
        a.candidate?.phone,
        a.job?.title,
        a.job?.jobCode,
        a.recruiter?.fullName,
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }

  hydrated.sort((a, b) => {
    const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
    const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
    return tb - ta;
  });

  const total = hydrated.length;
  const skip = (params.pageNum - 1) * params.limitNum;
  return {
    applications: hydrated.slice(skip, skip + params.limitNum),
    total,
  };
}

export async function executeFirestoreTLDecision(params: {
  decision: 'APPROVE' | 'SEND_BACK' | 'REJECT';
  application: Record<string, any>;
  user: { userId: string; email: string; role: string };
  reason?: string;
  remarks: string;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const appId = String(params.application.id);
  const candidateId = String(params.application.candidateId);
  const previousStatus = String(params.application.status || params.application.stage || 'Submitted');

  let appPatch: Record<string, any>;
  let candStatus: string;
  let timelineAction: string;
  let extraCandPatch: Record<string, any> = {};

  if (params.decision === 'APPROVE') {
    appPatch = {
      reviewStatus: 'TL_APPROVED',
      status: 'Shortlisted',
      stage: 'SHORTLISTED',
      teamLeaderId:
        params.user.role === 'TEAM_LEADER'
          ? params.user.userId
          : params.application.teamLeaderId ?? null,
    };
    candStatus = 'Shortlisted';
    timelineAction = 'TL Approved';
    if (params.user.role === 'TEAM_LEADER' && !params.application.teamLeaderId) {
      extraCandPatch = { teamLeaderId: params.user.userId };
    }
  } else if (params.decision === 'SEND_BACK') {
    appPatch = {
      reviewStatus: 'TL_SENT_BACK',
      sendBackReason: params.reason ?? null,
      sendBackRemarks: params.remarks,
      status: 'Screening',
      stage: 'SCREENING',
      teamLeaderId:
        params.user.role === 'TEAM_LEADER'
          ? params.user.userId
          : params.application.teamLeaderId ?? null,
    };
    candStatus = 'Screening';
    timelineAction = 'Sent Back by TL';
  } else {
    appPatch = {
      reviewStatus: 'TL_REJECTED',
      status: 'Rejected',
      stage: 'REJECTED',
      rejectionReason: params.remarks,
      teamLeaderId:
        params.user.role === 'TEAM_LEADER'
          ? params.user.userId
          : params.application.teamLeaderId ?? null,
    };
    candStatus = 'Rejected';
    timelineAction = 'Rejected by TL';
  }

  const updatedApp = await runFirestoreTransaction(async (tx) => {
    const nextApp = await updateFirestoreModelDoc<Record<string, any>>(
      'application',
      appId,
      appPatch,
      {
        db,
        tx,
        skipUniqueFields: ['applicationCode', 'jobId_candidateId'],
      }
    );

    await updateFirestoreModelDoc(
      'candidate',
      candidateId,
      {
        status: candStatus,
        ...extraCandPatch,
      },
      {
        db,
        tx,
        skipUniqueFields: ['email', 'phone', 'candidateCode'],
      }
    );

    await createFirestoreModelDoc(
      'candidateTimeline',
      {
        id: randomUUID(),
        candidateId,
        applicationId: appId,
        userId: params.user.userId,
        userName: params.user.email,
        userRole: params.user.role,
        action: timelineAction,
        previousStatus,
        newStatus: candStatus,
        remarks: params.remarks,
      },
      { db, tx }
    );

    return nextApp;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  return updatedApp;
}

export async function listFirestoreTeamMembers(user: {
  userId: string;
  role: string;
}): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30,
    db
  );

  const recruiters = allUsers
    .filter(
      (u) =>
        (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') &&
        u.isActive === true &&
        (user.role !== 'TEAM_LEADER' || u.teamLeaderId === user.userId)
    )
    .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')));

  if (recruiters.length === 0) return [];

  const recruiterIds = recruiters.map((r) => String(r.id));
  const sourcedCounts = new Map<string, number>();
  const appCounts = new Map<string, number>();
  const jobCounts = new Map<string, number>();

  for (let i = 0; i < recruiterIds.length; i += 30) {
    const chunk = recruiterIds.slice(i, i + 30);
    const [candSnap, appSnap, assignSnap] = await Promise.all([
      db
        .collection(FIRESTORE_COLLECTIONS.candidates)
        .where('sourcingRecruiterId', 'in', chunk)
        .select('sourcingRecruiterId')
        .get(),
      db
        .collection(FIRESTORE_COLLECTIONS.applications)
        .where('recruiterId', 'in', chunk)
        .select('recruiterId')
        .get(),
      db
        .collection('recruiterJobAssignments')
        .where('recruiterId', 'in', chunk)
        .select('recruiterId')
        .get(),
    ]);

    candSnap.docs.forEach((d) => {
      const rid = String(d.data().sourcingRecruiterId || '');
      if (rid) sourcedCounts.set(rid, (sourcedCounts.get(rid) || 0) + 1);
    });
    appSnap.docs.forEach((d) => {
      const rid = String(d.data().recruiterId || '');
      if (rid) appCounts.set(rid, (appCounts.get(rid) || 0) + 1);
    });
    assignSnap.docs.forEach((d) => {
      const rid = String(d.data().recruiterId || '');
      if (rid) jobCounts.set(rid, (jobCounts.get(rid) || 0) + 1);
    });
  }

  return recruiters.map((r) => ({
    id: r.id,
    recruiterId: r.recruiterId ?? null,
    fullName: r.fullName,
    email: r.email,
    phone: r.phone ?? null,
    role: r.role,
    recruiterType: r.recruiterType ?? null,
    avatarUrl: r.avatarUrl ?? null,
    createdAt: r.createdAt,
    _count: {
      sourcedCandidates: sourcedCounts.get(String(r.id)) || 0,
      assignedApplications: appCounts.get(String(r.id)) || 0,
      assignedJobs: jobCounts.get(String(r.id)) || 0,
    },
  }));
}
