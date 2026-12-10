import { prepareResumePatch, type ResumeDraft } from '../services/resumeMetadata';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { cache } from '../utils/cache';
import { normalizeIndianPhone } from '../utils/phone';
import { getSubAdminAssignedScope } from '../utils/subAdminScoping';
import {
  generateCandidateCode,
  generateCandidateCodesBatch,
  generateApplicationCode,
} from '../utils/codeGenerators';
import {
  assertValidDocId,
  createFirestoreModelDoc,
  deleteFirestoreModelDoc,
  deleteRefsInBatches,
  fetchDocsByIds,
  findByUniqueField,
  invalidateFirestoreCache,
  isUuidString,
  listCollectionCached,
  runFirestoreTransaction,
  toDateOrNull,
  updateFirestoreModelDoc,
} from './firestoreCoreRepository';
import { resolveOrCreateFirestoreClientId } from './firestoreJobClientRepository';

const pickUserBasic = (u: Record<string, any> | undefined | null) =>
  u
    ? {
        id: String(u.id),
        recruiterId: u.recruiterId ?? null,
        fullName: u.fullName ?? null,
        email: u.email ?? null,
        role: u.role ?? null,
        recruiterType: u.recruiterType ?? null,
        teamLeaderId: u.teamLeaderId ?? null,
      }
    : null;

export async function findFirestoreCandidateBasicByIdentifier(
  identifier: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const clean = String(identifier || '').trim();
  if (!clean) return null;

  if (isUuidString(clean)) {
    const snap = await db.collection(FIRESTORE_COLLECTIONS.candidates).doc(clean).get();
    if (snap.exists) {
      return { id: snap.id, ...snap.data() };
    }
  }

  const byLock = await findByUniqueField<Record<string, any>>(
    'candidate',
    'candidateCode',
    clean,
    db
  );
  if (byLock) return byLock;

  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.candidates)
    .where('candidateCode', '==', clean)
    .limit(1)
    .get();
  if (!snap.empty) {
    return { id: snap.docs[0].id, ...snap.docs[0].data() };
  }

  return null;
}

export async function hydrateFirestoreCandidate(
  candidate: Record<string, any>,
  options?: {
    includeApplications?: boolean;
    includeTimelines?: boolean;
    includeActivities?: boolean;
    includeAssessments?: boolean;
    includeJobClient?: boolean;
    timelinesLimit?: number;
    activitiesLimit?: number;
  }
): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30,
    db
  );
  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));

  const includeApps = options?.includeApplications !== false;
  const includeTimelines = Boolean(options?.includeTimelines);
  const includeActivities = Boolean(options?.includeActivities);
  const includeAssessments = Boolean(options?.includeAssessments);

  const [appsSnap, timelinesSnap, activitiesSnap, attemptsSnap, allJobs, allClients, allAssessments] =
    await Promise.all([
      includeApps
        ? db
            .collection(FIRESTORE_COLLECTIONS.applications)
            .where('candidateId', '==', candidate.id)
            .get()
        : Promise.resolve(null),
      includeTimelines
        ? db
            .collection(FIRESTORE_COLLECTIONS.candidateTimelines)
            .where('candidateId', '==', candidate.id)
            .get()
        : Promise.resolve(null),
      includeActivities
        ? db
            .collection(FIRESTORE_COLLECTIONS.candidateActivities)
            .where('candidateId', '==', candidate.id)
            .get()
        : Promise.resolve(null),
      includeAssessments
        ? db
            .collection(FIRESTORE_COLLECTIONS.assessmentAttempts)
            .where('candidateId', '==', candidate.id)
            .get()
        : Promise.resolve(null),
      includeApps || includeActivities
        ? listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db)
        : Promise.resolve([]),
      options?.includeJobClient
        ? listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 30, db)
        : Promise.resolve([]),
      includeAssessments
        ? listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.assessments, 30, db)
        : Promise.resolve([]),
    ]);

  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));
  const clientMap = new Map(allClients.map((c) => [String(c.id), c]));
  const assessmentMap = new Map(allAssessments.map((a) => [String(a.id), a]));

  let applications: Record<string, any>[] = [];
  if (appsSnap) {
    const rawApps = appsSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
      .sort((a, b) => {
        const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
        const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
        return tb - ta;
      });

    const appIds = rawApps.map((a) => String(a.id));
    const interviewByApp = new Map<string, Record<string, any>[]>();
    for (let i = 0; i < appIds.length; i += 30) {
      const chunk = appIds.slice(i, i + 30);
      const intSnap = await db
        .collection(FIRESTORE_COLLECTIONS.interviews)
        .where('applicationId', 'in', chunk)
        .get();
      intSnap.docs.forEach((d) => {
        const item = { id: d.id, ...d.data() } as Record<string, any>;
        const list = interviewByApp.get(String(item.applicationId)) || [];
        list.push(item);
        interviewByApp.set(String(item.applicationId), list);
      });
    }

    applications = rawApps.map((app) => {
      const job = app.jobId ? jobMap.get(String(app.jobId)) : null;
      const client =
        job && job.clientId && options?.includeJobClient
          ? clientMap.get(String(job.clientId))
          : null;
      const rec = app.recruiterId ? userMap.get(String(app.recruiterId)) : null;
      const tl = app.teamLeaderId ? userMap.get(String(app.teamLeaderId)) : null;
      return {
        ...app,
        job: job
          ? {
              id: job.id,
              title: job.title,
              jobCode: job.jobCode,
              department: job.department,
              location: job.location,
              workMode: job.workMode,
              employmentType: job.employmentType,
              hiringProcess: job.hiringProcess ?? null,
              ...(options?.includeJobClient
                ? {
                    client: client
                      ? { id: client.id, companyName: client.companyName }
                      : null,
                  }
                : {}),
            }
          : null,
        recruiter: rec
          ? {
              id: rec.id,
              recruiterId: rec.recruiterId ?? null,
              fullName: rec.fullName,
              email: rec.email,
              recruiterType: rec.recruiterType ?? null,
            }
          : null,
        teamLeader: tl
          ? {
              id: tl.id,
              fullName: tl.fullName,
              email: tl.email,
            }
          : null,
        interviews: interviewByApp.get(String(app.id)) || [],
      };
    });
  }

  let timelines: Record<string, any>[] = [];
  if (timelinesSnap) {
    timelines = timelinesSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
      .sort((a, b) => {
        const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
        const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
        return tb - ta;
      });
    if (options?.timelinesLimit) {
      timelines = timelines.slice(0, options.timelinesLimit);
    }
  }

  let activities: Record<string, any>[] = [];
  if (activitiesSnap) {
    activities = activitiesSnap.docs
      .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
      .sort((a, b) => {
        const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
        const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
        return tb - ta;
      });
    if (options?.activitiesLimit) {
      activities = activities.slice(0, options.activitiesLimit);
    }
    activities = activities.map((act) => {
      const rec = act.recruiterId ? userMap.get(String(act.recruiterId)) : null;
      const usr = act.userId ? userMap.get(String(act.userId)) : null;
      const job = act.jobId ? jobMap.get(String(act.jobId)) : null;
      return {
        ...act,
        recruiter: rec
          ? {
              id: rec.id,
              recruiterId: rec.recruiterId ?? null,
              fullName: rec.fullName,
              recruiterType: rec.recruiterType ?? null,
            }
          : null,
        user: usr
          ? {
              id: usr.id,
              fullName: usr.fullName,
              role: usr.role,
            }
          : null,
        job: job
          ? {
              id: job.id,
              title: job.title,
              jobCode: job.jobCode,
            }
          : null,
      };
    });
  }

  let assessmentAttempts: Record<string, any>[] = [];
  if (attemptsSnap) {
    assessmentAttempts = attemptsSnap.docs.map((d) => {
      const att = { id: d.id, ...d.data() } as Record<string, any>;
      const ass = att.assessmentId ? assessmentMap.get(String(att.assessmentId)) : null;
      return {
        ...att,
        assessment: ass ? { title: ass.title, category: ass.category } : null,
      };
    });
  }

  return {
    ...candidate,
    sourcingRecruiter: candidate.sourcingRecruiterId
      ? pickUserBasic(userMap.get(String(candidate.sourcingRecruiterId)))
      : null,
    teamLeader: candidate.teamLeaderId
      ? pickUserBasic(userMap.get(String(candidate.teamLeaderId)))
      : null,
    ownerRecruiter: candidate.ownerRecruiterId
      ? pickUserBasic(userMap.get(String(candidate.ownerRecruiterId)))
      : null,
    createdBy: candidate.createdById
      ? pickUserBasic(userMap.get(String(candidate.createdById)))
      : null,
    archivedBy: candidate.archivedById
      ? pickUserBasic(userMap.get(String(candidate.archivedById)))
      : null,
    applications,
    ...(includeTimelines ? { timelines } : {}),
    ...(includeActivities ? { activities } : {}),
    ...(includeAssessments ? { assessmentAttempts } : {}),
    _count: {
      applications: applications.length,
      assessmentAttempts: assessmentAttempts.length,
      activities: activitiesSnap ? activitiesSnap.size : 0,
      timelines: timelinesSnap ? timelinesSnap.size : 0,
    },
  };
}

export async function canUserAccessFirestoreCandidate(
  req: Request,
  candidateIdentifier: string,
  loadedCandidate?: Record<string, any>
): Promise<boolean> {
  const user = req.user;
  if (!user) return false;
  if (user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') return true;

  const candidate = loadedCandidate || await findFirestoreCandidateBasicByIdentifier(candidateIdentifier);
  if (!candidate) return false;
  if ((user.role === 'RECRUITER' || user.role === 'FREELANCE_RECRUITER') &&
    (candidate.ownerRecruiterId === user.userId ||
      candidate.sourcingRecruiterId === user.userId ||
      candidate.createdById === user.userId ||
      (Array.isArray(candidate.assignedRecruiterIds) && candidate.assignedRecruiterIds.includes(user.userId)))) {
    return true;
  }

  const db = requireFirestoreDb();
  const [allUsers, appsSnap] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('candidateId', '==', candidate.id)
      .get(),
  ]);
  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const apps = appsSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);

  if (user.role === 'SUB_ADMIN') {
    const scope = await getSubAdminAssignedScope(user.userId);
    const scopeIds = new Set(scope.allIdentifierStrings);
    const matchesOwner =
      scopeIds.has(String(candidate.sourcingRecruiterId || '')) ||
      scopeIds.has(String(candidate.ownerRecruiterId || '')) ||
      scopeIds.has(String(candidate.createdById || '')) ||
      scopeIds.has(String(candidate.teamLeaderId || '')) ||
      apps.some((a) => scopeIds.has(String(a.recruiterId || '')));
    if (matchesOwner) return true;
    const assignedIds = Array.isArray(candidate.assignedRecruiterIds)
      ? candidate.assignedRecruiterIds.map(String)
      : [];
    return assignedIds.some((id) => scopeIds.has(id));
  }

  if (user.role === 'TEAM_LEADER') {
    const podUsers = allUsers.filter((u) => u.teamLeaderId === user.userId);
    const podIdSet = new Set<string>([user.userId]);
    podUsers.forEach((u) => {
      if (u.id) podIdSet.add(String(u.id));
      if (u.recruiterId) podIdSet.add(String(u.recruiterId));
    });

    const sourcing = candidate.sourcingRecruiterId
      ? userMap.get(String(candidate.sourcingRecruiterId))
      : null;
    const owner = candidate.ownerRecruiterId
      ? userMap.get(String(candidate.ownerRecruiterId))
      : null;

    if (
      candidate.teamLeaderId === user.userId ||
      sourcing?.teamLeaderId === user.userId ||
      owner?.teamLeaderId === user.userId ||
      podIdSet.has(String(candidate.sourcingRecruiterId || '')) ||
      podIdSet.has(String(candidate.ownerRecruiterId || '')) ||
      podIdSet.has(String(candidate.createdById || ''))
    ) {
      return true;
    }

    if (
      apps.some(
        (a) =>
          a.teamLeaderId === user.userId ||
          podIdSet.has(String(a.recruiterId || ''))
      )
    ) {
      return true;
    }

    const assignedIds = Array.isArray(candidate.assignedRecruiterIds)
      ? candidate.assignedRecruiterIds.map(String)
      : [];
    return assignedIds.some((id) => podIdSet.has(id));
  }

  if (user.role === 'RECRUITER' || user.role === 'FREELANCE_RECRUITER') {
    const currentU = userMap.get(user.userId);
    const rIds = new Set<string>([user.userId]);
    if (currentU?.recruiterId) rIds.add(String(currentU.recruiterId));

    const assignedIds = Array.isArray(candidate.assignedRecruiterIds)
      ? candidate.assignedRecruiterIds.map(String)
      : [];
    const tags = Array.isArray(candidate.tags) ? candidate.tags.map(String) : [];

    for (const rId of rIds) {
      if (
        candidate.sourcingRecruiterId === rId ||
        candidate.ownerRecruiterId === rId ||
        candidate.createdById === rId ||
        assignedIds.includes(rId) ||
        tags.includes(`assignedRecruiter:${rId}`) ||
        apps.some((a) => a.recruiterId === rId)
      ) {
        return true;
      }
    }
    return false;
  }

  return false;
}

export async function listFirestoreUsersByIdsOrRecruiterIds(
  idSet: Set<string>
): Promise<Record<string, any>[]> {
  if (idSet.size === 0) return [];
  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30
  );
  return allUsers.filter(
    (u) => idSet.has(String(u.id)) || (u.recruiterId && idSet.has(String(u.recruiterId)))
  );
}

const SELECTED_STATUSES_SET = new Set([
  'Selected',
  'Joined',
  'SELECTED',
  'JOINED',
  'selected',
  'joined',
  'Selected (Not Joined Yet)',
  'Joining Pending',
  'Joining Scheduled',
]);

async function listCandidatesByArchivedFlagCached(
  isArchived: boolean
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const cacheKey = `fs:${FIRESTORE_COLLECTIONS.candidates}:archived:${isArchived ? '1' : '0'}`;
  const cached = cache.get(cacheKey) as Record<string, any>[] | undefined;
  if (cached) return cached;

  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.candidates)
    .where('isArchived', '==', isArchived)
    .get();
  const rows = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);
  cache.set(cacheKey, rows, 15);
  return rows;
}

export async function listFirestoreCandidatesDirectory(params: {
  query: Record<string, any>;
  user?: { userId: string; role: string };
  pageNum: number;
  limitNum: number;
  parseDate: (val: unknown) => Date | null | undefined;
}): Promise<{
  candidates: Record<string, any>[];
  statusCounts: Record<string, number>;
  total: number;
}> {
  const db = requireFirestoreDb();
  const q = params.query;
  const isArchivedRequested =
    String(q.archived).toLowerCase() === 'true' || String(q.archived) === '1';
  const isSelectedBucketRequested =
    String(q.selectedBucket).toLowerCase() === 'true';

  const [baseCandidates, allUsers, allJobs] = await Promise.all([
    listCandidatesByArchivedFlagCached(isArchivedRequested),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
  ]);

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));

  // Only load applications/activities if a filter explicitly requires them
  const needsAppsForFilter =
    Boolean(q.jobId || q.workMode || q.employmentType || q.recruiterId) ||
    params.user?.role === 'RECRUITER' ||
    params.user?.role === 'FREELANCE_RECRUITER';

  let appsByCandidateId = new Map<string, Record<string, any>[]>();
  if (needsAppsForFilter) {
    const appDocs = await listCollectionCached<Record<string, any>>(
      FIRESTORE_COLLECTIONS.applications,
      15,
      db
    );
    appDocs.forEach((a) => {
      const cid = String(a.candidateId || '');
      if (!cid) return;
      const list = appsByCandidateId.get(cid) || [];
      list.push(a);
      appsByCandidateId.set(cid, list);
    });
  }

  let walkInActionCandidates = new Set<string>();
  if (q.walkInStatus) {
    const requestedStatus = String(q.walkInStatus).toUpperCase();
    const actionMap: Record<string, string> = {
      SCHEDULED: 'WALK_IN_SCHEDULED',
      ATTENDED: 'WALK_IN_ATTENDED',
      NO_SHOW: 'WALK_IN_NO_SHOW',
    };
    const action = actionMap[requestedStatus];
    if (action) {
      const actSnap = await db
        .collection(FIRESTORE_COLLECTIONS.candidateActivities)
        .where('action', '==', action)
        .select('candidateId')
        .get();
      actSnap.docs.forEach((d) => {
        const cid = d.data().candidateId;
        if (cid) walkInActionCandidates.add(String(cid));
      });
    }
  }

  const fromDate = params.parseDate(q.dateFrom);
  const toDate = params.parseDate(q.dateTo);
  if (toDate) toDate.setHours(23, 59, 59, 999);

  const archFrom = params.parseDate(q.archivedFrom);
  const archTo = params.parseDate(q.archivedTo);
  if (archTo) archTo.setHours(23, 59, 59, 999);

  const wiFrom = params.parseDate(q.walkInDateFrom);
  const wiTo = params.parseDate(q.walkInDateTo);
  if (wiTo) wiTo.setHours(23, 59, 59, 999);

  const fuFrom = params.parseDate(q.followUpDateFrom);
  const fuTo = params.parseDate(q.followUpDateTo);
  if (fuTo) fuTo.setHours(23, 59, 59, 999);

  const dojFrom = params.parseDate(q.joiningDateFrom);
  const dojTo = params.parseDate(q.joiningDateTo);
  if (dojTo) dojTo.setHours(23, 59, 59, 999);

  const inDateRange = (
    val: unknown,
    start: Date | null | undefined,
    end: Date | null | undefined
  ) => {
    if (!start && !end) return true;
    const d = toDateOrNull(val);
    if (!d) return false;
    if (start && d.getTime() < start.getTime()) return false;
    if (end && d.getTime() > end.getTime()) return false;
    return true;
  };

  let subAdminScope: Awaited<ReturnType<typeof getSubAdminAssignedScope>> | null = null;
  if (params.user?.role === 'SUB_ADMIN' && params.user.userId) {
    subAdminScope = await getSubAdminAssignedScope(params.user.userId);
  }

  const currentUser = params.user?.userId ? userMap.get(params.user.userId) : null;
  const recruiterUserIds = Array.from(
    new Set(
      [
        params.user?.userId,
        currentUser?.recruiterId,
        currentUser?.email ? String(currentUser.email).toLowerCase() : null,
      ].filter(Boolean) as string[]
    )
  );

  let targetRecIds: string[] = [];
  let targetRecUser: Record<string, any> | undefined;
  if (q.recruiterId && String(q.recruiterId).trim().toUpperCase() !== 'UNASSIGNED') {
    const recIdStr = String(q.recruiterId).trim();
    targetRecUser = allUsers.find((u) => u.id === recIdStr || u.recruiterId === recIdStr);
    targetRecIds = Array.from(
      new Set([recIdStr, targetRecUser?.id, targetRecUser?.recruiterId].filter(Boolean) as string[])
    );
  }

  // Filter WITHOUT status first so we can compute accurate statusCounts
  const matchesNonStatusFilters = (c: Record<string, any>): boolean => {
    if (isArchivedRequested) {
      if (!inDateRange(c.archivedAt, archFrom, archTo)) return false;
      if (q.previousStatus && q.previousStatus !== 'ALL') {
        if (c.previousStatus !== String(q.previousStatus)) return false;
      }
    } else if (isSelectedBucketRequested) {
      if (
        !SELECTED_STATUSES_SET.has(String(c.status || '')) &&
        !c.actualJoiningStatus &&
        !c.selectionDate
      ) {
        return false;
      }
    }

    if (q.operationalStatus && q.operationalStatus !== 'ALL') {
      const opList = String(q.operationalStatus)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const eff = c.operationalStatus ?? c.status;
      if (!opList.includes(String(eff))) return false;
    }

    if (q.pipelineStage && q.pipelineStage !== 'ALL') {
      const psStr = String(q.pipelineStage).trim();
      if (psStr.toUpperCase() === 'UNMAPPED') {
        if (c.pipelineStage != null) return false;
      } else {
        const stages = psStr.split(',').map((s) => s.trim()).filter(Boolean);
        if (!stages.includes(String(c.pipelineStage || ''))) return false;
      }
    }

    if (q.assignmentStatus && q.assignmentStatus !== 'ALL') {
      const asStr = String(q.assignmentStatus).trim().toUpperCase();
      const hasAssigned =
        Boolean(c.ownerRecruiterId) ||
        Boolean(c.sourcingRecruiterId) ||
        (Array.isArray(c.assignedRecruiterIds) && c.assignedRecruiterIds.length > 0);
      if (asStr === 'UNASSIGNED' && hasAssigned) return false;
      if (asStr === 'ASSIGNED' && !hasAssigned) return false;
    }

    if (q.location) {
      const loc = String(c.location || '').toLowerCase();
      if (!loc.includes(String(q.location).toLowerCase())) return false;
    }
    if (q.skill) {
      if (!Array.isArray(c.skills) || !c.skills.includes(String(q.skill))) return false;
    }
    if (q.language) {
      if (!Array.isArray(c.languages) || !c.languages.includes(String(q.language))) return false;
    }
    if (q.source) {
      const src = String(c.source || '').toLowerCase();
      if (!src.includes(String(q.source).toLowerCase())) return false;
    }
    if (q.ownerRecruiterId && c.ownerRecruiterId !== String(q.ownerRecruiterId)) return false;
    if (q.sourcingRecruiterId && c.sourcingRecruiterId !== String(q.sourcingRecruiterId)) return false;
    if (q.teamLeaderId && c.teamLeaderId !== String(q.teamLeaderId)) return false;
    if (q.createdById && c.createdById !== String(q.createdById)) return false;
    if (q.nextActionType && c.nextActionType !== String(q.nextActionType)) return false;

    if (q.followUpCategory) {
      const nextAct = toDateOrNull(c.nextActionDate);
      if (!nextAct) return false;
      const now = new Date();
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      const upcomingEnd = new Date(now.getTime() + 72 * 60 * 60 * 1000);
      if (q.followUpCategory === 'overdue' && nextAct >= startOfToday) return false;
      if (q.followUpCategory === 'due_today' && (nextAct < startOfToday || nextAct > endOfToday)) return false;
      if (q.followUpCategory === 'upcoming' && (nextAct <= endOfToday || nextAct > upcomingEnd)) return false;
    }

    // RBAC
    const candApps = appsByCandidateId.get(String(c.id)) || [];
    const candSourcing = c.sourcingRecruiterId ? userMap.get(String(c.sourcingRecruiterId)) : null;
    const candOwner = c.ownerRecruiterId ? userMap.get(String(c.ownerRecruiterId)) : null;
    const candCreator = c.createdById ? userMap.get(String(c.createdById)) : null;
    const assignedIds = Array.isArray(c.assignedRecruiterIds) ? c.assignedRecruiterIds.map(String) : [];
    const tags = Array.isArray(c.tags) ? c.tags.map(String) : [];

    if (params.user?.role === 'RECRUITER' || params.user?.role === 'FREELANCE_RECRUITER') {
      const recNameLower = currentUser?.fullName ? String(currentUser.fullName).toLowerCase() : '';
      const matched =
        recruiterUserIds.some(
          (rId) =>
            c.sourcingRecruiterId === rId ||
            c.ownerRecruiterId === rId ||
            c.createdById === rId ||
            assignedIds.includes(rId) ||
            tags.includes(`assignedRecruiter:${rId}`) ||
            candApps.some((a) => a.recruiterId === rId)
        ) ||
        (Boolean(recNameLower) &&
          (String(candSourcing?.fullName || '').toLowerCase().includes(recNameLower) ||
            String(candOwner?.fullName || '').toLowerCase().includes(recNameLower) ||
            String(candCreator?.fullName || '').toLowerCase().includes(recNameLower) ||
            candApps.some((a) => {
              const ar = a.recruiterId ? userMap.get(String(a.recruiterId)) : null;
              return String(ar?.fullName || '').toLowerCase().includes(recNameLower);
            })));
      if (!matched) return false;
    } else if (params.user?.role === 'TEAM_LEADER') {
      const uid = params.user.userId;
      const matched =
        c.teamLeaderId === uid ||
        candSourcing?.teamLeaderId === uid ||
        c.sourcingRecruiterId === uid ||
        c.ownerRecruiterId === uid;
      if (!matched) return false;
    } else if (params.user?.role === 'SUB_ADMIN' && subAdminScope) {
      const scopeSet = new Set(subAdminScope.allIdentifierStrings);
      const matched =
        scopeSet.has(String(c.sourcingRecruiterId || '')) ||
        scopeSet.has(String(c.ownerRecruiterId || '')) ||
        scopeSet.has(String(c.teamLeaderId || '')) ||
        assignedIds.some((id) => scopeSet.has(id));
      if (!matched) return false;
    }

    if (q.recruiterId) {
      const recIdStr = String(q.recruiterId).trim();
      if (recIdStr.toUpperCase() === 'UNASSIGNED') {
        if (c.ownerRecruiterId || c.sourcingRecruiterId || assignedIds.length > 0) return false;
      } else {
        const targetNameLower = targetRecUser?.fullName
          ? String(targetRecUser.fullName).toLowerCase()
          : '';
        const matched =
          targetRecIds.some(
            (rId) =>
              c.ownerRecruiterId === rId ||
              c.sourcingRecruiterId === rId ||
              c.createdById === rId ||
              assignedIds.includes(rId) ||
              tags.includes(`assignedRecruiter:${rId}`) ||
              candApps.some((a) => a.recruiterId === rId)
          ) ||
          (Boolean(targetNameLower) &&
            (String(candSourcing?.fullName || '').toLowerCase().includes(targetNameLower) ||
              String(candOwner?.fullName || '').toLowerCase().includes(targetNameLower) ||
              String(candCreator?.fullName || '').toLowerCase().includes(targetNameLower) ||
              candApps.some((a) => {
                const ar = a.recruiterId ? userMap.get(String(a.recruiterId)) : null;
                return String(ar?.fullName || '').toLowerCase().includes(targetNameLower);
              })));
        if (!matched) return false;
      }
    }

    if (q.jobId || q.workMode || q.employmentType) {
      const matchedApp = candApps.some((a) => {
        if (q.jobId && a.jobId !== String(q.jobId)) return false;
        const job = a.jobId ? jobMap.get(String(a.jobId)) : null;
        if (q.workMode && job?.workMode !== q.workMode) return false;
        if (q.employmentType && job?.employmentType !== q.employmentType) return false;
        return true;
      });
      if (!matchedApp) return false;
    }

    if (String(q.walkInOnly).toLowerCase() === 'true') {
      const isWi =
        Boolean(c.walkInStatus) ||
        Boolean(c.walkInDate) ||
        Boolean(c.walkInTime) ||
        Boolean(c.walkInConfirmationStatus) ||
        Boolean(c.walkInSessionId) ||
        Boolean(c.venueName) ||
        c.isWalkIn === true;
      if (!isWi) return false;
    }

    if (q.walkInStatus) {
      const requestedStatus = String(q.walkInStatus).toUpperCase();
      if (
        String(c.walkInStatus || '').toUpperCase() !== requestedStatus &&
        !walkInActionCandidates.has(String(c.id))
      ) {
        return false;
      }
    }

    if (!inDateRange(c.walkInDate, wiFrom, wiTo)) return false;
    if (!inDateRange(c.followUpAt, fuFrom, fuTo)) return false;
    if (String(q.followUpPending).toLowerCase() === 'true') {
      if (!c.followUpAt || c.followUpCompletedAt) return false;
    }
    if (!inDateRange(c.dateOfJoin, dojFrom, dojTo)) return false;
    if (!inDateRange(c.createdAt, fromDate, toDate)) return false;

    if (q.search) {
      const term = String(q.search).trim().toLowerCase();
      const phoneDigits = term.replace(/\D/g, '');
      const textFields = [
        c.candidateCode,
        c.name,
        c.fullName,
        c.email,
        c.phone,
        c.currentCompany,
        c.currentDesignation,
      ]
        .filter(Boolean)
        .map((v) => String(v).toLowerCase());
      let hit = textFields.some((f) => f.includes(term));
      if (!hit && phoneDigits.length >= 4) {
        const rawPhone = String(c.phone || '');
        hit =
          rawPhone.includes(phoneDigits) ||
          (phoneDigits.length >= 10 && rawPhone.includes(phoneDigits.slice(-10)));
      }
      if (!hit) return false;
    }

    return true;
  };

  const preStatusFiltered = baseCandidates.filter(matchesNonStatusFilters);

  const statusCounts: Record<string, number> = {};
  for (const c of preStatusFiltered) {
    const key = String(c.status || 'Unknown');
    statusCounts[key] = (statusCounts[key] || 0) + 1;
  }

  let finalFiltered = preStatusFiltered;
  if (!isArchivedRequested && !isSelectedBucketRequested && q.status && q.status !== 'ALL') {
    const statuses = String(q.status)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    finalFiltered = preStatusFiltered.filter((c) => statuses.includes(String(c.status || '')));
  }

  const sortBy = String(q.sortBy || '');
  finalFiltered.sort((a, b) => {
    if (isArchivedRequested) {
      if (sortBy === 'archived_asc') {
        return (
          (toDateOrNull(a.archivedAt)?.getTime() ?? 0) -
          (toDateOrNull(b.archivedAt)?.getTime() ?? 0)
        );
      }
      if (sortBy === 'name_asc') {
        return String(a.fullName || '').localeCompare(String(b.fullName || ''));
      }
      if (sortBy === 'name_desc') {
        return String(b.fullName || '').localeCompare(String(a.fullName || ''));
      }
      return (
        (toDateOrNull(b.archivedAt)?.getTime() ?? 0) -
        (toDateOrNull(a.archivedAt)?.getTime() ?? 0)
      );
    }

    if (sortBy === 'name_asc') {
      return String(a.fullName || '').localeCompare(String(b.fullName || ''));
    }
    if (sortBy === 'name_desc') {
      return String(b.fullName || '').localeCompare(String(a.fullName || ''));
    }
    if (sortBy === 'created_asc') {
      return (
        (toDateOrNull(a.createdAt)?.getTime() ?? 0) -
        (toDateOrNull(b.createdAt)?.getTime() ?? 0)
      );
    }
    return (
      (toDateOrNull(b.createdAt)?.getTime() ?? 0) -
      (toDateOrNull(a.createdAt)?.getTime() ?? 0)
    );
  });

  const total = finalFiltered.length;
  const skip = (params.pageNum - 1) * params.limitNum;
  const pageSlice = finalFiltered.slice(skip, skip + params.limitNum);

  const hydratedPage = await Promise.all(
    pageSlice.map((cand) =>
      hydrateFirestoreCandidate(cand, {
        includeApplications: true,
        includeTimelines: true,
        includeActivities: true,
        timelinesLimit: 20,
        activitiesLimit: 25,
      })
    )
  );

  return { candidates: hydratedPage, statusCounts, total };
}

export async function findFirestoreJobByIdOrCode(
  identifier: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const clean = String(identifier || '').trim();
  if (!clean) return null;

  if (isUuidString(clean)) {
    const snap = await db.collection(FIRESTORE_COLLECTIONS.jobs).doc(clean).get();
    if (snap.exists) return { id: snap.id, ...snap.data() };
  }

  const allJobs = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.jobs,
    30,
    db
  );
  return allJobs.find((j) => j.id === clean || j.jobCode === clean) || null;
}

export async function createFirestoreCandidateAtomic(params: {
  candidatePayload: Record<string, any>;
  resumeDraft?: ResumeDraft | null;
  targetJob: { id: string; jobCode: string; title: string } | null;
  actorUserId: string | null;
  actorEmail?: string;
  actorRole?: string;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const candidateCode = await generateCandidateCode();
  const appCode = params.targetJob ? await generateApplicationCode() : null;
  const appId = appCode ? randomUUID() : null;
  const resume = params.resumeDraft && appId ? { ...params.resumeDraft, applicationId: appId } : params.resumeDraft;
  const candidateId = randomUUID();
  const nowIso = new Date().toISOString();

  const created = await runFirestoreTransaction(async (tx) => {
    const cand = await createFirestoreModelDoc<Record<string, any>>(
      'candidate',
      {
        id: candidateId,
        candidateCode,
        isArchived: false,
        ...params.candidatePayload,
        ...(resume ? prepareResumePatch({ id: candidateId, candidateCode }, resume, true) : {}),
      },
      { db, tx }
    );

    if (params.targetJob && appCode && appId) {
      await createFirestoreModelDoc(
        'application',
        {
          id: appId,
          applicationCode: appCode,
          jobId: params.targetJob.id,
          candidateId,
          recruiterId:
            params.candidatePayload.ownerRecruiterId ||
            params.candidatePayload.sourcingRecruiterId ||
            null,
          teamLeaderId: params.candidatePayload.teamLeaderId || null,
          status: 'Submitted',
          stage: 'APPLIED',
          reviewStatus: 'PENDING_TL_REVIEW',
          appliedDate: nowIso,
          appliedAt: nowIso,
          timeline: [
            {
              stage: 'Submitted',
              timestamp: nowIso,
              action: `Candidate added directly for job ${params.targetJob.title} (${params.targetJob.jobCode})`,
            },
          ],
        },
        { db, tx }
      );
    }

    await createFirestoreModelDoc(
      'candidateTimeline',
      {
        id: randomUUID(),
        candidateId,
        userId: params.actorUserId,
        userName: params.actorEmail || null,
        userRole: params.actorRole || null,
        action: 'Candidate Created',
        newStatus: cand.status,
        remarks: `Candidate profile created (${candidateCode}) by ${params.actorEmail || 'User'}`,
      },
      { db, tx }
    );

    if (cand.walkInDate || cand.walkInResponse || cand.followUpAt) {
      await createFirestoreModelDoc(
        'candidateActivity',
        {
          id: randomUUID(),
          candidateId,
          userId: params.actorUserId,
          recruiterId: params.candidatePayload.ownerRecruiterId || null,
          action: 'WALK_IN_SCHEDULED',
          metadata: {
            walkInStatus: cand.walkInStatus ?? null,
            walkInResponse: cand.walkInResponse ?? null,
            walkInDate: cand.walkInDate ?? null,
            walkInTime: cand.walkInTime ?? null,
            followUpAt: cand.followUpAt ?? null,
          },
        },
        { db, tx }
      );
    }

    return cand;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  return created;
}

export async function assignFirestoreCandidateAtomic(params: {
  existing: Record<string, any>;
  recruiterIdToStore: string | null;
  newAssignedRecruiterIds: string[];
  newTags: string[];
  actorUserId: string | null;
  actionType: string;
  detailsDescription: string;
  previousRecruiterName: string;
  assignedRecruiterName: string;
  isReassign: boolean;
  ipAddress: string | null;
  userAgent: string | null;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const candId = String(params.existing.id);

  const updated = await runFirestoreTransaction(async (tx) => {
    const saved = await updateFirestoreModelDoc<Record<string, any>>(
      'candidate',
      candId,
      {
        ownerRecruiterId: params.recruiterIdToStore,
        assignedRecruiterIds: params.newAssignedRecruiterIds,
        tags: params.newTags,
      },
      {
        db,
        tx,
        skipUniqueFields: ['email', 'phone', 'candidateCode'],
      }
    );

    await createFirestoreModelDoc(
      'candidateActivity',
      {
        id: randomUUID(),
        candidateId: candId,
        userId: params.actorUserId,
        recruiterId: params.recruiterIdToStore,
        action: 'OWNER_ASSIGNED',
        metadata: {
          candidateName: params.existing.fullName || params.existing.name || 'Candidate',
          candidateCode: params.existing.candidateCode || candId,
          previousOwnerRecruiterId: params.existing.ownerRecruiterId ?? null,
          previousOwnerRecruiterName: params.previousRecruiterName,
          newOwnerRecruiterId: params.recruiterIdToStore,
          newOwnerRecruiterName: params.assignedRecruiterName,
          isReassign: params.isReassign,
          description: params.detailsDescription,
        },
      },
      { db, tx }
    );

    if (params.recruiterIdToStore) {
      const jobTitle =
        params.existing.applications?.[0]?.job?.title ||
        params.existing.currentDesignation ||
        'Job Opening';
      await createFirestoreModelDoc(
        'notification',
        {
          id: randomUUID(),
          userId: params.recruiterIdToStore,
          title: params.isReassign ? 'Candidate Reassigned' : 'Candidate Assigned',
          message: `A candidate has been ${params.isReassign ? 'reassigned' : 'assigned'} to you. ${params.existing.fullName || params.existing.name || 'Candidate'} - ${jobTitle}`,
          type: 'CANDIDATE_ASSIGNED',
          link: `/candidates/${candId}`,
        },
        { db, tx }
      );
    }

    await createFirestoreModelDoc(
      'auditLog',
      {
        id: randomUUID(),
        userId: params.actorUserId,
        action: params.actionType,
        module: 'CANDIDATES',
        entity: 'Candidate',
        entityId: candId,
        oldValue: {
          ownerRecruiterId: params.existing.ownerRecruiterId ?? null,
          assignedRecruiterName: params.previousRecruiterName,
          candidateName: params.existing.fullName || params.existing.name || 'Candidate',
          candidateCode: params.existing.candidateCode || candId,
          candidateId: candId,
          isReassign: params.isReassign,
        },
        newValue: {
          ownerRecruiterId: params.recruiterIdToStore,
          assignedRecruiterName: params.assignedRecruiterName,
          candidateName: params.existing.fullName || params.existing.name || 'Candidate',
          candidateCode: params.existing.candidateCode || candId,
          candidateId: candId,
          isReassign: params.isReassign,
          details: params.detailsDescription,
        },
        ipAddress: params.ipAddress,
        userAgent: params.userAgent,
      },
      { db, tx }
    );

    return saved;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30,
    db
  );
  const owner = updated.ownerRecruiterId
    ? allUsers.find((u) => u.id === updated.ownerRecruiterId)
    : null;
  return {
    ...updated,
    ownerRecruiter: owner
      ? {
          id: owner.id,
          recruiterId: owner.recruiterId ?? null,
          fullName: owner.fullName,
          email: owner.email,
          recruiterType: owner.recruiterType ?? null,
        }
      : null,
  };
}

export async function addFirestoreCandidateActivity(params: {
  candidateId: string;
  userId: string | null;
  recruiterId: string | null;
  applicationId?: string;
  jobId?: string;
  action: string;
  notes?: string;
  metadata?: any;
  nextCandidateStatus?: string;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const created = await createFirestoreModelDoc<Record<string, any>>('candidateActivity', {
    id: randomUUID(),
    candidateId: params.candidateId,
    userId: params.userId,
    recruiterId: params.recruiterId,
    applicationId: params.applicationId ?? null,
    jobId: params.jobId ?? null,
    action: params.action,
    notes: params.notes ?? null,
    metadata: params.metadata ?? null,
  });

  if (params.nextCandidateStatus) {
    await updateFirestoreModelDoc(
      'candidate',
      params.candidateId,
      { status: params.nextCandidateStatus },
      { db, skipUniqueFields: ['email', 'phone', 'candidateCode'] }
    );
    invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  }

  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30,
    db
  );
  const rec = created.recruiterId
    ? allUsers.find((u) => u.id === created.recruiterId)
    : null;
  return {
    ...created,
    recruiter: rec
      ? {
          id: rec.id,
          recruiterId: rec.recruiterId ?? null,
          fullName: rec.fullName,
          recruiterType: rec.recruiterType ?? null,
        }
      : null,
  };
}

export async function getFirestoreCandidateActivities(
  candidateId: string
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const [actSnap, allUsers, allJobs] = await Promise.all([
    db
      .collection(FIRESTORE_COLLECTIONS.candidateActivities)
      .where('candidateId', '==', candidateId)
      .get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
  ]);
  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));

  return actSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 200)
    .map((act) => {
      const rec = act.recruiterId ? userMap.get(String(act.recruiterId)) : null;
      const usr = act.userId ? userMap.get(String(act.userId)) : null;
      const job = act.jobId ? jobMap.get(String(act.jobId)) : null;
      return {
        ...act,
        recruiter: rec
          ? {
              id: rec.id,
              recruiterId: rec.recruiterId ?? null,
              fullName: rec.fullName,
              recruiterType: rec.recruiterType ?? null,
            }
          : null,
        user: usr ? { id: usr.id, fullName: usr.fullName, role: usr.role } : null,
        job: job ? { id: job.id, title: job.title, jobCode: job.jobCode } : null,
      };
    });
}

export async function deleteFirestoreCandidateCascade(candidateId: string): Promise<void> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(candidateId, 'candidateId');

  const [appsSnap, activitiesSnap, timelinesSnap, transitionsSnap, attemptsSnap] =
    await Promise.all([
      db
        .collection(FIRESTORE_COLLECTIONS.applications)
        .where('candidateId', '==', safeId)
        .get(),
      db
        .collection(FIRESTORE_COLLECTIONS.candidateActivities)
        .where('candidateId', '==', safeId)
        .get(),
      db
        .collection(FIRESTORE_COLLECTIONS.candidateTimelines)
        .where('candidateId', '==', safeId)
        .get(),
      db
        .collection(FIRESTORE_COLLECTIONS.candidateStageTransitions)
        .where('candidateId', '==', safeId)
        .get(),
      db
        .collection(FIRESTORE_COLLECTIONS.assessmentAttempts)
        .where('candidateId', '==', safeId)
        .get(),
    ]);

  const appIds = appsSnap.docs.map((d) => d.id);
  const refsToDelete = [
    ...activitiesSnap.docs.map((d) => d.ref),
    ...timelinesSnap.docs.map((d) => d.ref),
    ...transitionsSnap.docs.map((d) => d.ref),
    ...attemptsSnap.docs.map((d) => d.ref),
  ];

  for (let i = 0; i < appIds.length; i += 30) {
    const chunk = appIds.slice(i, i + 30);
    const intSnap = await db
      .collection(FIRESTORE_COLLECTIONS.interviews)
      .where('applicationId', 'in', chunk)
      .get();
    refsToDelete.push(...intSnap.docs.map((d) => d.ref));
  }

  await deleteRefsInBatches(refsToDelete, db);
  for (const appId of appIds) {
    await deleteFirestoreModelDoc('application', appId, db).catch(() => undefined);
  }
  await deleteFirestoreModelDoc('candidate', safeId, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
}

export async function updateFirestoreCandidateAtomic(params: {
  existing: Record<string, any>;
  candidateData: Record<string, any>;
  emailPatch?: string;
  nextStatus?: string;
  isSelectionWorkflow: boolean;
  resolvedCanonicalClientName?: string | null;
  requestedClientId?: string;
  walkInWasRescheduled: boolean;
  rescheduleReason?: string;
  walkInData: Record<string, any>;
  actorUserId: string | null;
  actorRole?: string;
  stageChangeNote?: string | null;
  sourceActivity?: string;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const candId = String(params.existing.id);

  if (params.isSelectionWorkflow && params.resolvedCanonicalClientName) {
    const resolvedClientId = await resolveOrCreateFirestoreClientId(
      params.requestedClientId || '',
      params.resolvedCanonicalClientName,
      null,
      db
    );
    params.candidateData.clientId = resolvedClientId;
    params.candidateData.clientName = params.resolvedCanonicalClientName;
  }

  const saved = await runFirestoreTransaction(async (tx) => {
    const appsSnap =
      params.nextStatus && params.nextStatus !== params.existing.status
        ? await tx.get(
            db
              .collection(FIRESTORE_COLLECTIONS.applications)
              .where('candidateId', '==', candId)
          )
        : null;

    const patch: Record<string, any> = {
      ...params.candidateData,
      ...(params.nextStatus && params.candidateData.status === undefined
        ? { status: params.nextStatus }
        : {}),
      ...(params.emailPatch ? { email: params.emailPatch } : {}),
      ...(params.walkInWasRescheduled
        ? { rescheduleCount: Number(params.existing.rescheduleCount || 0) + 1 }
        : {}),
    };

    const skipUniqueFields = ['candidateCode'];
    if (!params.emailPatch || params.emailPatch === String(params.existing.email || '').toLowerCase()) {
      skipUniqueFields.push('email');
    }
    if (!patch.phone || patch.phone === params.existing.phone) {
      skipUniqueFields.push('phone');
    }

    const updatedCand = await updateFirestoreModelDoc<Record<string, any>>(
      'candidate',
      candId,
      patch,
      { db, tx, skipUniqueFields }
    );

    const batchedActivities: Record<string, any>[] = [];
    const ownerRec =
      params.existing.ownerRecruiterId ||
      (params.actorRole === 'RECRUITER' ? params.actorUserId : null);

    if (
      patch.pipelineStage !== undefined &&
      patch.pipelineStage !== params.existing.pipelineStage
    ) {
      await createFirestoreModelDoc(
        'candidateStageTransition',
        {
          id: randomUUID(),
          candidateId: candId,
          fromStage: params.existing.pipelineStage || null,
          toStage: patch.pipelineStage,
          changedById: params.actorUserId,
          sourceActivity: params.sourceActivity || 'MANUAL_UPDATE',
          notes: params.stageChangeNote || null,
        },
        { db, tx }
      );
      batchedActivities.push({
        candidateId: candId,
        userId: params.actorUserId,
        recruiterId: ownerRec,
        action: 'STAGE_CHANGED',
        notes: `Pipeline stage moved from "${params.existing.pipelineStage || 'Unmapped'}" to "${patch.pipelineStage}"`,
        metadata: {
          fromStage: params.existing.pipelineStage ?? null,
          toStage: patch.pipelineStage,
        },
      });
    }

    if (params.walkInWasRescheduled) {
      batchedActivities.push({
        candidateId: candId,
        userId: params.actorUserId,
        recruiterId: ownerRec,
        action: 'WALK_IN_RESCHEDULED',
        notes: params.rescheduleReason || null,
        metadata: {
          previousDate: toDateOrNull(params.existing.walkInDate)?.toISOString() ?? null,
          newDate: toDateOrNull(params.walkInData.walkInDate)?.toISOString() ?? null,
          newTime: params.walkInData.walkInTime ?? params.existing.walkInTime ?? null,
        },
      });
    }

    const existWiTime = toDateOrNull(params.existing.walkInDate)?.getTime();
    const newWiTime = toDateOrNull(params.walkInData.walkInDate)?.getTime();
    const walkInChanged =
      (params.walkInData.walkInStatus !== undefined &&
        params.walkInData.walkInStatus !== params.existing.walkInStatus) ||
      (params.walkInData.walkInResponse !== undefined &&
        params.walkInData.walkInResponse !== params.existing.walkInResponse) ||
      (params.walkInData.walkInDate !== undefined && newWiTime !== existWiTime) ||
      (params.walkInData.walkInTime !== undefined &&
        params.walkInData.walkInTime !== params.existing.walkInTime);

    if (walkInChanged && !params.walkInWasRescheduled) {
      const st = String(params.walkInData.walkInStatus || '').toUpperCase();
      const action =
        st === 'ARRIVED' || st === 'ATTENDED' || st === 'COMPLETED'
          ? 'WALK_IN_ATTENDED'
          : st === 'NO_SHOW'
            ? 'WALK_IN_NO_SHOW'
            : st === 'CANCELLED'
              ? 'WALK_IN_CANCELLED'
              : st === 'EXPECTED' || st === 'CONFIRMED'
                ? 'WALK_IN_SCHEDULED'
                : 'WALK_IN_UPDATED';
      batchedActivities.push({
        candidateId: candId,
        userId: params.actorUserId,
        recruiterId: ownerRec,
        action,
        metadata: {
          walkInStatus: params.walkInData.walkInStatus ?? params.existing.walkInStatus ?? null,
          walkInResponse:
            params.walkInData.walkInResponse ?? params.existing.walkInResponse ?? null,
          walkInDate:
            toDateOrNull(params.walkInData.walkInDate)?.toISOString() ??
            toDateOrNull(params.existing.walkInDate)?.toISOString() ??
            null,
          walkInTime: params.walkInData.walkInTime ?? params.existing.walkInTime ?? null,
        },
      });
    }

    if (
      params.walkInData.followUpAt !== undefined &&
      toDateOrNull(params.walkInData.followUpAt)?.getTime() !==
        toDateOrNull(params.existing.followUpAt)?.getTime()
    ) {
      batchedActivities.push({
        candidateId: candId,
        userId: params.actorUserId,
        recruiterId: ownerRec,
        action: 'FOLLOW_UP_SCHEDULED',
        metadata: {
          followUpAt: toDateOrNull(params.walkInData.followUpAt)?.toISOString() ?? null,
        },
      });
    }

    if (params.walkInData.followUpCompletedAt && !params.existing.followUpCompletedAt) {
      batchedActivities.push({
        candidateId: candId,
        userId: params.actorUserId,
        recruiterId: ownerRec,
        action: 'FOLLOW_UP_COMPLETED',
        metadata: {
          followUpAt: toDateOrNull(params.existing.followUpAt)?.toISOString() ?? null,
        },
      });
    }

    if (params.nextStatus && params.nextStatus !== params.existing.status) {
      if (appsSnap) {
        for (const appDoc of appsSnap.docs) {
          await updateFirestoreModelDoc(
            'application',
            appDoc.id,
            { status: params.nextStatus },
            { db, tx, skipUniqueFields: ['applicationCode', 'jobId_candidateId'] }
          );
        }
      }
      batchedActivities.push({
        candidateId: candId,
        userId: params.actorUserId,
        recruiterId: ownerRec,
        action:
          params.nextStatus === 'Selected'
            ? 'SELECTED'
            : params.nextStatus === 'Joined'
              ? 'JOINED'
              : params.nextStatus === 'Rejected'
                ? 'REJECTED'
                : 'STATUS_UPDATED',
        metadata: { oldStatus: params.existing.status, newStatus: params.nextStatus },
      });
    }

    for (const act of batchedActivities) {
      await createFirestoreModelDoc(
        'candidateActivity',
        { id: randomUUID(), ...act },
        { db, tx }
      );
    }

    return updatedCand;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  return saved;
}

export async function checkFirestoreDuplicateApplication(
  jobId: string,
  candidateId: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.applications)
    .where('jobId', '==', jobId)
    .where('candidateId', '==', candidateId)
    .limit(1)
    .get();
  if (snap.empty) return null;
  return { id: snap.docs[0].id, ...snap.docs[0].data() };
}

export async function recruiterSubmitFirestoreCandidateAtomic(params: {
  existingCandidate: Record<string, any> | null;
  candidatePayload: Record<string, any>;
  recruiter: Record<string, any>;
  teamLeaderId: string | null;
  job: Record<string, any>;
  recruiterRemarks: string;
  feedback?: string;
  uploadedUrl: string | null;
  resumeDraft?: ResumeDraft | null;
  actorRole?: string;
}): Promise<{ candidate: Record<string, any>; application: Record<string, any> }> {
  const db = requireFirestoreDb();
  const newCandCode = params.existingCandidate
    ? String(params.existingCandidate.candidateCode)
    : await generateCandidateCode();
  const appCode = await generateApplicationCode();
  const appId = randomUUID();
  const resume = params.resumeDraft ? { ...params.resumeDraft, applicationId: appId } : null;
  const nowIso = new Date().toISOString();

  const res = await runFirestoreTransaction(async (tx) => {
    let candidate: Record<string, any>;
    const existingCandidate = params.existingCandidate;
    if (existingCandidate) {
      const existingTags = Array.isArray(existingCandidate.tags)
        ? [...existingCandidate.tags]
        : [];
      if (!existingTags.includes('Recruiter Submission')) {
        existingTags.push('Recruiter Submission');
      }
      candidate = await updateFirestoreModelDoc(
        'candidate',
        String(existingCandidate.id),
        (previous) => ({
          ...params.candidatePayload,
          ...(resume ? prepareResumePatch({ ...previous, id: String(existingCandidate.id) }, resume, true) : {}),
          tags: existingTags,
          teamLeaderId: existingCandidate.teamLeaderId || params.teamLeaderId,
          sourcingRecruiterId:
            existingCandidate.sourcingRecruiterId || params.recruiter.id,
          createdById: existingCandidate.ownerRecruiterId || params.recruiter.id,
        }),
        {
          db,
          tx,
          skipUniqueFields: ['email', 'phone', 'candidateCode'],
        }
      );
    } else {
      const candidateId = randomUUID();
      candidate = await createFirestoreModelDoc(
        'candidate',
        {
          id: candidateId,
          candidateCode: newCandCode,
          isArchived: false,
          ...params.candidatePayload,
          ...(resume ? prepareResumePatch({ id: candidateId, candidateCode: newCandCode }, resume, true) : {}),
        },
        { db, tx, skipUniqueFields: ['phone'] }
      );
    }

    const application = await createFirestoreModelDoc(
      'application',
      {
        id: appId,
        applicationCode: appCode,
        candidateId: candidate.id,
        jobId: params.job.id,
        recruiterId: params.recruiter.id,
        teamLeaderId: params.teamLeaderId,
        status: 'Submitted',
        stage: 'APPLIED',
        reviewStatus: 'PENDING_TL_REVIEW',
        appliedDate: nowIso,
        appliedAt: nowIso,
        internalNotes: params.recruiterRemarks
          ? { recruiterRemarks: params.recruiterRemarks }
          : null,
        timeline: [{ stage: 'Submitted', at: nowIso, by: params.recruiter.id }],
      },
      { db, tx }
    );

    await createFirestoreModelDoc(
      'candidateTimeline',
      {
        id: randomUUID(),
        candidateId: candidate.id,
        applicationId: appId,
        userId: params.recruiter.id,
        userName: params.recruiter.fullName,
        userRole: params.actorRole || null,
        action: 'Application Submitted',
        previousStatus: candidate.status,
        newStatus: 'Submitted',
        remarks: params.recruiterRemarks || `Candidate submitted for job ${params.job.title}`,
      },
      { db, tx }
    );

    await createFirestoreModelDoc(
      'candidateActivity',
      {
        id: randomUUID(),
        candidateId: candidate.id,
        userId: params.recruiter.id,
        recruiterId: params.recruiter.id,
        applicationId: appId,
        jobId: params.job.id,
        action: params.existingCandidate ? 'SUBMITTED_TO_JOB' : 'CANDIDATE_CREATED',
        notes: params.recruiterRemarks || params.feedback || null,
        metadata: {
          source: 'RECRUITER_SUBMISSION',
          candidateCode: candidate.candidateCode,
          applicationCode: appCode,
          reviewStatus: 'PENDING_TL_REVIEW',
          ...(params.uploadedUrl ? { fileUrl: params.uploadedUrl } : {}),
        },
      },
      { db, tx }
    );

    return { candidate, application };
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  return res;
}

export async function getFirestoreCandidateTimelines(
  candidateId: string
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.candidateTimelines)
    .where('candidateId', '==', candidateId)
    .get();
  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 200);
}

export async function getFirestoreCandidateChangesSince(
  validSince: Date
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.candidates)
    .where('updatedAt', '>=', validSince.toISOString())
    .select(
      'candidateCode',
      'name',
      'fullName',
      'status',
      'pipelineStage',
      'operationalStatus',
      'updatedAt'
    )
    .get();

  return snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.updatedAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.updatedAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 200);
}

export async function assignFirestoreJobToSingleCandidate(params: {
  candidate: Record<string, any>;
  job: Record<string, any>;
  stage?: string;
  status?: string;
  notes?: string;
  currentUserId: string | null;
  userRole: string;
  userEmail: string;
}): Promise<{ application: Record<string, any>; isNewApplication: boolean }> {
  const db = requireFirestoreDb();
  const existingApp = await checkFirestoreDuplicateApplication(
    String(params.job.id),
    String(params.candidate.id)
  );
  let application: Record<string, any>;
  let isNewApplication = false;

  if (existingApp) {
    const updatedNotes = params.notes
      ? [
          ...(Array.isArray(existingApp.internalNotes) ? existingApp.internalNotes : []),
          { text: params.notes, by: params.userEmail, at: new Date().toISOString() },
        ]
      : existingApp.internalNotes ?? null;

    application = await updateFirestoreModelDoc(
      'application',
      String(existingApp.id),
      {
        stage: params.stage || existingApp.stage,
        status: params.status || existingApp.status,
        internalNotes: updatedNotes,
      },
      { db, skipUniqueFields: ['applicationCode', 'jobId_candidateId'] }
    );
  } else {
    isNewApplication = true;
    const applicationCode = await generateApplicationCode();
    const recruiterId =
      params.candidate.ownerRecruiterId ||
      (['RECRUITER', 'FREELANCE_RECRUITER'].includes(params.userRole)
        ? params.currentUserId
        : null);
    const nowIso = new Date().toISOString();

    application = await createFirestoreModelDoc(
      'application',
      {
        id: randomUUID(),
        applicationCode,
        jobId: params.job.id,
        candidateId: params.candidate.id,
        recruiterId,
        teamLeaderId: params.candidate.teamLeaderId || null,
        stage: params.stage || 'APPLIED',
        status: params.status || 'Submitted',
        appliedDate: nowIso,
        appliedAt: nowIso,
        internalNotes: params.notes
          ? [{ text: params.notes, by: params.userEmail, at: nowIso }]
          : [],
      },
      { db }
    );
  }

  if (params.candidate.status === 'New') {
    await updateFirestoreModelDoc(
      'candidate',
      String(params.candidate.id),
      { status: 'Submitted' },
      { db, skipUniqueFields: ['email', 'phone', 'candidateCode'] }
    );
  }

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  return { application, isNewApplication };
}

export async function findFirestoreCandidatesByIdentifiers(
  identifiers: string[]
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const uuids = identifiers.filter((id) => isUuidString(id));
  const codes = identifiers.filter((id) => !isUuidString(id));
  const map = new Map<string, Record<string, any>>();

  if (uuids.length > 0) {
    const fetched = await fetchDocsByIds<Record<string, any>>(
      FIRESTORE_COLLECTIONS.candidates,
      uuids,
      db
    );
    fetched.forEach((doc, id) => map.set(id, doc));
  }

  for (let i = 0; i < codes.length; i += 30) {
    const chunk = codes.slice(i, i + 30);
    const snap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('candidateCode', 'in', chunk)
      .get();
    snap.docs.forEach((d) => map.set(d.id, { id: d.id, ...d.data() }));
  }

  return Array.from(map.values());
}

export async function archiveFirestoreCandidateAtomic(params: {
  candidate: Record<string, any>;
  userId: string | null;
  userEmail: string;
  userRole?: string;
  cleanReason: string | null;
  isBulk?: boolean;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const archivedAtIso = new Date().toISOString();
  const candId = String(params.candidate.id);

  const saved = await runFirestoreTransaction(async (tx) => {
    const updatedCand = await updateFirestoreModelDoc<Record<string, any>>(
      'candidate',
      candId,
      {
        isArchived: true,
        archivedAt: archivedAtIso,
        archivedById: params.userId,
        archiveReason: params.cleanReason,
        previousStatus: params.candidate.status,
      },
      { db, tx, skipUniqueFields: ['email', 'phone', 'candidateCode'] }
    );

    await createFirestoreModelDoc(
      'candidateActivity',
      {
        id: randomUUID(),
        candidateId: candId,
        userId: params.userId,
        recruiterId:
          params.candidate.ownerRecruiterId ||
          (params.userRole === 'RECRUITER' ? params.userId : null),
        action: 'CANDIDATE_ARCHIVED',
        notes:
          params.cleanReason ||
          (params.isBulk ? 'Candidate archived via bulk action' : 'Candidate archived manually'),
        metadata: {
          previousStatus: params.candidate.status,
          reason: params.cleanReason,
          archivedAt: archivedAtIso,
          archivedByEmail: params.userEmail,
          ...(params.isBulk ? { isBulk: true } : {}),
        },
      },
      { db, tx }
    );

    await createFirestoreModelDoc(
      'candidateTimeline',
      {
        id: randomUUID(),
        candidateId: candId,
        userId: params.userId,
        userName: params.userEmail,
        userRole: params.userRole || null,
        action: 'Candidate Archived',
        previousStatus: params.candidate.status,
        newStatus: params.candidate.status,
        remarks: `Candidate ${params.isBulk ? 'archived in bulk' : 'archived manually'}: ${params.cleanReason || 'Administrative archive'}`,
      },
      { db, tx }
    );

    return updatedCand;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  return saved;
}

export async function restoreFirestoreCandidateAtomic(params: {
  candidate: Record<string, any>;
  restoredStatus: string;
  userId: string | null;
  userEmail: string;
  userRole?: string;
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const candId = String(params.candidate.id);

  const saved = await runFirestoreTransaction(async (tx) => {
    const updatedCand = await updateFirestoreModelDoc<Record<string, any>>(
      'candidate',
      candId,
      {
        isArchived: false,
        archivedAt: null,
        archivedById: null,
        archiveReason: null,
        status: params.restoredStatus,
        previousStatus: null,
      },
      { db, tx, skipUniqueFields: ['email', 'phone', 'candidateCode'] }
    );

    await createFirestoreModelDoc(
      'candidateActivity',
      {
        id: randomUUID(),
        candidateId: candId,
        userId: params.userId,
        recruiterId:
          params.candidate.ownerRecruiterId ||
          (params.userRole === 'RECRUITER' ? params.userId : null),
        action: 'CANDIDATE_RESTORED',
        notes: `Candidate restored to active pipeline at status: ${params.restoredStatus}`,
        metadata: {
          restoredFromStatus: params.candidate.status,
          restoredToStatus: params.restoredStatus,
          restoredAt: new Date().toISOString(),
          restoredByEmail: params.userEmail,
        },
      },
      { db, tx }
    );

    await createFirestoreModelDoc(
      'candidateTimeline',
      {
        id: randomUUID(),
        candidateId: candId,
        userId: params.userId,
        userName: params.userEmail,
        userRole: params.userRole || null,
        action: 'Candidate Restored',
        previousStatus: 'Archived',
        newStatus: params.restoredStatus,
        remarks: `Candidate restored from archive to ${params.restoredStatus} by ${params.userEmail}`,
      },
      { db, tx }
    );

    return updatedCand;
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  return saved;
}

export async function countFirestoreArchivedCandidates(user?: {
  userId: string;
  role: string;
}): Promise<number> {
  const db = requireFirestoreDb();
  const [archived, allUsers] = await Promise.all([
    listCandidatesByArchivedFlagCached(true),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
  ]);

  if (!user || user.role === 'ADMIN' || user.role === 'SUPER_ADMIN') {
    return archived.length;
  }

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));

  if (user.role === 'TEAM_LEADER') {
    return archived.filter((c) => {
      const sourcing = c.sourcingRecruiterId
        ? userMap.get(String(c.sourcingRecruiterId))
        : null;
      return (
        c.teamLeaderId === user.userId ||
        sourcing?.teamLeaderId === user.userId ||
        c.sourcingRecruiterId === user.userId ||
        c.ownerRecruiterId === user.userId
      );
    }).length;
  }

  if (user.role === 'RECRUITER' || user.role === 'FREELANCE_RECRUITER') {
    const appDocs = await db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('recruiterId', '==', user.userId)
      .select('candidateId')
      .get();
    const appCandidateIds = new Set(appDocs.docs.map((d) => String(d.data().candidateId || '')));
    return archived.filter(
      (c) =>
        c.sourcingRecruiterId === user.userId ||
        c.ownerRecruiterId === user.userId ||
        c.createdById === user.userId ||
        appCandidateIds.has(String(c.id))
    ).length;
  }

  return archived.length;
}

export async function findFirestoreExistingCandidatesForImport(
  phones: string[],
  emails: string[]
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const matched = new Map<string, Record<string, any>>();

  const phoneNorms = Array.from(
    new Set(phones.map((p) => normalizeIndianPhone(p) || p).filter(Boolean))
  );
  const cleanEmails = Array.from(new Set(emails.map((e) => e.toLowerCase()).filter(Boolean)));

  for (let i = 0; i < phoneNorms.length; i += 30) {
    const chunk = phoneNorms.slice(i, i + 30);
    const snap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('phoneNormalized', 'in', chunk)
      .select('candidateCode', 'phone', 'email', 'fullName', 'name', 'isArchived')
      .get();
    snap.docs.forEach((d) => matched.set(d.id, { id: d.id, ...d.data() }));
  }

  for (let i = 0; i < cleanEmails.length; i += 30) {
    const chunk = cleanEmails.slice(i, i + 30);
    const snap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('emailNormalized', 'in', chunk)
      .select('candidateCode', 'phone', 'email', 'fullName', 'name', 'isArchived')
      .get();
    snap.docs.forEach((d) => matched.set(d.id, { id: d.id, ...d.data() }));
  }

  return Array.from(matched.values());
}

export async function insertFirestoreImportedCandidatesBatch(params: {
  rows: Record<string, any>[];
  validOwnerRecruiterId: string | null;
}): Promise<{ id: string; candidateCode: string }[]> {
  if (params.rows.length === 0) return [];
  const db = requireFirestoreDb();
  const candidateCodes = await generateCandidateCodesBatch(params.rows.length);
  const insertedItems: { id: string; candidateCode: string }[] = [];

  for (let i = 0; i < params.rows.length; i += 20) {
    const chunk = params.rows.slice(i, i + 20);
    const codesChunk = candidateCodes.slice(i, i + 20);

    const chunkInserted = await runFirestoreTransaction(async (tx) => {
      const batchInserted: { id: string; candidateCode: string }[] = [];
      for (let j = 0; j < chunk.length; j++) {
        const dataToInsert = chunk[j];
        const code = codesChunk[j];
        const tagsWithRecruiter = params.validOwnerRecruiterId
          ? Array.from(
              new Set([
                ...(Array.isArray(dataToInsert.tags) ? dataToInsert.tags : []),
                `assignedRecruiter:${params.validOwnerRecruiterId}`,
              ])
            )
          : dataToInsert.tags;

        const id = randomUUID();
        await createFirestoreModelDoc(
          'candidate',
          {
            id,
            ...dataToInsert,
            candidateCode: code,
            tags: tagsWithRecruiter,
            isArchived: false,
            source: dataToInsert.source || 'Bulk Import',
          },
          { db, tx }
        );
        batchInserted.push({ id, candidateCode: code });
      }
      return batchInserted;
    }, db);

    insertedItems.push(...chunkInserted);
  }

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  return insertedItems;
}

export async function findRecentFirestoreWalkInActivity(
  candidateId: string,
  actions: string[],
  sinceMs?: number
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.candidateActivities)
    .where('candidateId', '==', candidateId)
    .get();

  const matches = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .filter((act) => {
      if (!actions.includes(String(act.action))) return false;
      if (sinceMs !== undefined) {
        const ts = toDateOrNull(act.createdAt)?.getTime() ?? 0;
        if (ts < sinceMs) return false;
      }
      return true;
    })
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    });

  return matches[0] || null;
}

export async function listFirestoreWalkInSessionJobs(options?: {
  statuses?: string[];
}): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const [allJobs, allClients] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 30, db),
  ]);
  const clientMap = new Map(allClients.map((c) => [String(c.id), c]));

  return allJobs
    .filter((j) => !options?.statuses || options.statuses.includes(String(j.status)))
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .map((j) => {
      const client = j.clientId ? clientMap.get(String(j.clientId)) : null;
      return {
        ...j,
        client: client ? { id: client.id, companyName: client.companyName } : null,
      };
    });
}

export async function upsertFirestoreSystemUniversalForm(
  slug: string,
  payload: {
    name: string;
    description: string;
    fields: Record<string, any>;
    isActive?: boolean;
  }
): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const existing = await findByUniqueField<Record<string, any>>(
    'universalForm',
    'slug',
    slug,
    db
  );
  if (existing) {
    return updateFirestoreModelDoc(
      'universalForm',
      String(existing.id),
      {
        fields: payload.fields,
        isActive: payload.isActive ?? true,
      },
      { db, skipUniqueFields: ['slug'] }
    );
  }
  return createFirestoreModelDoc(
    'universalForm',
    {
      id: randomUUID(),
      slug,
      name: payload.name,
      description: payload.description,
      fields: payload.fields,
      isActive: payload.isActive ?? true,
    },
    { db }
  );
}
