import { prepareResumePatch, type ResumeDraft } from '../services/resumeMetadata';
import { randomUUID } from 'node:crypto';
import type { Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import { normalizeIndianPhone } from '../utils/phone';
import { getSubAdminAssignedScope } from '../utils/subAdminScoping';
import {
  generateCandidateCode,
  generateApplicationCode,
} from '../utils/codeGenerators';
import { generateFirestoreRecruiterCode } from './firestoreRecruiterOperationsRepository';
import {
  assertValidDocId,
  createFirestoreModelDoc,
  findByUniqueField,
  invalidateFirestoreCache,
  isUuidString,
  listCollectionCached,
  runFirestoreTransaction,
  toDateOrNull,
  updateFirestoreModelDoc,
} from './firestoreCoreRepository';

/* ============================================================================
   1. NOTIFICATIONS
   ============================================================================ */

export async function listFirestoreMyNotifications(
  userId: string,
  limit: number,
  unreadOnly: boolean
): Promise<{ notifications: Record<string, any>[]; unreadCount: number }> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.notifications)
    .where('userId', '==', userId)
    .get();

  const all = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    });

  const unreadCount = all.filter((n) => n.isRead === false).length;
  const filtered = unreadOnly ? all.filter((n) => n.isRead === false) : all;
  return {
    notifications: filtered.slice(0, limit),
    unreadCount,
  };
}

export async function markFirestoreNotificationRead(
  id: string,
  userId: string
): Promise<boolean> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(id, 'notificationId');
  const snap = await db.collection(FIRESTORE_COLLECTIONS.notifications).doc(safeId).get();
  if (!snap.exists || snap.data()?.userId !== userId) {
    return false;
  }
  await updateFirestoreModelDoc('notification', safeId, { isRead: true }, { db });
  return true;
}

export async function markAllFirestoreNotificationsRead(userId: string): Promise<number> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.notifications)
    .where('userId', '==', userId)
    .get();

  const unread = snap.docs.filter((d) => d.data().isRead === false);
  for (let i = 0; i < unread.length; i += 400) {
    const batch = db.batch();
    unread.slice(i, i + 400).forEach((d) => batch.update(d.ref, { isRead: true }));
    await batch.commit();
  }
  return unread.length;
}

/* ============================================================================
   2. INQUIRIES & PUBLIC FORMS
   ============================================================================ */

export async function createFirestoreInquiryRecord(
  data: Record<string, any>
): Promise<Record<string, any>> {
  const created = await createFirestoreModelDoc('inquiry', {
    id: randomUUID(),
    status: 'NEW',
    ...data,
  });
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.inquiries);
  return created;
}

export async function listFirestoreInquiries(filters: {
  type?: string;
  status?: string;
}): Promise<Record<string, any>[]> {
  const all = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.inquiries,
    15
  );
  return all
    .filter((i) => {
      if (filters.type && i.type !== filters.type) return false;
      if (filters.status && i.status !== filters.status) return false;
      return true;
    })
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    });
}

export async function createFirestoreContactInquiryRecord(
  data: Record<string, any>
): Promise<Record<string, any>> {
  return createFirestoreModelDoc('contactInquiry', {
    id: randomUUID(),
    ...data,
  });
}

export async function updateFirestoreContactInquiryEmailStatus(
  id: string,
  emailStatus: 'SENT' | 'FAILED',
  emailError: string | null
): Promise<void> {
  await updateFirestoreModelDoc('contactInquiry', id, { emailStatus, emailError });
}

export async function createFirestoreEmployerRequirementRecord(
  data: Record<string, any>
): Promise<Record<string, any>> {
  return createFirestoreModelDoc('employerRequirement', {
    id: randomUUID(),
    ...data,
  });
}

export async function updateFirestoreEmployerRequirementEmailStatus(
  id: string,
  emailStatus: 'SENT' | 'FAILED',
  emailError: string | null
): Promise<void> {
  await updateFirestoreModelDoc('employerRequirement', id, { emailStatus, emailError });
}

/* ============================================================================
   3. EMAIL TEMPLATES & EMAIL LOGS
   ============================================================================ */

export async function listAndSeedFirestoreEmailTemplates(
  defaultList: Array<Record<string, any>>
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  let existing = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.emailTemplates,
    10,
    db
  );
  const existingKeys = new Set(existing.map((t) => String(t.templateKey)));
  const missing = defaultList.filter((dt) => !existingKeys.has(String(dt.templateKey)));

  if (missing.length > 0) {
    for (const dt of missing) {
      await createFirestoreModelDoc(
        'emailTemplate',
        {
          id: randomUUID(),
          templateKey: dt.templateKey,
          name: dt.name,
          category: dt.category,
          subject: dt.subject,
          htmlBody: dt.htmlBody,
          plainText: dt.plainText,
          variables: dt.variables,
          isActive: true,
          isDefault: true,
        },
        { db }
      ).catch(() => undefined);
    }
    invalidateFirestoreCache(FIRESTORE_COLLECTIONS.emailTemplates);
    existing = await listCollectionCached<Record<string, any>>(
      FIRESTORE_COLLECTIONS.emailTemplates,
      0,
      db
    );
  }

  return [...existing].sort((a, b) => {
    const cCmp = String(a.category || '').localeCompare(String(b.category || ''));
    if (cCmp !== 0) return cCmp;
    return String(a.name || '').localeCompare(String(b.name || ''));
  });
}

export async function getOrCreateFirestoreEmailTemplateByKey(
  key: string,
  defaultTpl?: Record<string, any>
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const templates = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.emailTemplates,
    10,
    db
  );
  const found = templates.find((t) => t.templateKey === key || t.id === key);
  if (found) return found;

  if (!defaultTpl) return null;
  const created = await createFirestoreModelDoc<Record<string, any>>(
    'emailTemplate',
    {
      id: randomUUID(),
      templateKey: defaultTpl.templateKey,
      name: defaultTpl.name,
      category: defaultTpl.category,
      subject: defaultTpl.subject,
      htmlBody: defaultTpl.htmlBody,
      plainText: defaultTpl.plainText,
      variables: defaultTpl.variables,
      isActive: true,
      isDefault: true,
    },
    { db }
  );
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.emailTemplates);
  return created;
}

export async function findFirestoreEmailTemplateByIdOrKey(
  idOrKey: string
): Promise<Record<string, any> | null> {
  const templates = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.emailTemplates,
    0
  );
  return templates.find((t) => t.id === idOrKey || t.templateKey === idOrKey) || null;
}

export async function updateFirestoreEmailTemplate(
  id: string,
  patch: Record<string, any>
): Promise<Record<string, any>> {
  const updated = await updateFirestoreModelDoc('emailTemplate', id, patch, {
    skipUniqueFields: ['templateKey'],
  });
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.emailTemplates);
  return updated;
}

export async function listFirestoreEmailLogs(params: {
  recipient?: string;
  status?: string;
  pageNum: number;
  limitNum: number;
}): Promise<{ logs: Record<string, any>[]; total: number }> {
  const db = requireFirestoreDb();
  const snap = await db.collection(FIRESTORE_COLLECTIONS.emailLogs).get();
  let logs = snap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);

  if (params.recipient) {
    const q = params.recipient.toLowerCase();
    logs = logs.filter((l) => String(l.recipient || '').toLowerCase().includes(q));
  }
  if (params.status) {
    logs = logs.filter((l) => l.status === params.status);
  }

  logs.sort((a, b) => {
    const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
    const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
    return tb - ta;
  });

  const total = logs.length;
  const skip = (params.pageNum - 1) * params.limitNum;
  return {
    logs: logs.slice(skip, skip + params.limitNum),
    total,
  };
}

/* ============================================================================
   4. RECRUITER APPLICATIONS
   ============================================================================ */

export async function findLatestFirestoreRecruiterAppByEmail(
  email: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.recruiterApplications)
    .where('email', '==', email.toLowerCase())
    .get();
  const items = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    });
  return items[0] || null;
}

export async function createFirestoreRecruiterApplication(
  data: Record<string, any>
): Promise<Record<string, any>> {
  return createFirestoreModelDoc('recruiterApplication', {
    id: randomUUID(),
    status: 'NEW',
    ...data,
  });
}

export async function listFirestoreRecruiterApplications(params: {
  status?: string;
  search?: string;
  pageNum: number;
  limitNum: number;
}): Promise<{
  applications: Record<string, any>[];
  counts: Record<string, number>;
  total: number;
}> {
  const db = requireFirestoreDb();
  const snap = await db.collection(FIRESTORE_COLLECTIONS.recruiterApplications).get();
  const all = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    });

  const counts: Record<string, number> = {
    ALL: all.length,
    NEW: 0,
    REVIEWING: 0,
    CONTACTED: 0,
    APPROVED: 0,
    REJECTED: 0,
  };
  for (const app of all) {
    const st = String(app.status || '');
    if (counts[st] !== undefined) counts[st] += 1;
  }

  let filtered = all;
  if (params.status && params.status.toUpperCase() !== 'ALL') {
    const norm = params.status.toUpperCase();
    if (['NEW', 'REVIEWING', 'CONTACTED', 'APPROVED', 'REJECTED'].includes(norm)) {
      filtered = filtered.filter((a) => a.status === norm);
    }
  }
  if (params.search) {
    const q = params.search.trim().toLowerCase();
    filtered = filtered.filter((a) =>
      [a.fullName, a.email, a.phone, a.location, a.currentCompany, a.primaryDomain]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }

  const total = filtered.length;
  const skip = (params.pageNum - 1) * params.limitNum;
  return {
    applications: filtered.slice(skip, skip + params.limitNum),
    counts,
    total,
  };
}

export async function findFirestoreRecruiterApplicationById(
  id: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(id, 'recruiterApplicationId');
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.recruiterApplications)
    .doc(safeId)
    .get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

export async function updateFirestoreRecruiterApplication(
  id: string,
  patch: Record<string, any>
): Promise<Record<string, any>> {
  return updateFirestoreModelDoc('recruiterApplication', id, patch);
}

export async function approveFirestoreRecruiterApplicationAtomic(params: {
  application: Record<string, any>;
  email: string;
  passwordHash: string;
  tokenHash: string;
  tokenExpiry: Date;
}): Promise<{ createdRecruiter: Record<string, any>; updatedApplication: Record<string, any> }> {
  const db = requireFirestoreDb();
  const recruiterId = await generateFirestoreRecruiterCode(db);
  const userId = randomUUID();

  const res = await runFirestoreTransaction(async (tx) => {
    const user = await createFirestoreModelDoc<Record<string, any>>(
      'user',
      {
        id: userId,
        email: params.email,
        passwordHash: params.passwordHash,
        fullName: String(params.application.fullName || '').trim(),
        role: 'FREELANCE_RECRUITER',
        phone: String(params.application.phone || '').trim(),
        recruiterId,
        recruiterType: 'FREELANCER',
        mustSetPassword: true,
        resetPasswordToken: params.tokenHash,
        resetPasswordExpires: params.tokenExpiry.toISOString(),
        isActive: true,
      },
      { db, tx }
    );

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
        payouts: false,
        reports: true,
        settings: true,
      },
      { db, tx }
    );

    const updatedApp = await updateFirestoreModelDoc<Record<string, any>>(
      'recruiterApplication',
      String(params.application.id),
      { status: 'APPROVED' },
      { db, tx }
    );

    return {
      createdRecruiter: {
        id: user.id,
        recruiterId: user.recruiterId,
        email: user.email,
        fullName: user.fullName,
        role: user.role,
        phone: user.phone,
        recruiterType: user.recruiterType,
        isActive: user.isActive,
        createdAt: user.createdAt,
      },
      updatedApplication: updatedApp,
    };
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.users);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.recruiterPermissions);
  return res;
}

/* ============================================================================
   5. UNIVERSAL FORMS & PUBLIC SUBMISSIONS
   ============================================================================ */

export async function findFirestoreUniversalFormBySlug(
  slug: string,
  activeOnly = false
): Promise<Record<string, any> | null> {
  const form = await findByUniqueField<Record<string, any>>(
    'universalForm',
    'slug',
    slug
  );
  if (!form) return null;
  if (activeOnly && form.isActive === false) return null;
  return form;
}

export async function findFirestoreUniversalFormById(
  id: string
): Promise<Record<string, any> | null> {
  const db = requireFirestoreDb();
  const safeId = assertValidDocId(id, 'universalFormId');
  const snap = await db.collection(FIRESTORE_COLLECTIONS.universalForms).doc(safeId).get();
  if (!snap.exists) return null;
  return { id: snap.id, ...snap.data() };
}

export async function ensureFirestoreDefaultUniversalForm(
  defaultFields: Array<Record<string, unknown>>
): Promise<void> {
  const existing = await findFirestoreUniversalFormBySlug('candidates-form', false);
  if (!existing) {
    await createFirestoreModelDoc('universalForm', {
      id: randomUUID(),
      name: 'Candidates Form',
      slug: 'candidates-form',
      description: 'General candidate registration form.',
      fields: defaultFields,
      successMessage: 'Thank you. Your candidate profile has been submitted successfully.',
      isActive: true,
    });
    invalidateFirestoreCache(FIRESTORE_COLLECTIONS.universalForms);
    console.log('[UNIVERSAL FORM] Default candidates-form created.');
  }
}

export async function getUniqueFirestoreUniversalFormSlug(
  baseSlug: string,
  excludeId?: string
): Promise<string> {
  let candidate = baseSlug;
  let counter = 2;
  while (true) {
    const existing = await findFirestoreUniversalFormBySlug(candidate, false);
    if (!existing || existing.id === excludeId) return candidate;
    candidate = `${baseSlug}-${counter}`;
    counter += 1;
  }
}

export async function listFirestoreUniversalFormsWithCounts(): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const [formsSnap, subsSnap] = await Promise.all([
    db.collection(FIRESTORE_COLLECTIONS.universalForms).get(),
    db
      .collection(FIRESTORE_COLLECTIONS.universalFormSubmissions)
      .select('formId')
      .get(),
  ]);

  const countMap = new Map<string, number>();
  subsSnap.docs.forEach((d) => {
    const fid = String(d.data().formId || '');
    if (fid) countMap.set(fid, (countMap.get(fid) || 0) + 1);
  });

  return formsSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .filter((f) => f.slug !== 'system-walk-in-locations')
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .map((f) => ({
      ...f,
      _count: { submissions: countMap.get(String(f.id)) || 0 },
    }));
}

export async function countFirestoreUniversalFormSubmissions(
  formId: string
): Promise<number> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.universalFormSubmissions)
    .where('formId', '==', formId)
    .select('formId')
    .get();
  return snap.size;
}

export async function listFirestoreUniversalFormSubmissions(
  formId: string,
  pageNum: number,
  limitNum: number
): Promise<{ submissions: Record<string, any>[]; total: number }> {
  const db = requireFirestoreDb();
  const snap = await db
    .collection(FIRESTORE_COLLECTIONS.universalFormSubmissions)
    .where('formId', '==', formId)
    .get();

  const all = snap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    });

  const skip = (pageNum - 1) * limitNum;
  return {
    submissions: all.slice(skip, skip + limitNum),
    total: all.length,
  };
}

export async function resolveFirestoreUniversalFormRecruiter(
  ref: string
): Promise<Record<string, any> | null> {
  const users = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30
  );
  const lower = ref.toLowerCase();
  const allowed = new Set([
    'RECRUITER',
    'FREELANCE_RECRUITER',
    'TEAM_LEADER',
    'ADMIN',
    'SUPER_ADMIN',
  ]);
  const found = users.find(
    (u) =>
      u.isActive !== false &&
      allowed.has(String(u.role)) &&
      (u.id === ref || String(u.recruiterId || '').toLowerCase() === lower)
  );
  return found
    ? {
        id: found.id,
        recruiterId: found.recruiterId ?? null,
        fullName: found.fullName,
        recruiterType: found.recruiterType ?? null,
      }
    : null;
}

export async function findFirestoreUniversalFormJob(
  rawJobId: string
): Promise<{ id: string; title: string; status: string } | null> {
  const jobs = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.jobs,
    30
  );
  const lower = rawJobId.toLowerCase();
  const found = jobs.find(
    (j) =>
      j.id === rawJobId ||
      String(j.jobCode || '').toLowerCase() === lower ||
      String(j.slug || '').toLowerCase() === lower
  );
  return found
    ? { id: String(found.id), title: String(found.title), status: String(found.status) }
    : null;
}

export async function submitFirestorePublicUniversalFormAtomic(params: {
  form: Record<string, any>;
  email: string;
  phoneDigits: string;
  candidateData: Record<string, any>;
  recruiter: Record<string, any> | null;
  targetJob: { id: string; title: string; status: string } | null;
  uploadResult: { fileUrl: string; key?: string } | null;
  resumeDraft?: ResumeDraft | null;
  body: Record<string, any>;
  rawJobId: string;
  jobNotice: string | null;
  recruiterRef: string;
  originalFileName?: string | null;
}): Promise<{
  candidate: Record<string, any>;
  submission: Record<string, any>;
  application: Record<string, any> | null;
  activity: Record<string, any>;
}> {
  const db = requireFirestoreDb();

  let existing = await findByUniqueField<Record<string, any>>(
    'candidate',
    'email',
    params.email,
    db
  );
  if (!existing) {
    const byPhoneSnap = await db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('phoneNormalized', '==', params.phoneDigits)
      .limit(1)
      .get();
    if (!byPhoneSnap.empty) {
      existing = { id: byPhoneSnap.docs[0].id, ...byPhoneSnap.docs[0].data() };
    }
  }

  const candidateCode = existing?.candidateCode
    ? String(existing.candidateCode)
    : await generateCandidateCode();

  const isJobActive =
    params.targetJob && String(params.targetJob.status).toUpperCase() === 'PUBLISHED';

  let existingApplication: Record<string, any> | null = null;
  if (existing && isJobActive && params.targetJob) {
    const appSnap = await db
      .collection(FIRESTORE_COLLECTIONS.applications)
      .where('jobId', '==', params.targetJob.id)
      .where('candidateId', '==', existing.id)
      .limit(1)
      .get();
    if (!appSnap.empty) {
      existingApplication = { id: appSnap.docs[0].id, ...appSnap.docs[0].data() };
    }
  }

  const appCode =
    isJobActive && params.targetJob && !existingApplication
      ? await generateApplicationCode()
      : null;
  const appId = appCode ? randomUUID() : existingApplication?.id;
  const resume = params.resumeDraft && appId ? { ...params.resumeDraft, applicationId: String(appId) } : params.resumeDraft;

  const nowIso = new Date().toISOString();

  const result = await runFirestoreTransaction(async (tx) => {
    let candidate: Record<string, any>;
    if (existing) {
      candidate = await updateFirestoreModelDoc(
        'candidate',
        String(existing.id),
        (previous) => ({
          ...params.candidateData,
          email: existing.email,
          ...(resume
            ? prepareResumePatch({ ...previous, id: String(existing.id) }, resume, false)
            : params.uploadResult ? { resumeUrl: params.uploadResult.fileUrl } : {}),
        }),
        { db, tx, skipUniqueFields: ['email', 'phone', 'candidateCode'] }
      );
    } else {
      const candidateId = randomUUID();
      candidate = await createFirestoreModelDoc(
        'candidate',
        {
          id: candidateId,
          candidateCode,
          email: params.email,
          resumeUrl: params.uploadResult?.fileUrl || '',
          ...(resume ? prepareResumePatch({ id: candidateId, candidateCode }, resume, false) : {}),
          ...params.candidateData,
          ownerRecruiterId: params.recruiter?.id || null,
          createdById: params.recruiter?.id || null,
          sourcingRecruiterId: params.recruiter?.id || null,
          status: params.recruiter ? 'Screening' : 'New',
          isArchived: false,
        },
        { db, tx, skipUniqueFields: ['phone'] }
      );
    }

    let application: Record<string, any> | null = existingApplication;
    if (isJobActive && params.targetJob && !existingApplication && appCode && appId) {
      const applicationRecruiterId = candidate.ownerRecruiterId || candidate.sourcingRecruiterId || null;
      application = await createFirestoreModelDoc(
        'application',
        {
          id: appId,
          applicationCode: appCode,
          candidateId: candidate.id,
          jobId: params.targetJob.id,
          recruiterId: applicationRecruiterId,
          stage: 'APPLIED',
          status: 'Submitted',
          appliedDate: nowIso,
          appliedAt: nowIso,
          timeline: [
            {
              stage: 'APPLIED',
              at: nowIso,
              by: params.recruiter?.id || 'PUBLIC_FORM',
            },
          ],
        },
        { db, tx }
      );
    }

    const activity = await createFirestoreModelDoc<Record<string, any>>(
      'candidateActivity',
      {
        id: randomUUID(),
        candidateId: candidate.id,
        userId: params.recruiter?.id || null,
        recruiterId: params.recruiter?.id || null,
        applicationId: application?.id || null,
        jobId: isJobActive && params.targetJob ? params.targetJob.id : null,
        action: 'PUBLIC_FORM_SUBMITTED',
        notes: String(params.body.feedback || params.body.notes || params.jobNotice || '').trim() || null,
        metadata: {
          formSlug: params.form.slug,
          recruiterRef: params.recruiter?.recruiterId || params.recruiterRef || null,
          jobTitle: params.targetJob?.title || params.body.jobTitle || params.body.targetJobTitle || null,
          rawJobId: params.rawJobId || null,
          jobNotice: params.jobNotice || null,
          source: 'UNIVERSAL_PUBLIC_FORM',
        },
      },
      { db, tx }
    );

    const submission = await createFirestoreModelDoc<Record<string, any>>(
      'universalFormSubmission',
      {
        id: randomUUID(),
        formId: params.form.id,
        candidateId: candidate.id,
        payload: {
          ...params.body,
          recruiterRef: params.recruiter?.recruiterId || params.recruiterRef || null,
          jobId: params.targetJob?.id || params.rawJobId || null,
          jobTitle: params.targetJob?.title || params.body.jobTitle || params.body.targetJobTitle || null,
          jobNotice: params.jobNotice || null,
          resumeFileName: params.uploadResult?.key || params.originalFileName || null,
        },
        resumeUrl: params.uploadResult?.fileUrl || null,
        resumeFileName: params.originalFileName || null,
      },
      { db, tx }
    );

    return { candidate, submission, application, activity };
  }, db);

  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.candidates);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.applications);
  return result;
}

/* ============================================================================
   6. GLOBAL SEARCH
   ============================================================================ */

export async function executeFirestoreGlobalSearch(
  rawQuery: string,
  user?: { userId: string; role: string }
): Promise<{ candidates: Record<string, any>[]; jobs: Record<string, any>[] }> {
  const db = requireFirestoreDb();
  const q = rawQuery.trim().toLowerCase();

  const [allUsers, allJobs, assignmentsSnap, appsSnap, candSnap] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
    db.collection('recruiterJobAssignments').get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
    db.collection(FIRESTORE_COLLECTIONS.candidates).get(),
  ]);

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));

  const recruitersByJob = new Map<string, Set<string>>();
  assignmentsSnap.docs.forEach((d) => {
    const data = d.data();
    const jid = String(data.jobId || '');
    const rid = String(data.recruiterId || '');
    if (jid && rid) {
      if (!recruitersByJob.has(jid)) recruitersByJob.set(jid, new Set());
      recruitersByJob.get(jid)!.add(rid);
    }
  });

  const appsByCandidate = new Map<string, Record<string, any>[]>();
  appsSnap.forEach((a) => {
    const cid = String(a.candidateId || '');
    if (!cid) return;
    if (!appsByCandidate.has(cid)) appsByCandidate.set(cid, []);
    appsByCandidate.get(cid)!.push(a);
  });

  let subAdminScope: Awaited<ReturnType<typeof getSubAdminAssignedScope>> | null = null;
  if (user?.role === 'SUB_ADMIN' && user.userId) {
    subAdminScope = await getSubAdminAssignedScope(user.userId);
  }

  // Filter & format Jobs
  const matchingJobs = allJobs
    .filter((j) => {
      const assignedRecs = recruitersByJob.get(String(j.id)) || new Set<string>();
      if (user?.role === 'RECRUITER' || user?.role === 'FREELANCE_RECRUITER') {
        if (!assignedRecs.has(user.userId)) return false;
      } else if (user?.role === 'TEAM_LEADER') {
        const hasPodRec = Array.from(assignedRecs).some((rid) => {
          const u = userMap.get(rid);
          return rid === user.userId || u?.teamLeaderId === user.userId;
        });
        if (!hasPodRec) return false;
      } else if (user?.role === 'SUB_ADMIN' && subAdminScope && subAdminScope.recruiterUserIds.length > 0) {
        const hasScopeRec = subAdminScope.recruiterUserIds.some((rid) => assignedRecs.has(rid));
        if (!hasScopeRec && j.createdById !== user.userId) return false;
      }

      const hay = [j.jobCode, j.title, j.department, j.location].filter(Boolean).join(' ').toLowerCase();
      if (hay.includes(q)) return true;
      return Array.isArray(j.skills) && j.skills.some((s: any) => String(s) === rawQuery);
    })
    .sort((a, b) => {
      const ta = toDateOrNull(a.publishedAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.publishedAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 20)
    .map((j) => ({
      id: j.id,
      jobCode: j.jobCode,
      title: j.title,
      slug: j.slug,
      department: j.department,
      location: j.location,
      workMode: j.workMode,
      status: j.status,
      vacancies: j.vacancies,
    }));

  // Filter & format Candidates
  const rawCands = candSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);
  const matchingCandidates = rawCands
    .filter((c) => {
      const cApps = (appsByCandidate.get(String(c.id)) || []).sort((a, b) => {
        const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
        const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
        return tb - ta;
      });
      const sourcing = c.sourcingRecruiterId ? userMap.get(String(c.sourcingRecruiterId)) : null;
      const tl = c.teamLeaderId ? userMap.get(String(c.teamLeaderId)) : null;

      if (user?.role === 'RECRUITER' || user?.role === 'FREELANCE_RECRUITER') {
        const uid = user.userId;
        if (
          c.sourcingRecruiterId !== uid &&
          c.ownerRecruiterId !== uid &&
          c.createdById !== uid &&
          !cApps.some((a) => a.recruiterId === uid)
        ) {
          return false;
        }
      } else if (user?.role === 'TEAM_LEADER') {
        const uid = user.userId;
        if (
          c.teamLeaderId !== uid &&
          sourcing?.teamLeaderId !== uid &&
          c.sourcingRecruiterId !== uid &&
          c.ownerRecruiterId !== uid
        ) {
          return false;
        }
      } else if (user?.role === 'SUB_ADMIN' && subAdminScope) {
        const ids = new Set(subAdminScope.allIdentifierStrings);
        if (
          !ids.has(String(c.sourcingRecruiterId || '')) &&
          !ids.has(String(c.ownerRecruiterId || '')) &&
          !ids.has(String(c.teamLeaderId || ''))
        ) {
          return false;
        }
      }

      const hay = [
        c.candidateCode,
        c.name,
        c.fullName,
        c.phone,
        c.email,
        sourcing?.fullName,
        tl?.fullName,
        ...cApps.flatMap((a) => {
          const j = a.jobId ? jobMap.get(String(a.jobId)) : null;
          return [j?.jobCode, j?.title];
        }),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      return hay.includes(q);
    })
    .sort((a, b) => {
      const ta = toDateOrNull(a.createdAt)?.getTime() ?? 0;
      const tb = toDateOrNull(b.createdAt)?.getTime() ?? 0;
      return tb - ta;
    })
    .slice(0, 30)
    .map((cand) => {
      const cApps = (appsByCandidate.get(String(cand.id)) || []).sort((a, b) => {
        const ta = toDateOrNull(a.appliedDate)?.getTime() ?? 0;
        const tb = toDateOrNull(b.appliedDate)?.getTime() ?? 0;
        return tb - ta;
      });
      const latestApp = cApps[0];
      const latestJob = latestApp?.jobId ? jobMap.get(String(latestApp.jobId)) : null;
      const sourcing = cand.sourcingRecruiterId ? userMap.get(String(cand.sourcingRecruiterId)) : null;
      const owner = cand.ownerRecruiterId ? userMap.get(String(cand.ownerRecruiterId)) : null;
      const tl = cand.teamLeaderId ? userMap.get(String(cand.teamLeaderId)) : null;

      return {
        id: cand.id,
        candidateCode: cand.candidateCode,
        name: cand.name || cand.fullName,
        phone: cand.phone,
        email: cand.email,
        status: cand.status,
        sourcingRecruiterName: sourcing?.fullName || owner?.fullName || null,
        teamLeaderName: tl?.fullName || null,
        targetJobCode: latestJob?.jobCode || null,
        targetJobTitle: latestJob?.title || null,
        totalExperience: cand.totalExperience ?? cand.experienceYears,
        location: cand.currentLocation || cand.location,
        resumeUrl: cand.resumeUrl,
        createdAt: cand.createdAt,
      };
    });

  return { candidates: matchingCandidates, jobs: matchingJobs };
}

/* ============================================================================
   7. TEAM CALLING & SUB-ADMIN SELECTION TRACKING
   ============================================================================ */

export async function fetchFirestoreTeamCallingRaw(params: {
  filterRecruiterIds: string[] | null;
  locationFilter: string | null;
  fromDate: Date | null;
  toDate: Date | null;
}): Promise<{
  recruiterUsers: Record<string, any>[];
  candidates: Record<string, any>[];
  candidateIdsWithUpdate: Set<string>;
}> {
  const db = requireFirestoreDb();
  const allowedRoles = new Set([
    'RECRUITER',
    'FREELANCE_RECRUITER',
    'TEAM_LEADER',
    'ADMIN',
    'SUB_ADMIN',
  ]);
  const [allUsers, candSnap] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('isArchived', '==', false)
      .select(
        'candidateCode',
        'fullName',
        'phone',
        'location',
        'currentLocation',
        'status',
        'pipelineStage',
        'operationalStatus',
        'ownerRecruiterId',
        'assignedRecruiterIds',
        'lastCallAt',
        'lastCallOutcome',
        'callAttempts',
        'notes',
        'feedback',
        'followUpAt',
        'walkInDate',
        'selectionDate',
        'dateOfJoin',
        'updatedAt',
        'createdAt'
      )
      .get(),
  ]);

  const recruiterUsers = allUsers
    .filter((u) => {
      if (u.isActive === false || !allowedRoles.has(String(u.role))) return false;
      if (params.filterRecruiterIds && params.filterRecruiterIds.length > 0) {
        return params.filterRecruiterIds.includes(String(u.id));
      }
      return true;
    })
    .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')));

  let candidates = candSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);
  if (params.locationFilter) {
    const locQ = params.locationFilter.toLowerCase();
    candidates = candidates.filter(
      (c) =>
        String(c.location || '').toLowerCase().includes(locQ) ||
        String(c.currentLocation || '').toLowerCase().includes(locQ)
    );
  }

  const candidateIdsWithUpdate = new Set<string>();
  if (params.fromDate || params.toDate) {
    const [transSnap, actSnap] = await Promise.all([
      db.collection(FIRESTORE_COLLECTIONS.candidateStageTransitions).select('candidateId', 'changedAt').get(),
      db.collection(FIRESTORE_COLLECTIONS.candidateActivities).select('candidateId', 'createdAt').get(),
    ]);

    const inRange = (val: unknown) => {
      const d = toDateOrNull(val);
      if (!d) return false;
      if (params.fromDate && d.getTime() < params.fromDate.getTime()) return false;
      if (params.toDate && d.getTime() > params.toDate.getTime()) return false;
      return true;
    };

    transSnap.docs.forEach((d) => {
      const row = d.data();
      if (row.candidateId && inRange(row.changedAt)) {
        candidateIdsWithUpdate.add(String(row.candidateId));
      }
    });
    actSnap.docs.forEach((d) => {
      const row = d.data();
      if (row.candidateId && inRange(row.createdAt)) {
        candidateIdsWithUpdate.add(String(row.candidateId));
      }
    });
    for (const c of candidates) {
      if (c.lastCallAt && inRange(c.lastCallAt)) {
        candidateIdsWithUpdate.add(String(c.id));
      }
    }
  }

  return { recruiterUsers, candidates, candidateIdsWithUpdate };
}

export async function getFirestoreSubAdminTeamRecruiters(subAdminId: string) {
  const allUsers = await listCollectionCached<Record<string, any>>(
    FIRESTORE_COLLECTIONS.users,
    30
  );
  const direct = allUsers.filter(
    (u) => u.isActive !== false && (u.teamLeaderId === subAdminId || u.id === subAdminId)
  );
  const tlIds = new Set(direct.filter((u) => u.role === 'TEAM_LEADER').map((u) => String(u.id)));
  const nested =
    tlIds.size > 0
      ? allUsers.filter((u) => u.isActive !== false && tlIds.has(String(u.teamLeaderId || '')))
      : [];

  const uniqueMap = new Map<string, Record<string, any>>();
  for (const u of [...direct, ...nested]) uniqueMap.set(String(u.id), u);
  const teamList = Array.from(uniqueMap.values());
  const userIds = teamList.map((u) => String(u.id));
  const recruiterCodes = teamList.map((u) => u.recruiterId).filter(Boolean).map(String);

  return {
    teamList,
    userIds,
    recruiterCodes,
    allMatchIds: Array.from(new Set([...userIds, ...recruiterCodes])),
  };
}

export async function listFirestoreSubAdminsWithStats(
  userRole: string,
  currentUserId?: string
): Promise<Record<string, any>[]> {
  const db = requireFirestoreDb();
  const [allUsers, candSnap, appDocs] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    db
      .collection(FIRESTORE_COLLECTIONS.candidates)
      .where('isArchived', '==', false)
      .select(
        'status',
        'actualJoiningStatus',
        'selectionDate',
        'teamLeaderId',
        'ownerRecruiterId',
        'sourcingRecruiterId',
        'createdById',
        'assignedRecruiterIds'
      )
      .get(),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
  ]);

  const SELECTED_STATUSES = new Set([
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

  const appsByCandidate = new Map<string, Record<string, any>[]>();
  appDocs.forEach((a) => {
    const cid = String(a.candidateId || '');
    if (!cid) return;
    if (!appsByCandidate.has(cid)) appsByCandidate.set(cid, []);
    appsByCandidate.get(cid)!.push(a);
  });

  const selectedCandidates = candSnap.docs
    .map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>)
    .filter(
      (c) =>
        SELECTED_STATUSES.has(String(c.status || '')) ||
        Boolean(c.actualJoiningStatus) ||
        Boolean(c.selectionDate)
    );

  const subAdmins = allUsers
    .filter(
      (u) =>
        u.role === 'SUB_ADMIN' &&
        u.isActive !== false &&
        (userRole !== 'SUB_ADMIN' || u.id === currentUserId)
    )
    .sort((a, b) => String(a.fullName || '').localeCompare(String(b.fullName || '')));

  return Promise.all(
    subAdmins.map(async (sa) => {
      const { allMatchIds, teamList } = await getFirestoreSubAdminTeamRecruiters(String(sa.id));
      const matchSet = new Set(allMatchIds);
      const recruitersOnly = teamList.filter((r) => r.id !== sa.id);

      const totalSelectedCount = selectedCandidates.filter((c) => {
        const cApps = appsByCandidate.get(String(c.id)) || [];
        const assigned = Array.isArray(c.assignedRecruiterIds) ? c.assignedRecruiterIds.map(String) : [];
        return (
          c.teamLeaderId === sa.id ||
          matchSet.has(String(c.ownerRecruiterId || '')) ||
          matchSet.has(String(c.sourcingRecruiterId || '')) ||
          c.createdById === sa.id ||
          assigned.some((id) => matchSet.has(id)) ||
          cApps.some((a) => matchSet.has(String(a.recruiterId || '')) || a.teamLeaderId === sa.id)
        );
      }).length;

      return {
        id: sa.id,
        name: sa.fullName,
        email: sa.email,
        phone: sa.phone,
        role: sa.role,
        totalRecruiters: recruitersOnly.length,
        totalSelectedCandidates: totalSelectedCount,
        recruiters: recruitersOnly.map((r) => ({
          id: r.id,
          name: r.fullName,
          recruiterId: r.recruiterId,
          email: r.email,
        })),
      };
    })
  );
}

export async function queryFirestoreSubAdminSelectedCandidates(params: {
  targetSubAdminId: string;
  recruiterId?: string;
  clientId?: string;
  joiningStatus?: string;
  fromDate?: Date;
  toDate?: Date;
  search?: string;
  sortBy: string;
  pageNum?: number;
  limitNum?: number;
}): Promise<{
  total: number;
  rawCandidates: Record<string, any>[];
  allMatchingForStats: Record<string, any>[];
  subAdminMap: Map<string, { id: string; fullName: string; email: string }>;
  activeTeamRecruitersCount: number;
}> {
  const db = requireFirestoreDb();
  const [allUsers, allClients, allJobs, appDocs, candSnap] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.applications, 15, db),
    db.collection(FIRESTORE_COLLECTIONS.candidates).where('isArchived', '==', false).get(),
  ]);

  const userMap = new Map(allUsers.map((u) => [String(u.id), u]));
  const clientMap = new Map(allClients.map((c) => [String(c.id), c]));
  const jobMap = new Map(allJobs.map((j) => [String(j.id), j]));

  const subAdmins = allUsers.filter((u) => u.role === 'SUB_ADMIN' && u.isActive !== false);
  const subAdminMap = new Map<string, { id: string; fullName: string; email: string }>(
    subAdmins.map((sa) => [String(sa.id), { id: String(sa.id), fullName: String(sa.fullName), email: String(sa.email) }])
  );

  let matchSet: Set<string> | null = null;
  let timelineSelectedCandIds = new Set<string>();
  let activeTeamRecruitersCount = 0;

  if (params.targetSubAdminId !== 'ALL' && params.targetSubAdminId) {
    const { allMatchIds, teamList } = await getFirestoreSubAdminTeamRecruiters(params.targetSubAdminId);
    matchSet = new Set(allMatchIds);
    activeTeamRecruitersCount = teamList.filter((r) => r.id !== params.targetSubAdminId).length;

    const tlSnap = await db.collection(FIRESTORE_COLLECTIONS.candidateTimelines).get();
    const actionSet = new Set(['STATUS_CHANGE', 'STAGE_CHANGE', 'SELECTED']);
    const statusSet = new Set(['Selected', 'Joined']);
    tlSnap.docs.forEach((d) => {
      const row = d.data();
      if (
        matchSet!.has(String(row.userId || '')) &&
        actionSet.has(String(row.action || '')) &&
        statusSet.has(String(row.newStatus || '')) &&
        row.candidateId
      ) {
        timelineSelectedCandIds.add(String(row.candidateId));
      }
    });
  } else {
    activeTeamRecruitersCount = allUsers.filter(
      (u) =>
        (u.role === 'RECRUITER' || u.role === 'FREELANCE_RECRUITER') &&
        u.isActive !== false
    ).length;
  }

  const SELECTED_STATUSES = new Set([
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

  const appsByCandidate = new Map<string, Record<string, any>[]>();
  appDocs.forEach((a) => {
    const cid = String(a.candidateId || '');
    if (!cid) return;
    if (!appsByCandidate.has(cid)) appsByCandidate.set(cid, []);
    appsByCandidate.get(cid)!.push(a);
  });

  const allCands = candSnap.docs.map((d) => ({ id: d.id, ...d.data() }) as Record<string, any>);

  const filtered = allCands.filter((c) => {
    const isSel =
      SELECTED_STATUSES.has(String(c.status || '')) ||
      Boolean(c.actualJoiningStatus) ||
      Boolean(c.selectionDate);
    if (!isSel) return false;

    const cApps = appsByCandidate.get(String(c.id)) || [];
    const assigned = Array.isArray(c.assignedRecruiterIds) ? c.assignedRecruiterIds.map(String) : [];

    if (matchSet && params.targetSubAdminId !== 'ALL') {
      const matchedSa =
        c.teamLeaderId === params.targetSubAdminId ||
        matchSet.has(String(c.ownerRecruiterId || '')) ||
        matchSet.has(String(c.sourcingRecruiterId || '')) ||
        c.createdById === params.targetSubAdminId ||
        assigned.some((id) => matchSet!.has(id)) ||
        cApps.some(
          (a) =>
            matchSet!.has(String(a.recruiterId || '')) ||
            a.teamLeaderId === params.targetSubAdminId
        ) ||
        timelineSelectedCandIds.has(String(c.id));
      if (!matchedSa) return false;
    }

    if (params.recruiterId && params.recruiterId !== 'ALL') {
      const rId = params.recruiterId.trim();
      const matchedRec =
        c.ownerRecruiterId === rId ||
        c.sourcingRecruiterId === rId ||
        assigned.includes(rId) ||
        cApps.some((a) => a.recruiterId === rId);
      if (!matchedRec) return false;
    }

    if (params.clientId && params.clientId !== 'ALL') {
      const cStr = params.clientId.trim().toLowerCase();
      if (
        String(c.clientId || '').toLowerCase() !== cStr &&
        !String(c.clientName || '').toLowerCase().includes(cStr)
      ) {
        return false;
      }
    }

    if (params.joiningStatus && params.joiningStatus !== 'ALL') {
      const jStatus = params.joiningStatus.trim();
      const aj = c.actualJoiningStatus;
      const st = c.status;
      if (jStatus === 'Selected') {
        if (aj !== 'Selected' && aj !== 'Selected (Not Joined Yet)' && st !== 'Selected') return false;
      } else if (jStatus === 'Joined') {
        if (aj !== 'Joined' && st !== 'Joined') return false;
      } else if (jStatus === 'Working') {
        if (aj !== 'Working' && !(Number(c.totalWorkingDays || 0) > 0)) return false;
      } else if (jStatus === 'Not Joined') {
        if (aj !== 'Not Joined' && aj !== 'Offer Dropped' && aj !== 'Rejected') return false;
      } else if (jStatus === 'Exited') {
        if (aj !== 'Exited') return false;
      } else if (aj !== jStatus && st !== jStatus) {
        return false;
      }
    }

    if (params.fromDate || params.toDate) {
      const selD = toDateOrNull(c.selectionDate);
      const dojD = toDateOrNull(c.dateOfJoin);
      const inB = (d: Date | null) =>
        Boolean(
          d &&
            (!params.fromDate || d.getTime() >= params.fromDate.getTime()) &&
            (!params.toDate || d.getTime() <= params.toDate.getTime())
        );
      if (!inB(selD) && !inB(dojD)) return false;
    }

    if (params.search) {
      const q = params.search.trim().toLowerCase();
      const phoneDigits = normalizeIndianPhone(q) || q.replace(/\D/g, '');
      const textHit = [c.candidateCode, c.name, c.fullName, c.email, c.clientName]
        .filter(Boolean)
        .some((v) => String(v).toLowerCase().includes(q));
      const phoneHit =
        phoneDigits.length >= 4 && String(c.phone || '').includes(phoneDigits);
      if (!textHit && !phoneHit) return false;
    }

    return true;
  });

  filtered.sort((a, b) => {
    if (params.sortBy === 'selection_oldest') {
      return (
        (toDateOrNull(a.selectionDate)?.getTime() ?? 0) -
        (toDateOrNull(b.selectionDate)?.getTime() ?? 0)
      );
    }
    if (params.sortBy === 'doj_asc') {
      return (
        (toDateOrNull(a.dateOfJoin)?.getTime() ?? 0) -
        (toDateOrNull(b.dateOfJoin)?.getTime() ?? 0)
      );
    }
    if (params.sortBy === 'doj_desc') {
      return (
        (toDateOrNull(b.dateOfJoin)?.getTime() ?? 0) -
        (toDateOrNull(a.dateOfJoin)?.getTime() ?? 0)
      );
    }
    if (params.sortBy === 'name_asc') {
      return String(a.fullName || '').localeCompare(String(b.fullName || ''));
    }
    if (params.sortBy === 'working_days_desc') {
      return Number(b.totalWorkingDays || 0) - Number(a.totalWorkingDays || 0);
    }
    const tb = toDateOrNull(b.selectionDate)?.getTime() ?? 0;
    const ta = toDateOrNull(a.selectionDate)?.getTime() ?? 0;
    return tb - ta || String(b.id).localeCompare(String(a.id));
  });

  const hydrateRecUser = (u: Record<string, any> | undefined | null) => {
    if (!u) return null;
    const tl = u.teamLeaderId ? userMap.get(String(u.teamLeaderId)) : null;
    return {
      id: u.id,
      fullName: u.fullName,
      email: u.email,
      recruiterId: u.recruiterId ?? null,
      teamLeaderId: u.teamLeaderId ?? null,
      teamLeader: tl
        ? { id: tl.id, fullName: tl.fullName, email: tl.email, role: tl.role }
        : null,
    };
  };

  const skip =
    params.pageNum && params.limitNum ? (params.pageNum - 1) * params.limitNum : 0;
  const take = params.limitNum ?? 2000;

  const rawCandidates = filtered.slice(skip, skip + take).map((c) => {
    const client = c.clientId ? clientMap.get(String(c.clientId)) : null;
    const cApps = (appsByCandidate.get(String(c.id)) || [])
      .sort((a, b) => {
        const tb = toDateOrNull(b.appliedAt)?.getTime() ?? 0;
        const ta = toDateOrNull(a.appliedAt)?.getTime() ?? 0;
        return tb - ta;
      })
      .slice(0, 2)
      .map((a) => {
        const job = a.jobId ? jobMap.get(String(a.jobId)) : null;
        const rec = a.recruiterId ? userMap.get(String(a.recruiterId)) : null;
        const atl = a.teamLeaderId ? userMap.get(String(a.teamLeaderId)) : null;
        return {
          ...a,
          job: job
            ? { id: job.id, title: job.title, jobCode: job.jobCode, department: job.department }
            : null,
          recruiter: hydrateRecUser(rec),
          teamLeader: atl
            ? { id: atl.id, fullName: atl.fullName, email: atl.email, role: atl.role }
            : null,
        };
      });

    const tl = c.teamLeaderId ? userMap.get(String(c.teamLeaderId)) : null;
    const creator = c.createdById ? userMap.get(String(c.createdById)) : null;

    return {
      ...c,
      client: client ? { id: client.id, companyName: client.companyName } : null,
      ownerRecruiter: hydrateRecUser(
        c.ownerRecruiterId ? userMap.get(String(c.ownerRecruiterId)) : null
      ),
      sourcingRecruiter: hydrateRecUser(
        c.sourcingRecruiterId ? userMap.get(String(c.sourcingRecruiterId)) : null
      ),
      teamLeader: tl
        ? { id: tl.id, fullName: tl.fullName, email: tl.email, role: tl.role }
        : null,
      createdBy: creator
        ? { id: creator.id, fullName: creator.fullName, email: creator.email, role: creator.role }
        : null,
      applications: cApps,
    };
  });

  return {
    total: filtered.length,
    rawCandidates,
    allMatchingForStats: filtered,
    subAdminMap,
    activeTeamRecruitersCount,
  };
}
