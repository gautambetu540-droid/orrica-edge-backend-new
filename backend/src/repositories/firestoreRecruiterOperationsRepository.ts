import { randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import {
  allocateFirestoreSequenceBatch,
  assertValidDocId,
  createFirestoreModelDoc,
  deleteFirestoreModelDoc,
  deleteRefsInBatches,
  fetchDocsByIds,
  FirestoreHttpError,
  invalidateFirestoreCache,
  listCollectionCached,
  runFirestoreTransaction,
  updateFirestoreModelDoc,
} from './firestoreCoreRepository';
import { findFirestoreUserByEmail, findFirestoreUserById } from './firestoreAuthRepository';
import { listAssignedFirestoreJobIds } from './firestoreRecruiterJobRepository';
import { cache } from '../utils/cache';

const isRecruiterRole = (role: unknown): boolean =>
  role === 'RECRUITER' || role === 'FREELANCE_RECRUITER';

export async function generateFirestoreRecruiterCode(
  db: Firestore = requireFirestoreDb()
): Promise<string> {
  const [seq] = await allocateFirestoreSequenceBatch(
    'recruiter_id',
    1,
    'REC-',
    async (database) => {
      const snap = await database
        .collection(FIRESTORE_COLLECTIONS.users)
        .where('role', 'in', ['RECRUITER', 'FREELANCE_RECRUITER'])
        .get();
      let maxSeq = 0;
      for (const d of snap.docs) {
        const m = String(d.data()?.recruiterId || '').match(/^REC-(\d+)$/i);
        if (m) maxSeq = Math.max(maxSeq, Number(m[1]) || 0);
      }
      return maxSeq;
    },
    db
  );
  return `REC-${String(seq).padStart(4, '0')}`;
}

export async function findFirestoreRecruiterByIdOrCode(
  identifier: string,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any> | null> {
  const clean = assertValidDocId(identifier, 'recruiterId');
  const byId = await findFirestoreUserById(clean, db);
  if (byId && isRecruiterRole(byId.role)) return byId;

  const byCodeSnap = await db
    .collection(FIRESTORE_COLLECTIONS.users)
    .where('recruiterId', '==', clean)
    .limit(1)
    .get();
  if (!byCodeSnap.empty) {
    const doc = byCodeSnap.docs[0];
    const row = { id: doc.id, ...doc.data() } as Record<string, any>;
    if (isRecruiterRole(row.role)) return row;
  }
  return null;
}

export async function createFirestoreRecruiterWithPermissions(
  userData: Record<string, any>,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any>> {
  const existing = await findFirestoreUserByEmail(String(userData.email || ''), db);
  if (existing) {
    throw new FirestoreHttpError(409, 'A user with this email already exists', 'EMAIL_EXISTS');
  }

  const recruiterId = await generateFirestoreRecruiterCode(db);
  const newUserId = randomUUID();
  const permId = randomUUID();

  const created = await runFirestoreTransaction(async (tx) => {
    const user = await createFirestoreModelDoc(
      'user',
      {
        ...userData,
        id: newUserId,
        recruiterId,
        isActive: true,
        isEmailVerified: false,
        mfaEnabled: false,
        failedLoginAttempts: 0,
        permissions: [],
      },
      { tx, db }
    );
    await createFirestoreModelDoc(
      'recruiterPermission',
      {
        id: permId,
        recruiterId: newUserId,
        dashboard: true,
        candidates: true,
        jobs: true,
        applications: true,
        interviews: true,
        payouts: false,
        reports: true,
        settings: true,
      },
      { tx, db }
    );
    return user;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.users);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.recruiterPermissions);
  return created;
}

const buildMetricBuckets = (candidates: any[], activities: any[], range?: { from?: Date; to?: Date }) => {
  const fromMs = range?.from ? range.from.getTime() : null;
  const toMs = range?.to ? range.to.getTime() : null;
  const inRange = (iso: unknown) => {
    if (!fromMs && !toMs) return true;
    const ms = iso ? new Date(String(iso)).getTime() : NaN;
    if (Number.isNaN(ms)) return false;
    if (fromMs && ms < fromMs) return false;
    if (toMs && ms > toMs) return false;
    return true;
  };

  const candByStatus = new Map<string, number>();
  let totalCands = 0;
  for (const c of candidates) {
    if (!inRange(c.createdAt)) continue;
    totalCands += 1;
    const s = String(c.status || 'NEW');
    candByStatus.set(s, (candByStatus.get(s) || 0) + 1);
  }

  const actByAction = new Map<string, number>();
  for (const a of activities) {
    if (!inRange(a.createdAt)) continue;
    const act = String(a.action || '');
    actByAction.set(act, (actByAction.get(act) || 0) + 1);
  }

  const countStatus = (s: string) => candByStatus.get(s) || 0;
  return {
    candidates: totalCands,
    submittedCount: totalCands,
    shortlistedCount: countStatus('SHORTLISTED'),
    interviewedCount: countStatus('INTERVIEW'),
    selectedCount: countStatus('SELECTED'),
    joinedCount: countStatus('JOINED'),
    rejectedCount: countStatus('REJECTED'),
    walkInAttended: actByAction.get('WALK_IN_ATTENDED') || 0,
    walkInScheduled: actByAction.get('WALK_IN_SCHEDULED') || 0,
    walkInNoShow: actByAction.get('WALK_IN_NO_SHOW') || 0,
    pendingCount: countStatus('NEW') + countStatus('SCREENING'),
  };
};

export async function getFirestoreRecruiterMetricSnapshot(
  recruiterId: string,
  range: { from?: Date; to?: Date } = {},
  db: Firestore = requireFirestoreDb()
) {
  const safeId = assertValidDocId(recruiterId, 'recruiterId');
  const [ownerSnap, createdSnap, appsSnap, actSnap] = await Promise.all([
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('ownerRecruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('createdById', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.applications).where('recruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidateActivities).where('recruiterId', '==', safeId).get(),
  ]);

  const candMap = new Map<string, Record<string, any>>();
  for (const d of [...ownerSnap.docs, ...createdSnap.docs]) {
    candMap.set(d.id, { id: d.id, ...d.data() });
  }
  const missingAppCandIds = appsSnap.docs
    .map((d) => String(d.data().candidateId || ''))
    .filter((cid) => cid && !candMap.has(cid));
  if (missingAppCandIds.length) {
    const extra = await fetchDocsByIds<Record<string, any>>(FIRESTORE_COLLECTIONS.candidates, missingAppCandIds, db);
    for (const [cid, data] of extra.entries()) candMap.set(cid, data);
  }

  const scopedActivities = actSnap.docs
    .map((d) => d.data())
    .filter((a) => a.candidateId && candMap.has(String(a.candidateId)));

  return buildMetricBuckets(Array.from(candMap.values()), scopedActivities, range);
}

export async function getFirestoreRecruiterProductivity(
  recruiterId: string,
  from: Date,
  to: Date,
  db: Firestore = requireFirestoreDb()
) {
  const safeId = assertValidDocId(recruiterId, 'recruiterId');
  const fromIso = from.toISOString();
  const toIso = to.toISOString();
  const actSnap = await db
    .collection(FIRESTORE_COLLECTIONS.candidateActivities)
    .where('recruiterId', '==', safeId)
    .get();

  const activities = actSnap.docs
    .map((d) => d.data())
    .filter((a) => a.createdAt && String(a.createdAt) >= fromIso && String(a.createdAt) <= toIso)
    .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));

  const buckets = new Map<
    string,
    {
      date: string;
      candidatesAdded: number;
      walkInsScheduled: number;
      walkInsAttended: number;
      walkInsNoShow: number;
      selected: number;
      joined: number;
    }
  >();

  for (const activity of activities) {
    const date = String(activity.createdAt).slice(0, 10);
    const row = buckets.get(date) || {
      date,
      candidatesAdded: 0,
      walkInsScheduled: 0,
      walkInsAttended: 0,
      walkInsNoShow: 0,
      selected: 0,
      joined: 0,
    };
    if (activity.action === 'CANDIDATE_CREATED') row.candidatesAdded += 1;
    if (activity.action === 'WALK_IN_SCHEDULED') row.walkInsScheduled += 1;
    if (activity.action === 'WALK_IN_ATTENDED') row.walkInsAttended += 1;
    if (activity.action === 'WALK_IN_NO_SHOW') row.walkInsNoShow += 1;
    if (activity.action === 'SELECTED') row.selected += 1;
    if (activity.action === 'JOINED') row.joined += 1;
    buckets.set(date, row);
  }

  return Array.from(buckets.values());
}

export async function listFirestoreRecruitersWithMetrics(
  params: {
    userRole?: string;
    userId?: string;
    statusQuery?: string;
    isActiveQuery?: string;
    search?: string;
  },
  db: Firestore = requireFirestoreDb()
) {
  const allUsers = await listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db);
  const userById = new Map(allUsers.map((u) => [String(u.id), u]));

  const filtered = allUsers
    .filter((u) => {
      if (!isRecruiterRole(u.role)) return false;
      if (params.userRole === 'TEAM_LEADER' && u.teamLeaderId !== params.userId) return false;
      if (params.userRole === 'SUB_ADMIN' && u.subAdminId !== params.userId && u.teamLeaderId !== params.userId) {
        return false;
      }
      if ((params.userRole === 'RECRUITER' || params.userRole === 'FREELANCE_RECRUITER') && !u.isActive) {
        return false;
      }
      if (params.statusQuery) {
        const s = params.statusQuery.toLowerCase();
        if ((s === 'active' || s === 'true') && !u.isActive) return false;
        if ((s === 'inactive' || s === 'false') && u.isActive) return false;
      } else if (params.isActiveQuery !== undefined) {
        if (Boolean(u.isActive) !== (params.isActiveQuery === 'true')) return false;
      }

      if (params.search && params.search.trim()) {
        const q = params.search.trim().toLowerCase();
        const hit =
          String(u.fullName || '').toLowerCase().includes(q) ||
          String(u.email || '').toLowerCase().includes(q) ||
          String(u.recruiterId || '').toLowerCase().includes(q) ||
          String(u.phone || '').toLowerCase().includes(q);
        if (!hit) return false;
      }
      return true;
    })
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));

  // Batch assignments + replacement counts in two small collection reads (Spark read efficient!)
  const [assignSnap, repSnap] = await Promise.all([
    db.collection('recruiterJobAssignments').get(),
    db.collection(FIRESTORE_COLLECTIONS.replacementCases).get(),
  ]);

  const jobsByRecruiter = new Map<string, string[]>();
  for (const d of assignSnap.docs) {
    const row = d.data();
    const rId = String(row.recruiterId || '');
    const jId = String(row.jobId || '');
    if (!rId || !jId) continue;
    const arr = jobsByRecruiter.get(rId) || [];
    arr.push(jId);
    jobsByRecruiter.set(rId, arr);
  }

  // Resolve primary candidates for replacement counts
  const primaryCandIds = repSnap.docs.map((d) => String(d.data().primaryCandidateId || '')).filter(Boolean);
  const primaryCandMap = await fetchDocsByIds<Record<string, any>>(
    FIRESTORE_COLLECTIONS.candidates,
    primaryCandIds,
    db
  );
  const repCountByRecruiter = new Map<string, number>();
  for (const d of repSnap.docs) {
    const cand = primaryCandMap.get(String(d.data().primaryCandidateId || ''));
    const owner = cand?.ownerRecruiterId ? String(cand.ownerRecruiterId) : null;
    if (owner) repCountByRecruiter.set(owner, (repCountByRecruiter.get(owner) || 0) + 1);
  }

  return Promise.all(
    filtered.map(async (recruiter) => {
      const rid = String(recruiter.id);
      const metrics = await getFirestoreRecruiterMetricSnapshot(rid, {}, db).catch(() => ({
        candidates: 0,
        submittedCount: 0,
        shortlistedCount: 0,
        interviewedCount: 0,
        selectedCount: 0,
        joinedCount: 0,
        rejectedCount: 0,
        walkInAttended: 0,
        walkInScheduled: 0,
        walkInNoShow: 0,
        pendingCount: 0,
      }));
      const tl = recruiter.teamLeaderId ? userById.get(String(recruiter.teamLeaderId)) : null;

      return {
        id: rid,
        userId: rid,
        recruiterId: recruiter.recruiterId ?? null,
        recruiterType: recruiter.recruiterType ?? 'INTERNAL',
        role: recruiter.role,
        fullName: recruiter.fullName,
        name: recruiter.fullName,
        email: recruiter.email,
        phone: recruiter.phone || '',
        avatarUrl: recruiter.avatarUrl ?? null,
        avatar: recruiter.avatarUrl || undefined,
        gender: (recruiter.preferences as any)?.gender || null,
        teamLeaderId: recruiter.teamLeaderId ?? null,
        teamLeaderName: tl?.fullName || null,
        isActive: Boolean(recruiter.isActive),
        status: recruiter.isActive ? 'Active' : 'Inactive',
        lastLoginAt: recruiter.lastLoginAt ?? null,
        mustSetPassword: Boolean(recruiter.mustSetPassword),
        mfaEnabled: Boolean(recruiter.mfaEnabled),
        createdAt: recruiter.createdAt ?? null,
        assignedJobIds: jobsByRecruiter.get(rid) || [],
        submittedCount: metrics.submittedCount,
        shortlistedCount: metrics.shortlistedCount,
        interviewedCount: metrics.interviewedCount,
        selectedCount: metrics.selectedCount,
        joinedCount: metrics.joinedCount,
        replacementCount: repCountByRecruiter.get(rid) || 0,
        totalPayoutEarned: 0,
        pendingPayout: 0,
        metrics,
      };
    })
  );
}

export async function getFirestoreRecruiterDetails(
  recruiterId: string,
  db: Firestore = requireFirestoreDb()
) {
  const safeId = assertValidDocId(recruiterId, 'recruiterId');
  const recruiter = await findFirestoreUserById(safeId, db);
  if (!recruiter || !isRecruiterRole(recruiter.role)) return null;

  const [tl, permsSnap, assignedIds, metrics] = await Promise.all([
    recruiter.teamLeaderId ? findFirestoreUserById(String(recruiter.teamLeaderId), db) : Promise.resolve(null),
    db.collection(FIRESTORE_COLLECTIONS.recruiterPermissions).where('recruiterId', '==', safeId).limit(1).get(),
    listAssignedFirestoreJobIds(safeId, db),
    getFirestoreRecruiterMetricSnapshot(safeId, {}, db),
  ]);

  const jobMap = await fetchDocsByIds<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, assignedIds, db);
  const assignedJobs = assignedIds
    .map((jid) => jobMap.get(jid))
    .filter((j): j is Record<string, any> => Boolean(j))
    .map((j) => ({
      id: j.id,
      jobCode: j.jobCode,
      title: j.title,
      department: j.department,
      status: j.status,
      location: j.location,
    }));

  return {
    id: recruiter.id,
    recruiterId: recruiter.recruiterId ?? null,
    email: recruiter.email,
    fullName: recruiter.fullName,
    phone: recruiter.phone ?? null,
    avatarUrl: recruiter.avatarUrl ?? null,
    role: recruiter.role,
    recruiterType: recruiter.recruiterType ?? 'INTERNAL',
    isActive: Boolean(recruiter.isActive),
    mustSetPassword: Boolean(recruiter.mustSetPassword),
    mfaEnabled: Boolean(recruiter.mfaEnabled),
    lastLoginAt: recruiter.lastLoginAt ?? null,
    createdAt: recruiter.createdAt ?? null,
    teamLeaderId: recruiter.teamLeaderId ?? null,
    preferences: recruiter.preferences ?? null,
    teamLeader: tl ? { id: tl.id, fullName: tl.fullName, email: tl.email } : null,
    recruiterPermissions: permsSnap.empty ? null : permsSnap.docs[0].data(),
    assignedJobs,
    name: recruiter.fullName,
    avatar: recruiter.avatarUrl ?? null,
    gender: (recruiter.preferences as any)?.gender || null,
    metrics,
  };
}

export async function deleteFirestoreRecruiterCascade(
  recruiterId: string,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any> | null> {
  const safeId = assertValidDocId(recruiterId, 'recruiterId');
  const recruiter = await findFirestoreUserById(safeId, db);
  if (!recruiter || !isRecruiterRole(recruiter.role)) return null;

  const recCode = recruiter.recruiterId ? String(recruiter.recruiterId) : null;

  // 1. Unlink candidate fields in parallel queries
  const candQueries = await Promise.all([
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('ownerRecruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('sourcingRecruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('createdById', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('archivedById', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('teamLeaderId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('assignedRecruiterIds', 'array-contains', safeId).get(),
    ...(recCode
      ? [db.collection(FIRESTORE_COLLECTIONS.candidates).where('assignedRecruiterIds', 'array-contains', recCode).get()]
      : []),
  ]);

  const candUpdates = new Map<string, { ref: FirebaseFirestore.DocumentReference; patch: Record<string, any> }>();
  const addCandPatch = (doc: FirebaseFirestore.QueryDocumentSnapshot, patch: Record<string, any>) => {
    const existing = candUpdates.get(doc.id);
    candUpdates.set(doc.id, {
      ref: doc.ref,
      patch: { ...(existing?.patch || {}), ...patch },
    });
  };
  candQueries[0].docs.forEach((d) => addCandPatch(d, { ownerRecruiterId: null }));
  candQueries[1].docs.forEach((d) => addCandPatch(d, { sourcingRecruiterId: null }));
  candQueries[2].docs.forEach((d) => addCandPatch(d, { createdById: null }));
  candQueries[3].docs.forEach((d) => addCandPatch(d, { archivedById: null }));
  candQueries[4].docs.forEach((d) => addCandPatch(d, { userId: null }));
  candQueries[5].docs.forEach((d) => addCandPatch(d, { teamLeaderId: null }));
  candQueries[6].docs.forEach((d) => {
    const arr: string[] = Array.isArray(d.data().assignedRecruiterIds) ? d.data().assignedRecruiterIds : [];
    addCandPatch(d, { assignedRecruiterIds: arr.filter((x) => x !== safeId && x !== recCode) });
  });
  if (candQueries[7]) {
    candQueries[7].docs.forEach((d) => {
      const arr: string[] = Array.isArray(d.data().assignedRecruiterIds) ? d.data().assignedRecruiterIds : [];
      addCandPatch(d, { assignedRecruiterIds: arr.filter((x) => x !== safeId && x !== recCode) });
    });
  }

  const candEntries = Array.from(candUpdates.values());
  for (let i = 0; i < candEntries.length; i += 400) {
    const batch = db.batch();
    for (const item of candEntries.slice(i, i + 400)) {
      batch.update(item.ref, item.patch);
    }
    await batch.commit();
  }

  // 2. Nullify applications / activities / timelines / user teamLeaderId / reassign created jobs
  const [
    appSnap,
    actUserSnap,
    actRecSnap,
    tlUserSnap,
    payoutSnap,
    permSnap,
    rtSnap,
    notifSnap,
    podUsersSnap,
    createdJobsSnap,
    assignSnap,
  ] = await Promise.all([
    db.collection(FIRESTORE_COLLECTIONS.applications).where('recruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidateActivities).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidateActivities).where('recruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidateTimelines).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.payouts).where('recruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.recruiterPermissions).where('recruiterId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.refreshTokens).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.notifications).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.users).where('teamLeaderId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.jobs).where('createdById', '==', safeId).get(),
    db.collection('recruiterJobAssignments').where('recruiterId', '==', safeId).get(),
  ]);

  const nullUpdates: Array<{ ref: FirebaseFirestore.DocumentReference; patch: Record<string, any> }> = [
    ...appSnap.docs.map((d) => ({ ref: d.ref, patch: { recruiterId: null } })),
    ...actUserSnap.docs.map((d) => ({ ref: d.ref, patch: { userId: null } })),
    ...actRecSnap.docs.map((d) => ({ ref: d.ref, patch: { recruiterId: null } })),
    ...tlUserSnap.docs.map((d) => ({ ref: d.ref, patch: { userId: null } })),
    ...podUsersSnap.docs.map((d) => ({ ref: d.ref, patch: { teamLeaderId: null } })),
  ];

  if (!createdJobsSnap.empty) {
    const adminSnap = await db
      .collection(FIRESTORE_COLLECTIONS.users)
      .where('role', 'in', ['SUPER_ADMIN', 'ADMIN'])
      .limit(5)
      .get();
    const fallbackAdmin = adminSnap.docs.find((d) => d.id !== safeId);
    if (fallbackAdmin) {
      createdJobsSnap.docs.forEach((d) => nullUpdates.push({ ref: d.ref, patch: { createdById: fallbackAdmin.id } }));
    }
  }

  for (let i = 0; i < nullUpdates.length; i += 400) {
    const batch = db.batch();
    for (const item of nullUpdates.slice(i, i + 400)) {
      batch.update(item.ref, item.patch);
    }
    await batch.commit();
  }

  for (const d of permSnap.docs) {
    await deleteFirestoreModelDoc('recruiterPermission', d.id, db).catch(() => {});
  }

  await deleteRefsInBatches(
    [
      ...payoutSnap.docs.map((d) => d.ref),
      ...rtSnap.docs.map((d) => d.ref),
      ...notifSnap.docs.map((d) => d.ref),
      ...assignSnap.docs.map((d) => d.ref),
    ],
    db
  );

  await deleteFirestoreModelDoc('user', safeId, db);
  cache.del('jobs:');
  return recruiter;
}
