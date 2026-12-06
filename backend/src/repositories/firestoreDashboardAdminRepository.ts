import { randomUUID } from 'node:crypto';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { maskEmail, maskPhone } from '../utils/masking';
import { getSubAdminAssignedScope } from '../utils/subAdminScoping';
import {
  assertValidDocId,
  createFirestoreModelDoc,
  deleteFirestoreModelDoc,
  deleteRefsInBatches,
  fetchDocsByIds,
  findByUniqueField,
  invalidateFirestoreCache,
  listCollectionCached,
  runFirestoreTransaction,
  toDateOrNull,
  updateFirestoreModelDoc,
} from './firestoreCoreRepository';
import { generateFirestoreRecruiterCode } from './firestoreRecruiterOperationsRepository';

const REJECTED_CANDIDATE_STATUSES = new Set([
  'REJECTED',
  'DROPPED',
  'Rejected',
  'Not Interested',
  'Not Eligible',
  'Withdrawn',
]);

async function listCandidatesByArchived(isArchived: boolean): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.candidates)
    .where('isArchived', '==', isArchived)
    .get();
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);
}

const buildGeographyTop = (cands: Record<string, any>[], take: number) => {
  const counts = new Map<string, number>();
  for (const c of cands) {
    const loc = String(c.location || '').trim();
    if (!loc) continue;
    counts.set(loc, (counts.get(loc) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, take)
    .map(([location, count]) => ({ location, count }));
};

const buildNoticeDistribution = (cands: Record<string, any>[], take: number) => {
  const counts = new Map<number | null, number>();
  for (const c of cands) {
    const key =
      c.noticePeriodDays === undefined || c.noticePeriodDays === null
        ? null
        : Number(c.noticePeriodDays);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return Array.from(counts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, take)
    .map(([noticePeriodDays, count]) => ({ noticePeriodDays, count }));
};

/* ============================================================================
   1. DASHBOARDS
   ============================================================================ */

export async function getFirestoreGeneralDashboardStats(range: string) {
  const db = requireFirestoreDb();
  let dateFilter: Date | undefined;
  if (range === 'today') dateFilter = new Date(new Date().setHours(0, 0, 0, 0));
  else if (range === '7d') dateFilter = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  else if (range === '30d') dateFilter = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  else if (range === '3m') dateFilter = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

  const [activeCands, archivedCands, allJobs, allApps, intSnap, allClients, allInquiries] =
    await Promise.all([
      listCandidatesByArchived(false),
      listCandidatesByArchived(true),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
      db.collection(FIRESTORE_COLLECTIONS.interviews).select('scheduledAt').get(),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 30, db),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.inquiries, 30, db),
    ]);

  const candById = new Map<string, Record<string, any>>();
  [...activeCands, ...archivedCands].forEach((c) => candById.set(String(c.id), c));
  const jobById = new Map(allJobs.map((j) => [String(j.id), j]));

  const filteredApps = dateFilter
    ? allApps.filter((a) => {
        const d = toDateOrNull(a.appliedAt || a.appliedDate);
        return Boolean(d && d.getTime() >= dateFilter!.getTime());
      })
    : allApps;

  const totalCandidates = activeCands.length;
  const activeCandidates = activeCands.filter(
    (c) => !REJECTED_CANDIDATE_STATUSES.has(String(c.status || ''))
  ).length;
  const newCandidates = activeCands.filter(
    (c) => c.status === 'NEW' || c.status === 'New'
  ).length;
  const rejectedCandidates = activeCands.filter(
    (c) => c.status === 'REJECTED' || c.status === 'Rejected'
  ).length;
  const archivedCandidates = archivedCands.length;

  const activeJobs = allJobs.filter((j) => j.status === 'PUBLISHED').length;
  const closedJobs = allJobs.filter(
    (j) => j.status === 'CLOSED' || j.status === 'ARCHIVED'
  ).length;

  const totalApplications = filteredApps.length;
  const shortlistedCount = filteredApps.filter((a) => a.stage === 'SHORTLISTED').length;
  const selectedCount = filteredApps.filter((a) => a.stage === 'SELECTED').length;
  const joinedCount = filteredApps.filter((a) => a.stage === 'JOINED').length;
  const pendingAssessments = filteredApps.filter((a) => a.stage === 'ASSESSMENT').length;
  const pendingOnboarding = filteredApps.filter(
    (a) => a.stage === 'SELECTED' || a.stage === 'OFFERED'
  ).length;
  const interviewApplications = filteredApps.filter((a) => a.stage === 'INTERVIEW').length;
  const screenedApplications = filteredApps.filter(
    (a) => a.stage === 'SCREENING' || a.stage === 'ASSESSMENT'
  ).length;

  const interviewsCount = intSnap.docs.filter((d) => {
    if (!dateFilter) return true;
    const sd = toDateOrNull(d.data().scheduledAt);
    return Boolean(sd && sd.getTime() >= dateFilter!.getTime());
  }).length;

  const totalClients = allClients.filter((c) => c.status === 'ACTIVE').length;
  const pendingInquiries = allInquiries.filter((i) => i.status === 'NEW').length;

  const totalForRate = Math.max(totalApplications, 1);
  const interviewConversion = Math.round((interviewApplications / totalForRate) * 100);
  const joiningConversion = Math.round((joinedCount / totalForRate) * 100);
  const screeningRatio = Math.round((screenedApplications / totalForRate) * 100);

  const recentApplications = [...allApps]
    .sort((a, b) => {
      const tb = toDateOrNull(b.appliedAt || b.appliedDate)?.getTime() ?? 0;
      const ta = toDateOrNull(a.appliedAt || a.appliedDate)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 6)
    .map((app) => {
      const job = app.jobId ? jobById.get(String(app.jobId)) : null;
      const cand = app.candidateId ? candById.get(String(app.candidateId)) : null;
      return {
        ...app,
        job: job ? { title: job.title, jobCode: job.jobCode } : null,
        candidate: cand
          ? { fullName: cand.fullName, email: cand.email, location: cand.location }
          : null,
      };
    });

  return {
    metrics: {
      totalCandidates,
      archivedCandidates,
      candidateArchiveCount: archivedCandidates,
      activeCandidates,
      newCandidates,
      rejectedCandidates,
      activeJobs,
      closedJobs,
      totalApplications,
      shortlistedCount,
      selectedCount,
      joinedCount,
      interviewsCount,
      pendingAssessments,
      pendingOnboarding,
      totalClients,
      pendingInquiries,
      pendingPayoutsAmount: 0,
      totalPayoutClaims: 0,
      interviewConversionRate: `${interviewConversion}%`,
      joiningConversionRate: `${joiningConversion}%`,
      screeningRatio: `${screeningRatio}%`,
      candidateGeography: buildGeographyTop(activeCands, 5),
      noticePeriodDistribution: buildNoticeDistribution(activeCands, 10),
    },
    recentApplications,
  };
}

export async function getFirestoreAdminDashboardData(user: {
  userId: string;
  role: string;
}) {
  const db = requireFirestoreDb();
  const isSubAdmin = user.role === 'SUB_ADMIN';
  const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
  const todayEnd = new Date(new Date().setHours(23, 59, 59, 999));

  const [activeCandsRaw, archivedCandsRaw, allJobs, allApps, allUsers, intSnap] =
    await Promise.all([
      listCandidatesByArchived(false),
      listCandidatesByArchived(true),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
      db.collection(FIRESTORE_COLLECTIONS.interviews).select('applicationId', 'scheduledAt').get(),
    ]);

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));
  const allCandMap = new Map<string, Record<string, any>>();
  [...activeCandsRaw, ...archivedCandsRaw].forEach((c) => allCandMap.set(String(c.id), c));

  let activeCands = activeCandsRaw;
  let archivedCands = archivedCandsRaw;
  let visibleApps = allApps;
  let subAdminInfo: any = null;
  let assignedRecruitersCount = 0;

  if (isSubAdmin) {
    const scope = await getSubAdminAssignedScope(user.userId);
    const scopeSet = new Set(scope.allIdentifierStrings.filter(Boolean));
    visibleApps = allApps.filter(a => scopeSet.has(String(a.recruiterId || '')) || scopeSet.has(String(a.teamLeaderId || '')));
    const matchesSubAdmin = (c: Record<string, any>) => {
      const assigned = Array.isArray(c.assignedRecruiterIds)
        ? c.assignedRecruiterIds.map(String)
        : [];
      return (
        scopeSet.has(String(c.sourcingRecruiterId || '')) ||
        scopeSet.has(String(c.ownerRecruiterId || '')) ||
        scopeSet.has(String(c.teamLeaderId || '')) ||
        scopeSet.has(String(c.createdById || '')) ||
        assigned.some((id) => scopeSet.has(id))
      );
    };
    activeCands = activeCandsRaw.filter(matchesSubAdmin);
    archivedCands = archivedCandsRaw.filter(matchesSubAdmin);

    const assignedList = allUsers
      .filter(
        (u) =>
          u.isActive !== false &&
          (u.subAdminId === user.userId || u.teamLeaderId === user.userId)
      )
      .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')));

    const sourcedCount = new Map<string, number>();
    activeCands.forEach((c) => {
      if (c.sourcingRecruiterId) {
        const sid = String(c.sourcingRecruiterId);
        sourcedCount.set(sid, (sourcedCount.get(sid) || 0) + 1);
      }
    });

    assignedRecruitersCount = assignedList.length;
    const subAdminUser = userMap.get(user.userId);
    subAdminInfo = {
      name: subAdminUser?.fullName || 'Sub-admin',
      recruiterCount: assignedList.length,
      assignedRecruiters: assignedList.map((r) => ({
        id: r.id,
        name: r.fullName,
        fullName: r.fullName,
        recruiterId: r.recruiterId ?? null,
        email: r.email,
        isActive: r.isActive,
        candidatesCount: sourcedCount.get(String(r.id)) || 0,
      })),
    };
  }

  const totalCandidates = activeCands.length;
  const activeCandidates = activeCands.filter(
    (c) => !REJECTED_CANDIDATE_STATUSES.has(String(c.status || ''))
  ).length;
  const newCandidates = activeCands.filter(
    (c) => c.status === 'NEW' || c.status === 'New'
  ).length;
  const archivedCandidates = archivedCands.length;

  const activeJobs = allJobs.filter((j) => j.status === 'PUBLISHED').length;
  const closedJobs = allJobs.filter(
    (j) => j.status === 'CLOSED' || j.status === 'ARCHIVED'
  ).length;

  const totalApplications = visibleApps.length;
  const pendingTLReviews = visibleApps.filter(
    (a) => a.reviewStatus === 'PENDING_TL_REVIEW'
  ).length;
  const shortlistedCount = visibleApps.filter((a) => a.stage === 'SHORTLISTED').length;
  const interviewCount = visibleApps.filter((a) => a.stage === 'INTERVIEW').length;
  const selectedCount = visibleApps.filter((a) => a.stage === 'SELECTED').length;
  const joinedCount = visibleApps.filter((a) => a.stage === 'JOINED').length;
  const rejectedCount = visibleApps.filter((a) => a.stage === 'REJECTED').length;

  const activeRecruiters = isSubAdmin
    ? assignedRecruitersCount
    : allUsers.filter(
        (u) =>
          (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') &&
          u.isActive !== false
      ).length;
  const activeTeamLeaders = isSubAdmin
    ? 0
    : allUsers.filter((u) => u.role === 'TEAM_LEADER' && u.isActive !== false).length;

  const visibleAppIds = new Set(visibleApps.map(a => String(a.id)));
  const visibleInterviews = intSnap.docs.filter(d => !isSubAdmin || visibleAppIds.has(String(d.data().applicationId || '')));
  const totalInterviews = visibleInterviews.length;
  const todayInterviewsCount = visibleInterviews.filter((d) => {
    const sd = toDateOrNull(d.data().scheduledAt);
    return Boolean(sd && sd >= todayStart && sd <= todayEnd);
  }).length;

  const recentApplications = [...visibleApps]
    .sort((a, b) => {
      const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
      const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 6)
    .map((app) => {
      const job = app.jobId ? jobMap.get(String(app.jobId)) : null;
      const cand = app.candidateId ? allCandMap.get(String(app.candidateId)) : null;
      const rec = app.recruiterId ? userMap.get(String(app.recruiterId)) : null;
      const tl = app.teamLeaderId ? userMap.get(String(app.teamLeaderId)) : null;
      return {
        ...app,
        job: job
          ? { id: job.id, title: job.title, jobCode: job.jobCode, department: job.department }
          : null,
        candidate: cand
          ? {
              id: cand.id,
              fullName: cand.fullName,
              email: isSubAdmin ? maskEmail(cand.email) : cand.email,
              phone: isSubAdmin ? maskPhone(cand.phone) : cand.phone,
              candidateCode: cand.candidateCode,
            }
          : null,
        recruiter: rec ? { id: rec.id, fullName: rec.fullName, email: rec.email } : null,
        teamLeader: tl ? { id: tl.id, fullName: tl.fullName, email: tl.email } : null,
      };
    });

  const totalForRate = Math.max(totalApplications, 1);
  const interviewConversion = Math.round((interviewCount / totalForRate) * 100);
  const joiningConversion = Math.round((joinedCount / totalForRate) * 100);
  const screeningRatio = Math.round(
    ((totalApplications - pendingTLReviews) / totalForRate) * 100
  );
  const interviewToOfferRatio = Math.round(
    (selectedCount / Math.max(interviewCount, 1)) * 100
  );
  const joiningRatio = Math.round((joinedCount / Math.max(selectedCount, 1)) * 100);

  return {
    metrics: {
      totalCandidates,
      candidateTalentPool: totalCandidates,
      archivedCandidates,
      candidateArchiveCount: archivedCandidates,
      activeCandidates,
      newCandidates,
      activeJobs,
      activeMandates: activeJobs,
      closedJobs,
      totalApplications,
      pendingTLReviews,
      shortlistedCount,
      interviewCount,
      selectedCount,
      offersInPlay: selectedCount,
      joinedCount,
      confirmedPlacements: joinedCount,
      rejectedCount,
      activeRecruiters,
      recruitersCount: activeRecruiters,
      activeTeamLeaders,
      teamLeadersCount: activeTeamLeaders,
      todayInterviewsCount,
      interviewsToday: todayInterviewsCount,
      totalInterviews,
      interviewConversionRate: `${interviewConversion}%`,
      joiningConversionRate: `${joiningConversion}%`,
      screeningRatio: `${screeningRatio}%`,
      screeningPercentage: `${screeningRatio}%`,
      interviewToOfferRatio: `${interviewToOfferRatio}%`,
      interviewOfferRate: `${interviewToOfferRatio}%`,
      joiningRatio: `${joiningRatio}%`,
    },
    pipelineBreakdown: {
      totalApplications,
      pendingReview: pendingTLReviews,
      shortlisted: shortlistedCount,
      interview: interviewCount,
      selected: selectedCount,
      joined: joinedCount,
      rejected: rejectedCount,
    },
    candidateGeography: buildGeographyTop(activeCands, 5),
    noticePeriodDistribution: buildNoticeDistribution(activeCands, 8),
    recentApplications,
    subAdminInfo,
  };
}

export async function getFirestoreTLDashboardData(tlId: string) {
  const db = requireFirestoreDb();
  const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
  const todayEnd = new Date(new Date().setHours(23, 59, 59, 999));

  const [allUsers, activeCands, allApps, allJobs, assignSnap, intSnap] =
    await Promise.all([
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
      listCandidatesByArchived(false),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
      db.collection('recruiterJobAssignments').get(),
      db.collection(FIRESTORE_COLLECTIONS.interviews).select('applicationId', 'scheduledAt').get(),
    ]);

  const podRecruitersRaw = allUsers
    .filter(
      (u) =>
        u.teamLeaderId === tlId &&
        (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') &&
        u.isActive !== false
    )
    .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')));

  const recruiterIds = new Set<string>([tlId, ...podRecruitersRaw.map((r) => String(r.id))]);
  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));
  const candMap = new Map(activeCands.map((c) => [String(c.id), c]));

  const sourcedByRec = new Map<string, number>();
  for (const c of activeCands) {
    if (c.sourcingRecruiterId) {
      const sid = String(c.sourcingRecruiterId);
      sourcedByRec.set(sid, (sourcedByRec.get(sid) || 0) + 1);
    }
  }
  const appsByRec = new Map<string, number>();
  for (const a of allApps) {
    if (a.recruiterId) {
      const rid = String(a.recruiterId);
      appsByRec.set(rid, (appsByRec.get(rid) || 0) + 1);
    }
  }

  const podRecruiters = podRecruitersRaw.map((r) => ({
    id: r.id,
    fullName: r.fullName,
    email: r.email,
    phone: r.phone ?? null,
    recruiterType: r.recruiterType ?? null,
    avatarUrl: r.avatarUrl ?? null,
    createdAt: r.createdAt,
    _count: {
      sourcedCandidates: sourcedByRec.get(String(r.id)) || 0,
      assignedApplications: appsByRec.get(String(r.id)) || 0,
    },
  }));

  const podCands = activeCands.filter(
    (c) =>
      c.teamLeaderId === tlId ||
      recruiterIds.has(String(c.sourcingRecruiterId || '')) ||
      recruiterIds.has(String(c.ownerRecruiterId || ''))
  );

  const podApps = allApps.filter(
    (a) => a.teamLeaderId === tlId || recruiterIds.has(String(a.recruiterId || ''))
  );
  const podAppIds = new Set(podApps.map((a) => String(a.id)));

  const pendingApps = podApps.filter(
    (a) => a.reviewStatus === 'PENDING_TL_REVIEW' || a.status === 'Submitted'
  );
  const approvedCount = podApps.filter((a) => a.reviewStatus === 'TL_APPROVED').length;
  const sentBackCount = podApps.filter((a) => a.reviewStatus === 'TL_SENT_BACK').length;
  const rejectedReviewCount = podApps.filter((a) => a.reviewStatus === 'TL_REJECTED').length;
  const shortlistedCount = podApps.filter((a) => a.stage === 'SHORTLISTED').length;
  const interviewCount = podApps.filter((a) => a.stage === 'INTERVIEW').length;
  const selectedCount = podApps.filter((a) => a.stage === 'SELECTED').length;
  const joinedCount = podApps.filter((a) => a.stage === 'JOINED').length;

  const todayInterviewsCount = intSnap.docs.filter((d) => {
    const row = d.data();
    if (!podAppIds.has(String(row.applicationId || ''))) return false;
    const sd = toDateOrNull(row.scheduledAt);
    return Boolean(sd && sd >= todayStart && sd <= todayEnd);
  }).length;

  const publishedPodJobIds = new Set<string>();
  assignSnap.docs.forEach((d) => {
    const row = d.data();
    if (recruiterIds.has(String(row.recruiterId || ''))) {
      const j = jobMap.get(String(row.jobId || ''));
      if (j && j.status === 'PUBLISHED') publishedPodJobIds.add(String(j.id));
    }
  });

  const recentPendingApprovals = [...pendingApps]
    .sort((a, b) => {
      const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
      const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 5)
    .map((app) => {
      const c = app.candidateId ? candMap.get(String(app.candidateId)) : null;
      const j = app.jobId ? jobMap.get(String(app.jobId)) : null;
      const r = app.recruiterId ? userMap.get(String(app.recruiterId)) : null;
      return {
        ...app,
        candidate: c
          ? {
              id: c.id,
              candidateCode: c.candidateCode,
              fullName: c.fullName,
              name: c.name,
              email: c.email,
              phone: c.phone,
              totalExperience: c.totalExperience,
              currentLocation: c.currentLocation,
            }
          : null,
        job: j
          ? { id: j.id, title: j.title, jobCode: j.jobCode, department: j.department }
          : null,
        recruiter: r ? { id: r.id, fullName: r.fullName, email: r.email } : null,
      };
    });

  return {
    metrics: {
      teamMembersCount: podRecruiters.length,
      podCandidatesCount: podCands.length,
      podApplicationsCount: podApps.length,
      pendingApprovalsCount: pendingApps.length,
      approvedCount,
      sentBackCount,
      rejectedCount: rejectedReviewCount,
      shortlistedCount,
      interviewCount,
      selectedCount,
      joinedCount,
      todayInterviewsCount,
      assignedJobsCount: publishedPodJobIds.size,
    },
    teamMembers: podRecruiters,
    recentPendingApprovals,
    pipelineBreakdown: {
      total: podApps.length,
      pendingApprovals: pendingApps.length,
      shortlisted: shortlistedCount,
      interview: interviewCount,
      selected: selectedCount,
      joined: joinedCount,
      rejected: rejectedReviewCount,
    },
  };
}

export async function getFirestoreRecruiterDashboardData(recruiterId: string) {
  const db = requireFirestoreDb();
  const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
  const todayEnd = new Date(new Date().setHours(23, 59, 59, 999));

  const [activeCands, allApps, allJobs, assignSnap, intSnap, actSnapRec, actSnapUsr] =
    await Promise.all([
      listCandidatesByArchived(false),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
      listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
      db
        .collection('recruiterJobAssignments')
        .where('recruiterId', '==', recruiterId)
        .get(),
      db.collection(FIRESTORE_COLLECTIONS.interviews).get(),
      db
        .collection(FIRESTORE_COLLECTIONS.candidateActivities)
        .where('recruiterId', '==', recruiterId)
        .get(),
      db
        .collection(FIRESTORE_COLLECTIONS.candidateActivities)
        .where('userId', '==', recruiterId)
        .get(),
    ]);

  const candMap = new Map(activeCands.map((c) => [String(c.id), c]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));

  const myCands = activeCands.filter(
    (c) =>
      c.sourcingRecruiterId === recruiterId ||
      c.ownerRecruiterId === recruiterId ||
      c.createdById === recruiterId
  );

  const myApps = allApps.filter((a) => {
    if (a.recruiterId === recruiterId) return true;
    const c = a.candidateId ? candMap.get(String(a.candidateId)) : null;
    return Boolean(c && c.sourcingRecruiterId === recruiterId);
  });
  const myAppMap = new Map(myApps.map((a) => [String(a.id), a]));

  const pendingApprovalsCount = myApps.filter(
    (a) => a.reviewStatus === 'PENDING_TL_REVIEW' || a.status === 'Submitted'
  ).length;
  const shortlistedCount = myApps.filter((a) => a.stage === 'SHORTLISTED').length;
  const interviewCount = myApps.filter((a) => a.stage === 'INTERVIEW').length;
  const selectedCount = myApps.filter((a) => a.stage === 'SELECTED').length;
  const joinedCount = myApps.filter((a) => a.stage === 'JOINED').length;
  const rejectedCount = myApps.filter((a) => a.stage === 'REJECTED').length;

  const assignedJobIds = new Set(
    assignSnap.docs.map((d) => String(d.data().jobId || '')).filter(Boolean)
  );
  const publishedAssignedJobs = allJobs
    .filter((j) => j.status === 'PUBLISHED' && assignedJobIds.has(String(j.id)))
    .sort((a, b) => {
      const tb = toDateOrNull(b.publishedAt)?.getTime() ?? 0;
      const ta = toDateOrNull(a.publishedAt)?.getTime() ?? 0;
      return tb - ta;
    });

  const assignedJobs = publishedAssignedJobs.slice(0, 10).map((j) => ({
    id: j.id,
    jobCode: j.jobCode,
    title: j.title,
    department: j.department,
    location: j.location,
    vacancies: j.vacancies,
    workMode: j.workMode,
  }));

  const todayInterviews = intSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .filter((i) => {
      if (!myAppMap.has(String(i.applicationId || ''))) return false;
      const sd = toDateOrNull(i.scheduledAt);
      return Boolean(sd && sd >= todayStart && sd <= todayEnd);
    })
    .sort((a, b) => {
      const ta = toDateOrNull(a.scheduledAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.scheduledAt)?.getTime() ?? 0;
      return ta - tb;
    })
    .map((i) => {
      const app = myAppMap.get(String(i.applicationId));
      const c = app?.candidateId ? candMap.get(String(app.candidateId)) : null;
      const j = app?.jobId ? jobMap.get(String(app.jobId)) : null;
      return {
        ...i,
        application: {
          candidate: c ? { fullName: c.fullName, phone: c.phone, email: c.email } : null,
          job: j ? { title: j.title, jobCode: j.jobCode } : null,
        },
      };
    });

  const recentApplications = [...myApps]
    .sort((a, b) => {
      const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
      const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 5)
    .map((a) => {
      const c = a.candidateId ? candMap.get(String(a.candidateId)) : null;
      const j = a.jobId ? jobMap.get(String(a.jobId)) : null;
      return {
        ...a,
        candidate: c
          ? {
              id: c.id,
              candidateCode: c.candidateCode,
              fullName: c.fullName,
              phone: c.phone,
              email: c.email,
            }
          : null,
        job: j ? { id: j.id, title: j.title, jobCode: j.jobCode } : null,
      };
    });

  const actMap = new Map<string, Record<string, any>>();
  for (const d of [...actSnapRec.docs, ...actSnapUsr.docs]) {
    actMap.set(d.id, { id: d.id, ...d.data() });
  }
  const recentActivities = Array.from(actMap.values())
    .sort((a, b) => {
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 8)
    .map((act) => {
      const c = act.candidateId ? candMap.get(String(act.candidateId)) : null;
      return {
        ...act,
        candidate: c ? { fullName: c.fullName, candidateCode: c.candidateCode } : null,
      };
    });

  return {
    metrics: {
      myCandidatesCount: myCands.length,
      myApplicationsCount: myApps.length,
      pendingApprovalsCount,
      shortlistedCount,
      interviewCount,
      selectedCount,
      joinedCount,
      rejectedCount,
      assignedJobsCount: publishedAssignedJobs.length,
      todayInterviewsCount: todayInterviews.length,
    },
    assignedJobs,
    todayInterviews,
    recentApplications,
    recentActivities,
    pipelineBreakdown: {
      total: myApps.length,
      pendingApprovals: pendingApprovalsCount,
      shortlisted: shortlistedCount,
      interview: interviewCount,
      selected: selectedCount,
      joined: joinedCount,
      rejected: rejectedCount,
    },
  };
}

/* ============================================================================
   2. ADMIN PORTAL DATA, AUDIT LOGS & EMPLOYEE MANAGEMENT
   ============================================================================ */

export async function getFirestoreAdminPortalData(userId: string) {
  const db = requireFirestoreDb();
  const [
    clients,
    activeCands,
    allJobs,
    allUsers,
    appDocs,
    intSnap,
    assessments,
    attSnap,
    payoutSnap,
    repSnap,
    invSnap,
    blogPosts,
    inquiries,
    notifSnap,
    emailTemplates,
    auditSnap,
  ] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 30, db),
    listCandidatesByArchived(false),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
    db.collection(FIRESTORE_COLLECTIONS.interviews).get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.assessments, 30, db),
    db.collection(FIRESTORE_COLLECTIONS.assessmentAttempts).get(),
    db.collection(FIRESTORE_COLLECTIONS.payouts).get(),
    db.collection(FIRESTORE_COLLECTIONS.replacementCases).get(),
    db.collection(FIRESTORE_COLLECTIONS.invoices).get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.blogPosts, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.inquiries, 30, db),
    db.collection(FIRESTORE_COLLECTIONS.notifications).where('userId', '==', userId).get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.emailTemplates, 30, db),
    db.collection(FIRESTORE_COLLECTIONS.auditLogs).get(),
  ]);

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const clientMap = new Map(clients.map((c) => [String(c.id), c]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));

  const sortDesc = (arr: Record<string, any>[], field: string) =>
    [...arr].sort((a, b) => {
      const tb = toDateOrNull(b[field])?.getTime() ?? 0;
      const ta = toDateOrNull(a[field])?.getTime() ?? 0;
      return tb - ta;
    });

  const appsByCand = new Map<string, Record<string, any>[]>();
  appDocs.forEach((a) => {
    const cid = String(a.candidateId || '');
    if (!cid) return;
    if (!appsByCand.has(cid)) appsByCand.set(cid, []);
    appsByCand.get(cid)!.push(a);
  });

  const attemptsByCand = new Map<string, number>();
  attSnap.docs.forEach((d) => {
    const cid = String(d.data().candidateId || '');
    if (cid) attemptsByCand.set(cid, (attemptsByCand.get(cid) || 0) + 1);
  });

  const candidates = sortDesc(activeCands, 'createdAt')
    .slice(0, 1000)
    .map((c) => {
      const cApps = sortDesc(appsByCand.get(String(c.id)) || [], 'appliedAt').map((a) => {
        const j = a.jobId ? jobMap.get(String(a.jobId)) : null;
        const r = a.recruiterId ? userMap.get(String(a.recruiterId)) : null;
        return {
          id: a.id,
          jobId: a.jobId,
          stage: a.stage,
          appliedAt: a.appliedAt,
          updatedAt: a.updatedAt,
          job: j
            ? { id: j.id, title: j.title, jobCode: j.jobCode, department: j.department }
            : null,
          recruiter: r ? { id: r.id, fullName: r.fullName, email: r.email } : null,
        };
      });
      return {
        ...c,
        applications: cApps,
        _count: {
          applications: cApps.length,
          assessmentAttempts: attemptsByCand.get(String(c.id)) || 0,
        },
      };
    });

  const jobs = sortDesc(allJobs, 'createdAt')
    .slice(0, 1000)
    .map((j) => {
      const c = j.clientId ? clientMap.get(String(j.clientId)) : null;
      const cb = j.createdById ? userMap.get(String(j.createdById)) : null;
      return {
        ...j,
        client: c || null,
        createdBy: cb
          ? { id: cb.id, fullName: cb.fullName, email: cb.email, role: cb.role }
          : null,
      };
    });

  const recruiterRoles = new Set([
    'RECRUITER',
    'FREELANCE_RECRUITER',
    'TEAM_LEADER',
    'ADMIN',
    'SUPER_ADMIN',
    'SUB_ADMIN',
  ]);
  const recruiters = sortDesc(
    allUsers.filter((u) => recruiterRoles.has(String(u.role))),
    'createdAt'
  ).map((u) => {
    const tl = u.teamLeaderId ? userMap.get(String(u.teamLeaderId)) : null;
    return {
      id: u.id,
      email: u.email,
      fullName: u.fullName,
      role: u.role,
      phone: u.phone ?? null,
      isActive: u.isActive,
      createdAt: u.createdAt,
      recruiterId: u.recruiterId ?? null,
      recruiterType: u.recruiterType ?? null,
      teamLeaderId: u.teamLeaderId ?? null,
      teamLeader: tl ? { id: tl.id, fullName: tl.fullName, email: tl.email } : null,
    };
  });

  const docsData = (snap: FirebaseFirestore.QuerySnapshot) =>
    snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);

  const interviews = sortDesc(docsData(intSnap), 'scheduledAt').slice(0, 500);
  const sortedAssessments = sortDesc(assessments, 'createdAt');
  const attempts = sortDesc(docsData(attSnap), 'submittedAt').slice(0, 500);
  const payouts = sortDesc(docsData(payoutSnap), 'createdAt').slice(0, 500);
  const replacements = sortDesc(docsData(repSnap), 'requestedAt').slice(0, 500);
  const invoices = sortDesc(docsData(invSnap), 'billingDate').slice(0, 500);
  const sortedBlogPosts = sortDesc(blogPosts, 'createdAt');
  const sortedInquiries = sortDesc(inquiries, 'createdAt').slice(0, 500);
  const notifications = sortDesc(docsData(notifSnap), 'createdAt').slice(0, 100);
  const sortedTemplates = sortDesc(emailTemplates, 'updatedAt');

  const auditLogs = sortDesc(docsData(auditSnap), 'createdAt')
    .slice(0, 500)
    .map((log) => {
      const u = log.userId ? userMap.get(String(log.userId)) : null;
      return {
        ...log,
        user: u ? { id: u.id, fullName: u.fullName, email: u.email, role: u.role } : null,
      };
    });

  return {
    clients: sortDesc(clients, 'createdAt'),
    candidates,
    jobs,
    recruiters,
    interviews,
    assessments: sortedAssessments,
    attempts,
    payouts,
    replacements,
    invoices,
    blogPosts: sortedBlogPosts,
    inquiries: sortedInquiries,
    notifications,
    emailTemplates: sortedTemplates,
    auditLogs,
  };
}

export async function listFirestoreAuditLogs(params: {
  page: number;
  limit: number;
  search: string;
  action: string;
  performedBy: string;
  assignedTo: string;
  startDate: string;
  endDate: string;
  sortBy: string;
  moduleParam: string;
}) {
  const db = requireFirestoreDb();
  const [auditSnap, allUsers] = await Promise.all([
    db.collection(FIRESTORE_COLLECTIONS.auditLogs).get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
  ]);

  const allUserMap = new Map(allUsers.map((u) => [String(u.id), u]));

  let searchCandIds: Set<string> | null = null;
  if (params.search) {
    const q = params.search.toLowerCase();
    const candSnap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .select('fullName', 'name', 'candidateCode')
      .get();
    searchCandIds = new Set<string>();
    candSnap.docs.forEach((d) => {
      const data = d.data();
      if (
        String(data.fullName || '').toLowerCase().includes(q) ||
        String(data.name || '').toLowerCase().includes(q) ||
        String(data.candidateCode || '').toLowerCase().includes(q) ||
        d.id.toLowerCase().includes(q)
      ) {
        if (searchCandIds!.size < 300) searchCandIds!.add(d.id);
      }
    });
  }

  let assignedCandIds: Set<string> | null = null;
  if (params.assignedTo && params.assignedTo !== 'ALL') {
    const [ownerSnap, sourcingSnap] = await Promise.all([
      db
        .collection(FIRESTORE_COLLECTIONS.candidates)
        .where('ownerRecruiterId', '==', params.assignedTo)
        .select('ownerRecruiterId')
        .get(),
      db
        .collection(FIRESTORE_COLLECTIONS.candidates)
        .where('sourcingRecruiterId', '==', params.assignedTo)
        .select('sourcingRecruiterId')
        .get(),
    ]);
    assignedCandIds = new Set<string>();
    ownerSnap.docs.forEach((d) => {
      if (assignedCandIds!.size < 300) assignedCandIds!.add(d.id);
    });
    sourcingSnap.docs.forEach((d) => {
      if (assignedCandIds!.size < 300) assignedCandIds!.add(d.id);
    });
  }

  const startMs = params.startDate
    ? new Date(
        params.startDate.includes('T')
          ? params.startDate
          : `${params.startDate}T00:00:00.000Z`
      ).getTime()
    : NaN;
  const endMs = params.endDate
    ? new Date(
        params.endDate.includes('T')
          ? params.endDate
          : `${params.endDate}T23:59:59.999Z`
      ).getTime()
    : NaN;

  const actionGroups: Record<string, string[]> = {
    CANDIDATE_ASSIGNED: ['ASSIGN_CANDIDATE_RECRUITER', 'OWNER_ASSIGNED'],
    CANDIDATE_REASSIGNED: ['REASSIGN_CANDIDATE_RECRUITER', 'TRANSFER_CANDIDATE_RECRUITER'],
    CANDIDATE_TRANSFERRED: ['TRANSFER_CANDIDATE_RECRUITER'],
    CANDIDATE_CREATED: ['CREATE_CANDIDATE', 'PUBLIC_FORM_SUBMITTED', 'Candidate Created'],
    CANDIDATE_UPDATED: ['UPDATE_CANDIDATE', 'UPDATE_APPLICATION_STAGE', 'Status Changed'],
    BULK_CANDIDATE_IMPORT: ['BULK_CANDIDATE_IMPORT'],
  };
  const allowedActions =
    params.action && params.action !== 'ALL'
      ? new Set(actionGroups[params.action] || [params.action])
      : null;

  const filtered = auditSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .filter((log) => {
      const ts = toDateOrNull(log.createdAt)?.getTime() ?? 0;
      if (Number.isFinite(startMs) && ts < startMs) return false;
      if (Number.isFinite(endMs) && ts > endMs) return false;
      if (params.moduleParam && params.moduleParam !== 'ALL' && log.module !== params.moduleParam) {
        return false;
      }
      if (allowedActions && !allowedActions.has(String(log.action))) return false;
      if (params.performedBy && params.performedBy !== 'ALL' && log.userId !== params.performedBy) {
        return false;
      }
      if (params.search && searchCandIds) {
        const q = params.search.toLowerCase();
        const hitEntityId = searchCandIds.has(String(log.entityId || ''));
        const hitEntity = String(log.entity || '').toLowerCase().includes(q);
        const hitAction = String(log.action || '').toLowerCase().includes(q);
        if (!hitEntityId && !hitEntity && !hitAction) return false;
      }
      if (params.assignedTo && params.assignedTo !== 'ALL' && assignedCandIds) {
        const nv: any = log.newValue && typeof log.newValue === 'object' ? log.newValue : null;
        const ov: any = log.oldValue && typeof log.oldValue === 'object' ? log.oldValue : null;
        if (
          !assignedCandIds.has(String(log.entityId || '')) &&
          nv?.ownerRecruiterId !== params.assignedTo &&
          ov?.ownerRecruiterId !== params.assignedTo
        ) {
          return false;
        }
      }
      return true;
    })
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      if (params.sortBy === 'oldest') {
        return ta - tb || String(a.id).localeCompare(String(b.id));
      }
      return tb - ta || String(b.id).localeCompare(String(a.id));
    });

  const total = filtered.length;
  const skip = (params.page - 1) * params.limit;
  const rawLogs = filtered.slice(skip, skip + params.limit).map((log) => {
    const u = log.userId ? allUserMap.get(String(log.userId)) : null;
    return {
      ...log,
      user: u ? { id: u.id, fullName: u.fullName, email: u.email, role: u.role } : null,
    };
  });

  const candidateIdSet = new Set<string>();
  rawLogs.forEach((log: any) => {
    const isCand =
      log.module === 'CANDIDATES' ||
      (log.entity && String(log.entity).toLowerCase().includes('candidate'));
    if (isCand && log.entityId && String(log.entityId).length > 5 && !String(log.entityId).startsWith('batch-')) {
      candidateIdSet.add(String(log.entityId));
    }
    const nv = log.newValue as any;
    const ov = log.oldValue as any;
    if (nv?.candidateId) candidateIdSet.add(String(nv.candidateId));
    if (ov?.candidateId) candidateIdSet.add(String(ov.candidateId));
  });

  const candMap = await fetchDocsByIds<Record<string, any>>(
    FIRESTORE_COLLECTIONS.candidates,
    Array.from(candidateIdSet),
    db
  );
  const resolvedCandidates = Array.from(candMap.values()).map((c) => ({
    id: c.id,
    candidateCode: c.candidateCode,
    fullName: c.fullName,
    name: c.name,
    ownerRecruiterId: c.ownerRecruiterId ?? null,
  }));

  const resolvedUsers = allUsers.map((u) => ({
    id: u.id,
    fullName: u.fullName,
    email: u.email,
    role: u.role,
  }));

  const allRecruiters = allUsers
    .filter(
      (u) =>
        (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') &&
        u.isActive !== false
    )
    .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')))
    .map((u) => ({ id: u.id, fullName: u.fullName, email: u.email }));

  const activeUsers = allUsers
    .filter((u) => u.isActive !== false)
    .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')))
    .map((u) => ({ id: u.id, fullName: u.fullName, email: u.email, role: u.role }));

  return {
    total,
    rawLogs,
    resolvedCandidates,
    resolvedUsers,
    allRecruiters,
    allUsers: activeUsers,
  };
}

export async function createFirestoreEmployeeUserAtomic(params: {
  email: string;
  passwordHash: string;
  fullName: string;
  role: string;
  phone?: string;
  teamLeaderId: string | null;
  permissions: string[];
  rawSetupToken: string | null;
  tokenHash: string | null;
  tokenExpiry: Date | null;
  assignedRecruiterIds?: string[];
}): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const isRecruiterRole =
    params.role === 'RECRUITER' || params.role === 'FREELANCE_RECRUITER';
  const recruiterId = isRecruiterRole ? await generateFirestoreRecruiterCode(db) : null;
  const recruiterType =
    params.role === 'FREELANCE_RECRUITER'
      ? 'FREELANCER'
      : params.role === 'RECRUITER'
        ? 'INTERNAL'
        : null;

  const userId = randomUUID();

  const createdUser = await runFirestoreTransaction(async (tx) => {
    const userDoc = await createFirestoreModelDoc<Record<string, any>>(
      'user',
      {
        id: userId,
        email: params.email,
        passwordHash: params.passwordHash,
        fullName: params.fullName,
        role: params.role,
        phone: params.phone || null,
        recruiterId,
        recruiterType,
        teamLeaderId: params.teamLeaderId,
        permissions: params.permissions,
        mustSetPassword: true,
        resetPasswordToken: params.tokenHash,
        resetPasswordExpires: params.tokenExpiry ? params.tokenExpiry.toISOString() : null,
        isActive: true,
      },
      { db, tx }
    );

    if (isRecruiterRole) {
      await createFirestoreModelDoc(
        'recruiterPermission',
        {
          id: randomUUID(),
          recruiterId: userId,
          dashboard: true,
          candidates: true,
          jobs: true,
          applications: true,
          interviews: true,
          payouts: params.role === 'FREELANCE_RECRUITER',
          reports: false,
          settings: false,
        },
        { db, tx }
      );
    }

    return userDoc;
  }, db);

  if (
    params.role === 'SUB_ADMIN' &&
    Array.isArray(params.assignedRecruiterIds) &&
    params.assignedRecruiterIds.length > 0
  ) {
    const batch = db.batch();
    for (const rid of params.assignedRecruiterIds) {
      const ref = db.collection(FIRESTORE_COLLECTIONS.users).doc(rid);
      batch.update(ref, { subAdminId: userId, updatedAt: new Date().toISOString() });
    }
    await batch.commit();
  }

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.users);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.recruiterPermissions);

  return {
    id: createdUser.id,
    email: createdUser.email,
    fullName: createdUser.fullName,
    role: createdUser.role,
    phone: createdUser.phone,
    recruiterId: createdUser.recruiterId,
    recruiterType: createdUser.recruiterType,
    teamLeaderId: createdUser.teamLeaderId,
    permissions: createdUser.permissions || [],
    subAdminId: createdUser.subAdminId ?? null,
    isActive: createdUser.isActive,
    createdAt: createdUser.createdAt,
  };
}

export async function listFirestoreEmployeeUsers(): Promise<Record<string, any>[]> {
  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    15
  );
  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const allowed = new Set([
    'ADMIN',
    'SUPER_ADMIN',
    'SUB_ADMIN',
    'TEAM_LEADER',
    'RECRUITER',
    'FREELANCE_RECRUITER',
  ]);

  return allUsers
    .filter((u) => allowed.has(String(u.role)))
    .sort((a, b) => {
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .map((u) => {
      const tl = u.teamLeaderId ? userMap.get(String(u.teamLeaderId)) : null;
      const assignedRecruiters = allUsers
        .filter((child) => child.subAdminId === u.id)
        .map((c) => ({
          id: c.id,
          fullName: c.fullName,
          recruiterId: c.recruiterId ?? null,
          email: c.email,
          isActive: c.isActive,
        }));

      return {
        id: u.id,
        email: u.email,
        fullName: u.fullName,
        role: u.role,
        phone: u.phone ?? null,
        isActive: u.isActive,
        mfaEnabled: Boolean(u.mfaEnabled),
        recruiterId: u.recruiterId ?? null,
        recruiterType: u.recruiterType ?? null,
        teamLeaderId: u.teamLeaderId ?? null,
        teamLeader: tl ? { id: tl.id, fullName: tl.fullName, email: tl.email } : null,
        permissions: u.permissions || [],
        subAdminId: u.subAdminId ?? null,
        assignedRecruiters,
        createdAt: u.createdAt,
      };
    });
}

export async function updateFirestoreEmployeeUserAtomic(
  id: string,
  parsed: {
    fullName?: string;
    email?: string;
    phone?: string | null;
    role?: string;
    isActive?: boolean;
    permissions?: string[];
    assignedRecruiterIds?: string[];
  },
  existingUser: Record<string, any>
): Promise<Record<string, any>> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(id, 'userId');

  if (parsed.assignedRecruiterIds !== undefined) {
    const prevAssigned = await db
      .collection(FIRESTORE_COLLECTIONS.users)
      .where('subAdminId', '==', safeId)
      .get();
    const nowIso = new Date().toISOString();
    const batch = db.batch();
    prevAssigned.docs.forEach((d) => batch.update(d.ref, { subAdminId: null, updatedAt: nowIso }));
    for (const rid of parsed.assignedRecruiterIds) {
      batch.update(db.collection(FIRESTORE_COLLECTIONS.users).doc(rid), {
        subAdminId: safeId,
        updatedAt: nowIso,
      });
    }
    await batch.commit();
  }

  const patch: Record<string, any> = {
    ...(parsed.fullName ? { fullName: parsed.fullName } : {}),
    ...(parsed.email ? { email: parsed.email } : {}),
    ...(parsed.phone !== undefined ? { phone: parsed.phone } : {}),
    ...(parsed.role ? { role: parsed.role } : {}),
    ...(parsed.isActive !== undefined ? { isActive: parsed.isActive } : {}),
    ...(parsed.permissions !== undefined ? { permissions: parsed.permissions } : {}),
  };

  const skipUnique = ['recruiterId'];
  if (!parsed.email || parsed.email === String(existingUser.email || '').toLowerCase()) {
    skipUnique.push('email');
  }

  const updated = await updateFirestoreModelDoc<Record<string, any>>('user', safeId, patch, {
    db,
    skipUniqueFields: skipUnique,
  });

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.users);
  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    15,
    db
  );
  const assignedRecruiters = allUsers
    .filter((child) => child.subAdminId === safeId)
    .map((c) => ({
      id: c.id,
      fullName: c.fullName,
      recruiterId: c.recruiterId ?? null,
      email: c.email,
      isActive: c.isActive,
    }));

  return {
    id: updated.id,
    email: updated.email,
    fullName: updated.fullName,
    role: updated.role,
    phone: updated.phone ?? null,
    isActive: updated.isActive,
    permissions: updated.permissions || [],
    subAdminId: updated.subAdminId ?? null,
    assignedRecruiters,
  };
}

export async function deleteFirestoreEmployeeUserCascade(id: string): Promise<void> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(id, 'userId');
  const nowIso = new Date().toISOString();

  const candFields = [
    'createdById',
    'ownerRecruiterId',
    'sourcingRecruiterId',
    'archivedById',
    'teamLeaderId',
    'userId',
  ];

  const [actSnap, tlSnap, rtSnap, notifSnap, permSnap, ...candSnaps] = await Promise.all([
    db.collection(FIRESTORE_COLLECTIONS.candidateActivities).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidateTimelines).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.refreshTokens).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.notifications).where('userId', '==', safeId).get(),
    db.collection(FIRESTORE_COLLECTIONS.recruiterPermissions).where('recruiterId', '==', safeId).get(),
    ...candFields.map((f) =>
      db.collection(FIRESTORE_COLLECTIONS.candidates).where(f, '==', safeId).get()
    ),
  ]);

  const candPatches = new Map<string, Record<string, any>>();
  candFields.forEach((field, idx) => {
    candSnaps[idx].docs.forEach((d) => {
      const existing = candPatches.get(d.id) || {};
      existing[field] = null;
      existing.updatedAt = nowIso;
      candPatches.set(d.id, existing);
    });
  });

  const entries = Array.from(candPatches.entries());
  for (let i = 0; i < entries.length; i += 400) {
    const batch = db.batch();
    entries.slice(i, i + 400).forEach(([cid, patch]) => {
      batch.update(db.collection(FIRESTORE_COLLECTIONS.candidates).doc(cid), patch);
    });
    await batch.commit();
  }

  for (let i = 0; i < actSnap.docs.length; i += 400) {
    const batch = db.batch();
    actSnap.docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, { userId: null }));
    await batch.commit();
  }
  for (let i = 0; i < tlSnap.docs.length; i += 400) {
    const batch = db.batch();
    tlSnap.docs.slice(i, i + 400).forEach((d) => batch.update(d.ref, { userId: null }));
    await batch.commit();
  }

  await deleteRefsInBatches(
    [
      ...rtSnap.docs.map((d) => d.ref),
      ...notifSnap.docs.map((d) => d.ref),
      ...permSnap.docs.map((d) => d.ref),
    ],
    db
  );

  await deleteFirestoreModelDoc('user', safeId, db);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.users);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.recruiterPermissions);
}

export async function resetFirestoreEmployeeCredentialsAtomic(params: {
  userId: string;
  passwordHash: string;
  tokenHash: string;
  tokenExpiry: Date;
}): Promise<void> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(params.userId, 'userId');
  const rtSnap = await db
    .collection(FIRESTORE_COLLECTIONS.refreshTokens)
    .where('userId', '==', safeId)
    .get();
  await deleteRefsInBatches(
    rtSnap.docs.map((d) => d.ref),
    db
  );

  await updateFirestoreModelDoc(
    'user',
    safeId,
    {
      passwordHash: params.passwordHash,
      mustSetPassword: true,
      resetPasswordToken: params.tokenHash,
      resetPasswordExpires: params.tokenExpiry.toISOString(),
      failedLoginAttempts: 0,
      lockUntil: null,
    },
    { db, skipUniqueFields: ['email', 'recruiterId'] }
  );
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.users);
}
