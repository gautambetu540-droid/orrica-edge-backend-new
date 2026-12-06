import { Request, Response, NextFunction } from 'express';
import { prisma } from '../prisma/client';
import { sendSuccess } from '../utils/response';
import { maskEmail, maskPhone } from '../utils/masking';
import { buildSubAdminCandidateFilter, getSubAdminAssignedScope } from '../utils/subAdminScoping';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import {
  getFirestoreAdminDashboardData,
  getFirestoreGeneralDashboardStats,
  getFirestoreRecruiterDashboardData,
  getFirestoreTLDashboardData,
} from '../repositories/firestoreDashboardAdminRepository';

interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

const DASHBOARD_CACHE_TTL_MS = 25 * 1000; // 25 seconds high-performance TTL
const statsCache = new Map<string, CacheEntry<any>>();

export function invalidateDashboardCache(): void {
  statsCache.clear();
}


/**
 * 1. Legacy/General Dashboard Stats (Real DB Calculations, No Mock Data, No Payouts)
 * Route: GET /api/dashboard/stats
 */
export const getDashboardStats = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const { range = '30d' } = req.query;

    let dateFilter: Date | undefined;
    if (range === 'today') dateFilter = new Date(new Date().setHours(0, 0, 0, 0));
    else if (range === '7d') dateFilter = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    else if (range === '30d') dateFilter = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    else if (range === '3m') dateFilter = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000);

    if (shouldReadFromFirestore('dashboard')) {
      const stats = await getFirestoreGeneralDashboardStats(dateFilter);
      const totalForRate = Math.max(stats.totalApplications, 1);
      const interviewConversion = Math.round((stats.interviewApplications / totalForRate) * 100);
      const joiningConversion = Math.round((stats.joinedCount / totalForRate) * 100);
      const screeningRatio = Math.round((stats.screenedApplications / totalForRate) * 100);

      sendSuccess(res, {
        metrics: {
          totalCandidates: stats.totalCandidates,
          archivedCandidates: stats.archivedCandidates,
          candidateArchiveCount: stats.archivedCandidates,
          activeCandidates: stats.activeCandidates,
          newCandidates: stats.newCandidates,
          rejectedCandidates: stats.rejectedCandidates,
          activeJobs: stats.activeJobs,
          closedJobs: stats.closedJobs,
          totalApplications: stats.totalApplications,
          shortlistedCount: stats.shortlistedCount,
          selectedCount: stats.selectedCount,
          joinedCount: stats.joinedCount,
          interviewsCount: stats.interviewsCount,
          pendingAssessments: stats.pendingAssessments,
          pendingOnboarding: stats.pendingOnboarding,
          totalClients: stats.totalClients,
          pendingInquiries: stats.pendingInquiries,
          pendingPayoutsAmount: 0,
          totalPayoutClaims: 0,
          interviewConversionRate: interviewConversion + '%',
          joiningConversionRate: joiningConversion + '%',
          screeningRatio: screeningRatio + '%',
          candidateGeography: stats.locationRows,
          noticePeriodDistribution: stats.noticeRows,
        },
        recentApplications: stats.recentApplications,
      });
      return;
    }

    const appliedFilter = dateFilter ? { appliedAt: { gte: dateFilter } } : {};

    const [
      totalCandidates,
      activeCandidates,
      newCandidates,
      rejectedCandidates,
      archivedCandidates,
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
      interviewApplications,
      screenedApplications,
      locationRows,
      noticeRows,
    ] = await Promise.all([
      prisma.candidate.count({ where: { isArchived: false } }),
      prisma.candidate.count({ where: { isArchived: false, status: { notIn: ['REJECTED', 'DROPPED', 'Rejected', 'Not Interested', 'Not Eligible', 'Withdrawn'] } } }),
      prisma.candidate.count({ where: { isArchived: false, status: { in: ['NEW', 'New'] } } }),
      prisma.candidate.count({ where: { isArchived: false, status: { in: ['REJECTED', 'Rejected'] } } }),
      prisma.candidate.count({ where: { isArchived: true } }),

      prisma.job.count({ where: { status: 'PUBLISHED' } }),
      prisma.job.count({ where: { status: { in: ['CLOSED', 'ARCHIVED'] } } }),
      prisma.application.count({ where: appliedFilter }),
      prisma.application.count({ where: { stage: 'SHORTLISTED', ...appliedFilter } }),
      prisma.application.count({ where: { stage: 'SELECTED', ...appliedFilter } }),
      prisma.application.count({ where: { stage: 'JOINED', ...appliedFilter } }),
      prisma.interview.count({ where: dateFilter ? { scheduledAt: { gte: dateFilter } } : {} }),
      prisma.application.count({ where: { stage: 'ASSESSMENT', ...appliedFilter } }),
      prisma.application.count({ where: { stage: { in: ['SELECTED', 'OFFERED'] }, ...appliedFilter } }),
      prisma.client.count({ where: { status: 'ACTIVE' } }),
      prisma.inquiry.count({ where: { status: 'NEW' } }),
      prisma.application.count({ where: { stage: 'INTERVIEW', ...appliedFilter } }),
      prisma.application.count({ where: { stage: { in: ['SCREENING', 'ASSESSMENT'] }, ...appliedFilter } }),
      prisma.candidate.groupBy({ by: ['location'], _count: { _all: true }, where: { location: { not: '' } }, orderBy: { _count: { location: 'desc' } }, take: 5 }),
      prisma.candidate.groupBy({ by: ['noticePeriodDays'], _count: { _all: true }, orderBy: { _count: { noticePeriodDays: 'desc' } }, take: 10 }),
    ]);

    const totalForRate = Math.max(totalApplications, 1);
    const interviewConversion = Math.round((interviewApplications / totalForRate) * 100);
    const joiningConversion = Math.round((joinedCount / totalForRate) * 100);
    const screeningRatio = Math.round((screenedApplications / totalForRate) * 100);

    const recentApplications = await prisma.application.findMany({
      take: 6,
      orderBy: { appliedAt: 'desc' },
      include: {
        job: { select: { title: true, jobCode: true } },
        candidate: { select: { fullName: true, email: true, location: true } },
      },
    });

    sendSuccess(res, {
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
        interviewConversionRate: interviewConversion + '%',
        joiningConversionRate: joiningConversion + '%',
        screeningRatio: screeningRatio + '%',
        candidateGeography: locationRows.map((r) => ({ location: r.location || 'Not specified', count: r._count?._all ?? 0 })),
        noticePeriodDistribution: noticeRows.map((r) => ({ noticePeriodDays: r.noticePeriodDays, count: r._count._all })),
      },
      recentApplications,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 2. Admin Dashboard (Phases 17 & 19)
 * Route: GET /api/dashboard/admin
 * Real aggregated database counts across candidates, jobs, applications, team members.
 */
export const getAdminDashboard = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
    const todayEnd = new Date(new Date().setHours(23, 59, 59, 999));

    const isSubAdmin = req.user?.role === 'SUB_ADMIN';
    const subAdminUserId = req.user?.userId || '';

    if (shouldReadFromFirestore('dashboard')) {
      const data = await getFirestoreAdminDashboardData({ isSubAdmin, subAdminUserId });
      const recentApplications = data.recentApplicationsRaw.map((app: any) => ({
        ...app,
        candidate: app.candidate
          ? {
              ...app.candidate,
              email: isSubAdmin ? maskEmail(app.candidate.email) : app.candidate.email,
              phone: isSubAdmin ? maskPhone(app.candidate.phone) : app.candidate.phone,
            }
          : null,
      }));
      const totalForRate = Math.max(data.totalApplications, 1);
      const interviewConversion = Math.round((data.interviewCount / totalForRate) * 100);
      const joiningConversion = Math.round((data.joinedCount / totalForRate) * 100);
      const screeningRatio = Math.round(((data.totalApplications - data.pendingTLReviews) / totalForRate) * 100);
      const interviewToOfferRatio = Math.round((data.selectedCount / Math.max(data.interviewCount, 1)) * 100);
      const joiningRatio = Math.round((data.joinedCount / Math.max(data.selectedCount, 1)) * 100);

      sendSuccess(res, {
        metrics: {
          totalCandidates: data.totalCandidates,
          candidateTalentPool: data.totalCandidates,
          archivedCandidates: data.archivedCandidates,
          candidateArchiveCount: data.archivedCandidates,
          activeCandidates: data.activeCandidates,
          newCandidates: data.newCandidates,
          activeJobs: data.activeJobs,
          activeMandates: data.activeJobs,
          closedJobs: data.closedJobs,
          totalApplications: data.totalApplications,
          pendingTLReviews: data.pendingTLReviews,
          shortlistedCount: data.shortlistedCount,
          interviewCount: data.interviewCount,
          selectedCount: data.selectedCount,
          offersInPlay: data.selectedCount,
          joinedCount: data.joinedCount,
          confirmedPlacements: data.joinedCount,
          rejectedCount: data.rejectedCount,
          activeRecruiters: data.activeRecruiters,
          recruitersCount: data.activeRecruiters,
          activeTeamLeaders: data.activeTeamLeaders,
          teamLeadersCount: data.activeTeamLeaders,
          todayInterviewsCount: data.todayInterviewsCount,
          interviewsToday: data.todayInterviewsCount,
          totalInterviews: data.totalInterviews,
          interviewConversionRate: `${interviewConversion}%`,
          joiningConversionRate: `${joiningConversion}%`,
          screeningRatio: `${screeningRatio}%`,
          screeningPercentage: `${screeningRatio}%`,
          interviewToOfferRatio: `${interviewToOfferRatio}%`,
          interviewOfferRate: `${interviewToOfferRatio}%`,
          joiningRatio: `${joiningRatio}%`,
        },
        pipelineBreakdown: {
          totalApplications: data.totalApplications,
          pendingReview: data.pendingTLReviews,
          shortlisted: data.shortlistedCount,
          interview: data.interviewCount,
          selected: data.selectedCount,
          joined: data.joinedCount,
          rejected: data.rejectedCount,
        },
        candidateGeography: data.locationRows.map((r) => ({
          location: r.location || 'Not specified',
          count: r.count ?? 0,
        })),
        noticePeriodDistribution: data.noticeRows.map((r) => ({
          noticePeriodDays: r.noticePeriodDays,
          count: r.count ?? 0,
        })),
        recentApplications,
        subAdminInfo: data.subAdminInfo,
      });
      return;
    }

    let candidateWhere: any = { isArchived: false };
    let candidateArchiveWhere: any = { isArchived: true };
    let assignedRecruitersData: any[] = [];
    let subAdminInfo: any = null;

    if (isSubAdmin) {
      const subAdminFilter = await buildSubAdminCandidateFilter(subAdminUserId);
      candidateWhere = {
        isArchived: false,
        AND: [subAdminFilter],
      };
      candidateArchiveWhere = {
        isArchived: true,
        AND: [subAdminFilter],
      };

      const [assignedList, subAdminUser] = await Promise.all([
        prisma.user.findMany({
          where: {
            OR: [
              { subAdminId: subAdminUserId },
              { teamLeaderId: subAdminUserId },
            ],
            isActive: true,
          },
          select: {
            id: true,
            fullName: true,
            recruiterId: true,
            email: true,
            isActive: true,
            _count: {
              select: {
                sourcedCandidates: true,
              },
            },
          },
          orderBy: { fullName: 'asc' },
        }),
        prisma.user.findUnique({
          where: { id: subAdminUserId },
          select: { fullName: true, email: true },
        }),
      ]);

      assignedRecruitersData = assignedList;
      subAdminInfo = {
        name: subAdminUser?.fullName || 'Sub-admin',
        recruiterCount: assignedRecruitersData.length,
        assignedRecruiters: assignedRecruitersData.map((r) => ({
          id: r.id,
          name: r.fullName,
          fullName: r.fullName,
          recruiterId: r.recruiterId,
          email: r.email,
          isActive: r.isActive,
          candidatesCount: r._count?.sourcedCandidates || 0,
        })),
      };
    }

    const [
      totalCandidates,
      activeCandidates,
      newCandidates,
      archivedCandidates,
      activeJobs,
      closedJobs,
      totalApplications,
      pendingTLReviews,
      shortlistedCount,
      interviewCount,
      selectedCount,
      joinedCount,
      rejectedCount,
      activeRecruiters,
      activeTeamLeaders,
      todayInterviewsCount,
      totalInterviews,
      recentApplicationsRaw,
      locationRows,
      noticeRows,
    ] = await Promise.all([
      prisma.candidate.count({ where: candidateWhere }),
      prisma.candidate.count({ where: { ...candidateWhere, status: { notIn: ['REJECTED', 'DROPPED', 'Rejected', 'Not Interested', 'Not Eligible', 'Withdrawn'] } } }),
      prisma.candidate.count({ where: { ...candidateWhere, status: { in: ['NEW', 'New'] } } }),
      prisma.candidate.count({ where: candidateArchiveWhere }),
      prisma.job.count({ where: { status: 'PUBLISHED' } }),
      prisma.job.count({ where: { status: { in: ['CLOSED', 'ARCHIVED'] } } }),
      prisma.application.count(),
      prisma.application.count({ where: { reviewStatus: 'PENDING_TL_REVIEW' } }),
      prisma.application.count({ where: { stage: 'SHORTLISTED' } }),
      prisma.application.count({ where: { stage: 'INTERVIEW' } }),
      prisma.application.count({ where: { stage: 'SELECTED' } }),
      prisma.application.count({ where: { stage: 'JOINED' } }),
      prisma.application.count({ where: { stage: 'REJECTED' } }),
      isSubAdmin ? Promise.resolve(assignedRecruitersData.length) : prisma.user.count({ where: { role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] }, isActive: true } }),
      isSubAdmin ? Promise.resolve(0) : prisma.user.count({ where: { role: 'TEAM_LEADER', isActive: true } }),

      prisma.interview.count({ where: { scheduledAt: { gte: todayStart, lte: todayEnd } } }),
      prisma.interview.count(),
      prisma.application.findMany({
        take: 6,
        orderBy: { appliedDate: 'desc' },
        include: {
          job: { select: { id: true, title: true, jobCode: true, department: true } },
          candidate: { select: { id: true, fullName: true, email: true, phone: true, candidateCode: true } },
          recruiter: { select: { id: true, fullName: true, email: true } },
          teamLeader: { select: { id: true, fullName: true, email: true } },
        },
      }),
      prisma.candidate.groupBy({
        by: ['location'],
        _count: { _all: true },
        where: { ...candidateWhere, location: { not: '' } },
        orderBy: { _count: { location: 'desc' } },
        take: 5,
      }),
      prisma.candidate.groupBy({
        by: ['noticePeriodDays'],
        _count: { _all: true },
        where: candidateWhere,
        orderBy: { _count: { noticePeriodDays: 'desc' } },
        take: 8,
      }),
    ]);

    const recentApplications = recentApplicationsRaw.map((app) => ({
      ...app,
      candidate: app.candidate
        ? {
            ...app.candidate,
            email: isSubAdmin ? maskEmail(app.candidate.email) : app.candidate.email,
            phone: isSubAdmin ? maskPhone(app.candidate.phone) : app.candidate.phone,
          }
        : null,
    }));

    const totalForRate = Math.max(totalApplications, 1);
    const interviewConversion = Math.round((interviewCount / totalForRate) * 100);
    const joiningConversion = Math.round((joinedCount / totalForRate) * 100);
    const screeningRatio = Math.round(((totalApplications - pendingTLReviews) / totalForRate) * 100);
    const interviewToOfferRatio = Math.round((selectedCount / Math.max(interviewCount, 1)) * 100);
    const joiningRatio = Math.round((joinedCount / Math.max(selectedCount, 1)) * 100);

    sendSuccess(res, {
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
      candidateGeography: locationRows.map((r) => ({
        location: r.location || 'Not specified',
        count: r._count?._all ?? 0,
      })),
      noticePeriodDistribution: noticeRows.map((r) => ({
        noticePeriodDays: r.noticePeriodDays,
        count: r._count?._all ?? 0,
      })),
      recentApplications,
      subAdminInfo,
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 3. Team Leader Dashboard (Phase 18)
 * Route: GET /api/dashboard/tl and GET /api/team-leader/dashboard
 * Real pod-scoped metrics for authenticated TL and their assigned recruiters.
 */
export const getTLDashboard = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const user = req.user!;
    const tlId = user.role === 'TEAM_LEADER' ? user.userId : (req.query.teamLeaderId ? String(req.query.teamLeaderId) : user.userId);

    if (shouldReadFromFirestore('dashboard')) {
      const data = await getFirestoreTLDashboardData(tlId);
      sendSuccess(res, {
        metrics: {
          teamMembersCount: data.podRecruiters.length,
          podCandidatesCount: data.podCandidatesCount,
          podApplicationsCount: data.podApplicationsCount,
          pendingApprovalsCount: data.pendingApprovalsCount,
          approvedCount: data.approvedCount,
          sentBackCount: data.sentBackCount,
          rejectedCount: data.rejectedCount,
          shortlistedCount: data.shortlistedCount,
          interviewCount: data.interviewCount,
          selectedCount: data.selectedCount,
          joinedCount: data.joinedCount,
          todayInterviewsCount: data.todayInterviewsCount,
          assignedJobsCount: data.assignedJobsCount,
        },
        teamMembers: data.podRecruiters,
        recentPendingApprovals: data.recentPendingApprovals,
        pipelineBreakdown: {
          total: data.podApplicationsCount,
          pendingApprovals: data.pendingApprovalsCount,
          shortlisted: data.shortlistedCount,
          interview: data.interviewCount,
          selected: data.selectedCount,
          joined: data.joinedCount,
          rejected: data.rejectedCount,
        },
      });
      return;
    }

    // 1. Identify recruiters in this TL's pod
    const select = {
      id: true,
      fullName: true,
      email: true,
      phone: true,
      recruiterType: true,
      avatarUrl: true,
      createdAt: true,
      _count: {
        select: {
          sourcedCandidates: true,
          assignedApplications: true,
        },
      },
    };

    const podRecruiters = await prisma.user.findMany({
      where: {
        teamLeaderId: tlId,
        role: { in: ['RECRUITER', 'FREELANCE_RECRUITER'] },
        isActive: true,
      },
      select,
      orderBy: { fullName: 'asc' },
    });


    const recruiterIds = [tlId, ...podRecruiters.map((r) => r.id)];

    // Pod filters
    const applicationPodFilter = {
      OR: [
        { teamLeaderId: tlId },
        { recruiterId: { in: recruiterIds } },
      ],
    };

    const candidatePodFilter = {
      isArchived: false,
      OR: [
        { teamLeaderId: tlId },
        { sourcingRecruiterId: { in: recruiterIds } },
        { ownerRecruiterId: { in: recruiterIds } },
      ],
    };

    const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
    const todayEnd = new Date(new Date().setHours(23, 59, 59, 999));

    const [
      podCandidatesCount,
      podApplicationsCount,
      pendingApprovalsCount,
      approvedCount,
      sentBackCount,
      rejectedCount,
      shortlistedCount,
      interviewCount,
      selectedCount,
      joinedCount,
      todayInterviewsCount,
      assignedJobsCount,
      recentPendingApprovals,
    ] = await Promise.all([
      prisma.candidate.count({ where: candidatePodFilter }),
      prisma.application.count({ where: applicationPodFilter }),
      prisma.application.count({
        where: {
          AND: [
            applicationPodFilter,
            {
              OR: [
                { reviewStatus: 'PENDING_TL_REVIEW' },
                { status: 'Submitted' },
              ],
            },
          ],
        },
      }),
      prisma.application.count({
        where: {
          AND: [applicationPodFilter, { reviewStatus: 'TL_APPROVED' }],
        },
      }),
      prisma.application.count({
        where: {
          AND: [applicationPodFilter, { reviewStatus: 'TL_SENT_BACK' }],
        },
      }),
      prisma.application.count({
        where: {
          AND: [applicationPodFilter, { reviewStatus: 'TL_REJECTED' }],
        },
      }),
      prisma.application.count({
        where: {
          AND: [applicationPodFilter, { stage: 'SHORTLISTED' }],
        },
      }),
      prisma.application.count({
        where: {
          AND: [applicationPodFilter, { stage: 'INTERVIEW' }],
        },
      }),
      prisma.application.count({
        where: {
          AND: [applicationPodFilter, { stage: 'SELECTED' }],
        },
      }),
      prisma.application.count({
        where: {
          AND: [applicationPodFilter, { stage: 'JOINED' }],
        },
      }),
      prisma.interview.count({
        where: {
          application: applicationPodFilter,
          scheduledAt: { gte: todayStart, lte: todayEnd },
        },
      }),
      prisma.job.count({
        where: {
          status: 'PUBLISHED',
          assignedRecruiters: { some: { id: { in: recruiterIds } } },
        },
      }),
      prisma.application.findMany({
        where: {
          AND: [
            applicationPodFilter,
            {
              OR: [
                { reviewStatus: 'PENDING_TL_REVIEW' },
                { status: 'Submitted' },
              ],
            },
          ],
        },
        take: 5,
        orderBy: { appliedDate: 'desc' },
        include: {
          candidate: {
            select: {
              id: true,
              candidateCode: true,
              fullName: true,
              name: true,
              email: true,
              phone: true,
              totalExperience: true,
              currentLocation: true,
            },
          },
          job: {
            select: { id: true, title: true, jobCode: true, department: true },
          },
          recruiter: {
            select: { id: true, fullName: true, email: true },
          },
        },
      }),
    ]);

    sendSuccess(res, {
      metrics: {
        teamMembersCount: podRecruiters.length,
        podCandidatesCount,
        podApplicationsCount,
        pendingApprovalsCount,
        approvedCount,
        sentBackCount,
        rejectedCount,
        shortlistedCount,
        interviewCount,
        selectedCount,
        joinedCount,
        todayInterviewsCount,
        assignedJobsCount,
      },
      teamMembers: podRecruiters,
      recentPendingApprovals,
      pipelineBreakdown: {
        total: podApplicationsCount,
        pendingApprovals: pendingApprovalsCount,
        shortlisted: shortlistedCount,
        interview: interviewCount,
        selected: selectedCount,
        joined: joinedCount,
        rejected: rejectedCount,
      },
    });
  } catch (err) {
    next(err);
  }
};

/**
 * 4. Recruiter Dashboard (Phase 17)
 * Route: GET /api/dashboard/recruiter and GET /api/recruiter/dashboard
 * Real recruiter-scoped metrics for authenticated recruiter.
 */
export const getRecruiterDashboard = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
  try {
    const user = req.user!;
    const recruiterId = user.userId;

    if (shouldReadFromFirestore('dashboard')) {
      const data = await getFirestoreRecruiterDashboardData(recruiterId);
      sendSuccess(res, {
        metrics: {
          myCandidatesCount: data.myCandidatesCount,
          myApplicationsCount: data.myApplicationsCount,
          pendingApprovalsCount: data.pendingApprovalsCount,
          shortlistedCount: data.shortlistedCount,
          interviewCount: data.interviewCount,
          selectedCount: data.selectedCount,
          joinedCount: data.joinedCount,
          rejectedCount: data.rejectedCount,
          assignedJobsCount: data.assignedJobsCount,
          todayInterviewsCount: data.todayInterviews.length,
        },
        assignedJobs: data.assignedJobs,
        todayInterviews: data.todayInterviews,
        recentApplications: data.recentApplications,
        recentActivities: data.recentActivities,
        pipelineBreakdown: {
          total: data.myApplicationsCount,
          pendingApprovals: data.pendingApprovalsCount,
          shortlisted: data.shortlistedCount,
          interview: data.interviewCount,
          selected: data.selectedCount,
          joined: data.joinedCount,
          rejected: data.rejectedCount,
        },
      });
      return;
    }

    const todayStart = new Date(new Date().setHours(0, 0, 0, 0));
    const todayEnd = new Date(new Date().setHours(23, 59, 59, 999));

    const candidateFilter = {
      isArchived: false,
      OR: [
        { sourcingRecruiterId: recruiterId },
        { ownerRecruiterId: recruiterId },
        { createdById: recruiterId },
      ],
    };

    const applicationFilter = {
      OR: [
        { recruiterId },
        { candidate: { sourcingRecruiterId: recruiterId } },
      ],
    };

    const [
      myCandidatesCount,
      myApplicationsCount,
      pendingApprovalsCount,
      shortlistedCount,
      interviewCount,
      selectedCount,
      joinedCount,
      rejectedCount,
      assignedJobsCount,
      assignedJobs,
      todayInterviews,
      recentApplications,
      recentActivities,
    ] = await Promise.all([
      prisma.candidate.count({ where: candidateFilter }),
      prisma.application.count({ where: applicationFilter }),
      prisma.application.count({
        where: {
          AND: [
            applicationFilter,
            {
              OR: [
                { reviewStatus: 'PENDING_TL_REVIEW' },
                { status: 'Submitted' },
              ],
            },
          ],
        },
      }),
      prisma.application.count({
        where: { AND: [applicationFilter, { stage: 'SHORTLISTED' }] },
      }),
      prisma.application.count({
        where: { AND: [applicationFilter, { stage: 'INTERVIEW' }] },
      }),
      prisma.application.count({
        where: { AND: [applicationFilter, { stage: 'SELECTED' }] },
      }),
      prisma.application.count({
        where: { AND: [applicationFilter, { stage: 'JOINED' }] },
      }),
      prisma.application.count({
        where: { AND: [applicationFilter, { stage: 'REJECTED' }] },
      }),
      prisma.job.count({
        where: {
          status: 'PUBLISHED',
          assignedRecruiters: { some: { id: recruiterId } },
        },
      }),
      prisma.job.findMany({
        where: {
          status: 'PUBLISHED',
          assignedRecruiters: { some: { id: recruiterId } },
        },
        select: {
          id: true,
          jobCode: true,
          title: true,
          department: true,
          location: true,
          vacancies: true,
          workMode: true,
        },
        take: 10,
        orderBy: { publishedAt: 'desc' },
      }),
      prisma.interview.findMany({
        where: {
          application: applicationFilter,
          scheduledAt: { gte: todayStart, lte: todayEnd },
        },
        include: {
          application: {
            select: {
              candidate: { select: { fullName: true, phone: true, email: true } },
              job: { select: { title: true, jobCode: true } },
            },
          },
        },
        orderBy: { scheduledAt: 'asc' },
      }),
      prisma.application.findMany({
        where: applicationFilter,
        take: 5,
        orderBy: { appliedDate: 'desc' },
        include: {
          candidate: {
            select: {
              id: true,
              candidateCode: true,
              fullName: true,
              phone: true,
              email: true,
            },
          },
          job: {
            select: { id: true, title: true, jobCode: true },
          },
        },
      }),
      prisma.candidateActivity.findMany({
        where: {
          OR: [
            { recruiterId },
            { userId: recruiterId },
          ],
        },
        take: 8,
        orderBy: { createdAt: 'desc' },
        include: {
          candidate: { select: { fullName: true, candidateCode: true } },
        },
      }),
    ]);

    sendSuccess(res, {
      metrics: {
        myCandidatesCount,
        myApplicationsCount,
        pendingApprovalsCount,
        shortlistedCount,
        interviewCount,
        selectedCount,
        joinedCount,
        rejectedCount,
        assignedJobsCount,
        todayInterviewsCount: todayInterviews.length,
      },
      assignedJobs,
      todayInterviews,
      recentApplications,
      recentActivities,
      pipelineBreakdown: {
        total: myApplicationsCount,
        pendingApprovals: pendingApprovalsCount,
        shortlisted: shortlistedCount,
        interview: interviewCount,
        selected: selectedCount,
        joined: joinedCount,
        rejected: rejectedCount,
      },
    });
  } catch (err) {
    next(err);
  }
};
