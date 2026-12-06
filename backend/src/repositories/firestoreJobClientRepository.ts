import { randomUUID } from 'node:crypto';
import { FieldValue, type Firestore } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';
import { FIRESTORE_COLLECTIONS } from '../migration/firestoreSchema';
import {
  assertValidDocId,
  buildRecruiterJobAssignmentId,
  createFirestoreModelDoc,
  deleteFirestoreModelDoc,
  deleteRefsInBatches,
  fetchDocsByIds,
  FirestoreHttpError,
  invalidateFirestoreCache,
  isUuidString,
  listCollectionCached,
  updateFirestoreModelDoc,
} from './firestoreCoreRepository';
import { listAssignedFirestoreJobIds } from './firestoreRecruiterJobRepository';
import { cache } from '../utils/cache';

const slugifyClient = (text: string): string =>
  text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');

export async function listFirestoreClients(
  canSeeAll: boolean,
  search?: string,
  db: Firestore = requireFirestoreDb()
) {
  const [clients, jobs] = await Promise.all([
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 30, db),
    listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db),
  ]);

  const jobCountByClient = new Map<string, number>();
  for (const j of jobs) {
    if (j.clientId) {
      const cid = String(j.clientId);
      jobCountByClient.set(cid, (jobCountByClient.get(cid) || 0) + 1);
    }
  }

  const searchLower = typeof search === 'string' && search.trim() ? search.trim().toLowerCase() : null;
  return clients
    .filter((c) => {
      if (!canSeeAll && c.status !== 'ACTIVE') return false;
      if (searchLower && !String(c.companyName || '').toLowerCase().includes(searchLower)) return false;
      return true;
    })
    .sort((a, b) => String(a.companyName || '').localeCompare(String(b.companyName || '')))
    .map((c) => {
      const bDetails: any = c.billingDetails || {};
      return {
        id: c.id,
        companyName: c.companyName,
        companyLogo: bDetails.logoUrl || c.website || null,
        description: c.notes || null,
        industry: c.industry || 'General',
        status: c.status,
        contactPerson: c.contactPerson,
        contactEmail: c.contactEmail,
        contactPhone: c.contactPhone,
        activeJobsCount: jobCountByClient.get(String(c.id)) || 0,
        createdAt: c.createdAt ?? null,
        updatedAt: c.updatedAt ?? null,
      };
    });
}

export async function createFirestoreClient(
  parsed: {
    companyName: string;
    companyLogo?: string;
    description?: string;
    industry: string;
    status: string;
    contactPerson: string;
    contactEmail?: string;
    contactPhone: string;
  },
  db: Firestore = requireFirestoreDb()
) {
  const clients = await listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 0, db);
  const nameLower = parsed.companyName.trim().toLowerCase();
  const dup = clients.find((c) => String(c.companyName || '').trim().toLowerCase() === nameLower);
  if (dup) {
    throw new FirestoreHttpError(409, `Company with name "${parsed.companyName}" already exists.`, 'CLIENT_EXISTS');
  }

  const defaultEmail = parsed.contactEmail || `contact@${slugifyClient(parsed.companyName) || 'company'}.internal`;
  const created = await createFirestoreModelDoc(
    'client',
    {
      companyName: parsed.companyName,
      industry: parsed.industry,
      contactPerson: parsed.contactPerson,
      contactEmail: defaultEmail,
      contactPhone: parsed.contactPhone,
      gstNumber: null,
      website: null,
      address: null,
      billingDetails: parsed.companyLogo ? { logoUrl: parsed.companyLogo } : null,
      status: parsed.status,
      notes: parsed.description || null,
    },
    { db }
  );

  const bDetails: any = created.billingDetails || {};
  return {
    id: created.id,
    companyName: created.companyName,
    companyLogo: bDetails.logoUrl || created.website || null,
    description: created.notes || null,
    industry: created.industry,
    status: created.status,
    contactPerson: created.contactPerson,
    contactEmail: created.contactEmail,
    contactPhone: created.contactPhone,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
  };
}

export async function resolveOrCreateFirestoreClientId(
  clientIdRaw: string,
  clientNameRaw: unknown,
  departmentRaw: unknown,
  db: Firestore = requireFirestoreDb()
): Promise<string | null> {
  const clientId = clientIdRaw.trim();
  if (isUuidString(clientId)) {
    const snap = await db.collection(FIRESTORE_COLLECTIONS.clients).doc(clientId).get();
    if (snap.exists) return snap.id;
  }

  const allClients = await listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 10, db);
  const exactById = allClients.find((c) => c.id === clientId);
  if (exactById) return exactById.id;

  const candidateName = String(clientNameRaw || clientId.replace(/^cli-/, '')).trim();
  if (candidateName) {
    const lower = candidateName.toLowerCase();
    const matched =
      allClients.find((c) => String(c.companyName || '').toLowerCase() === lower) ||
      allClients.find((c) => String(c.companyName || '').toLowerCase().includes(lower));
    if (matched) return String(matched.id);

    if (candidateName.length >= 2) {
      try {
        const created = await createFirestoreModelDoc(
          'client',
          {
            companyName: candidateName,
            industry: String(departmentRaw || 'General').trim(),
            status: 'ACTIVE',
            contactPerson: 'Corporate HR',
            contactEmail: `contact@${candidateName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'company'}.internal`,
            contactPhone: '+91 99999 99999',
          },
          { db }
        );
        return String(created.id);
      } catch {
        // Fallback below
      }
    }
  }
  return null;
}

export async function findFirestoreJobByLookup(
  lookup: string,
  aliases: string[],
  staffAccess: boolean,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any> | null> {
  const col = db.collection(FIRESTORE_COLLECTIONS.jobs);
  const values = Array.from(new Set([lookup, ...aliases].filter(Boolean))).slice(0, 30);

  const queries: Array<Promise<any>> = [
    col.where('slug', 'in', values).get(),
    col.where('jobCode', 'in', values).get(),
  ];
  if (lookup && !lookup.includes('/') && lookup !== '.' && lookup !== '..') {
    queries.push(col.doc(lookup).get());
  }

  const snaps = await Promise.all(queries);
  const rows: Record<string, any>[] = [];
  for (const res of snaps) {
    if ('docs' in res) {
      for (const d of res.docs) rows.push({ id: d.id, ...d.data() });
    } else if (res.exists) {
      rows.push({ id: res.id, ...res.data() });
    }
  }

  const publicStatuses = new Set(['PUBLISHED', 'FILLED', 'CLOSED', 'ARCHIVED']);
  const match = rows.find((r) => staffAccess || publicStatuses.has(String(r.status || '')));
  if (!match) return null;

  let client: any = null;
  if (typeof match.clientId === 'string' && match.clientId && !match.clientId.includes('/')) {
    const cSnap = await db.collection(FIRESTORE_COLLECTIONS.clients).doc(match.clientId).get();
    if (cSnap.exists) {
      const cd = cSnap.data()!;
      client = {
        id: cSnap.id,
        companyName: cd.companyName,
        industry: cd.industry,
        website: cd.website ?? null,
      };
    }
  }

  const html = String(match.contentHtml ?? '');
  return {
    ...match,
    client,
    descriptionHtml: html,
    description: html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
  };
}

export async function listFirestoreJobs(
  params: {
    search?: string;
    department?: string;
    category?: string;
    location?: string;
    workMode?: string;
    employmentType?: string;
    status?: string;
    assignedOnly?: boolean;
    page: number;
    limit: number;
    userRole?: string;
    currentUserId?: string;
  },
  db: Firestore = requireFirestoreDb()
) {
  const {
    search,
    department,
    category,
    location,
    workMode,
    employmentType,
    status = 'PUBLISHED',
    assignedOnly,
    page,
    limit,
    userRole,
    currentUserId,
  } = params;

  const isAdmin = userRole === 'ADMIN' || userRole === 'SUPER_ADMIN' || userRole === 'SUB_ADMIN';
  const isRecruiter = userRole === 'RECRUITER' || userRole === 'FREELANCE_RECRUITER';
  const isTeamLeader = userRole === 'TEAM_LEADER';
  const isStaff = isAdmin || isRecruiter || isTeamLeader;

  let assignedJobIdSet: Set<string> | null = null;
  if (assignedOnly && isRecruiter && currentUserId) {
    const ids = await listAssignedFirestoreJobIds(currentUserId, db);
    assignedJobIdSet = new Set(ids);
  } else if (assignedOnly && isTeamLeader && currentUserId) {
    const users = await listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.users, 30, db);
    const podIds = new Set<string>([currentUserId]);
    for (const u of users) {
      if (u.teamLeaderId === currentUserId) podIds.add(String(u.id));
    }
    const assignSnap = await db.collection('recruiterJobAssignments').get();
    assignedJobIdSet = new Set<string>();
    for (const d of assignSnap.docs) {
      const row = d.data();
      if (row.recruiterId && podIds.has(String(row.recruiterId)) && row.jobId) {
        assignedJobIdSet.add(String(row.jobId));
      }
    }
  }

  const allJobs = await listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db);
  const allClients = await listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.clients, 30, db);
  const clientMap = new Map(allClients.map((c) => [String(c.id), c]));

  const searchLower = typeof search === 'string' && search.trim() ? search.trim().toLowerCase() : null;
  const locationLower = typeof location === 'string' && location.trim() ? location.trim().toLowerCase() : null;

  const filtered = allJobs.filter((j) => {
    if (isStaff) {
      if (status && status !== 'ALL' && j.status !== status) return false;
    } else if (j.status !== 'PUBLISHED') {
      return false;
    }

    if (assignedJobIdSet && !assignedJobIdSet.has(String(j.id))) return false;
    if (department && j.department !== department) return false;
    if (category && j.category !== category) return false;
    if (workMode && j.workMode !== workMode) return false;
    if (employmentType && j.employmentType !== employmentType) return false;
    if (locationLower && !String(j.location || '').toLowerCase().includes(locationLower)) return false;

    if (searchLower) {
      const hitScalar = ['title', 'location', 'department', 'jobCode'].some((f) =>
        String(j[f] || '').toLowerCase().includes(searchLower)
      );
      const hitSkill = Array.isArray(j.skills) && j.skills.some((s: any) => String(s).toLowerCase() === searchLower);
      if (!hitScalar && !hitSkill) return false;
    }

    return true;
  });

  filtered.sort((a, b) => String(b.publishedAt ?? b.createdAt ?? '').localeCompare(String(a.publishedAt ?? a.createdAt ?? '')));
  const total = filtered.length;
  const selected = filtered.slice((page - 1) * limit, page * limit);

  const jobs = selected.map((j) => {
    const client = j.clientId ? clientMap.get(String(j.clientId)) : null;
    const html = String(j.contentHtml ?? '');
    return {
      id: j.id,
      jobCode: j.jobCode,
      title: j.title,
      slug: j.slug,
      department: j.department,
      category: j.category,
      location: j.location,
      workMode: j.workMode,
      employmentType: j.employmentType,
      experienceMin: j.experienceMin,
      experienceMax: j.experienceMax,
      salaryText: j.salaryText ?? null,
      vacancies: j.vacancies,
      skills: j.skills || [],
      contentHtml: html,
      hiringProcess: j.hiringProcess ?? [],
      faqs: j.faqs ?? [],
      status: j.status,
      views: j.views ?? 0,
      publishedAt: j.publishedAt ?? null,
      closingDate: j.closingDate ?? null,
      createdAt: j.createdAt ?? null,
      client: client
        ? { id: client.id, companyName: client.companyName, industry: client.industry }
        : null,
      descriptionHtml: html,
      description: html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim(),
    };
  });

  return {
    jobs,
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    },
  };
}

export async function incrementFirestoreJobView(
  jobId: string,
  db: Firestore = requireFirestoreDb()
): Promise<void> {
  const safeId = assertValidDocId(jobId, 'jobId');
  await db
    .collection(FIRESTORE_COLLECTIONS.jobs)
    .doc(safeId)
    .update({ views: FieldValue.increment(1) })
    .catch(() => {});
}

export async function deleteFirestoreJobWithCascade(
  lookupId: string,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any> | null> {
  const existing = await findFirestoreJobByLookup(lookupId, [lookupId], true, db);
  if (!existing) return null;
  const jobId = String(existing.id);

  // Cascade applications + their interviews, recruiterJobAssignments, and unlink activities
  const [appsSnap, assignSnap, actSnap] = await Promise.all([
    db.collection(FIRESTORE_COLLECTIONS.applications).where('jobId', '==', jobId).get(),
    db.collection('recruiterJobAssignments').where('jobId', '==', jobId).get(),
    db.collection(FIRESTORE_COLLECTIONS.candidateActivities).where('jobId', '==', jobId).get(),
  ]);

  const toDeleteRefs: FirebaseFirestore.DocumentReference[] = [];
  for (const appDoc of appsSnap.docs) {
    const intSnap = await db
      .collection(FIRESTORE_COLLECTIONS.interviews)
      .where('applicationId', '==', appDoc.id)
      .get();
    toDeleteRefs.push(...intSnap.docs.map((d) => d.ref));
    toDeleteRefs.push(appDoc.ref);
  }
  toDeleteRefs.push(...assignSnap.docs.map((d) => d.ref));

  await deleteRefsInBatches(toDeleteRefs, db);

  if (!actSnap.empty) {
    for (let i = 0; i < actSnap.docs.length; i += 400) {
      const batch = db.batch();
      for (const doc of actSnap.docs.slice(i, i + 400)) {
        batch.update(doc.ref, { jobId: null });
      }
      await batch.commit();
    }
  }

  await deleteFirestoreModelDoc('job', jobId, db);
  return existing;
}

export async function setFirestoreRecruiterJobs(
  recruiterId: string,
  jobIds: string[],
  db: Firestore = requireFirestoreDb()
) {
  const safeRecId = assertValidDocId(recruiterId, 'recruiterId');
  const recruiterSnap = await db.collection(FIRESTORE_COLLECTIONS.users).doc(safeRecId).get();
  const recruiter = recruiterSnap.data();
  if (
    !recruiterSnap.exists ||
    !recruiter ||
    (recruiter.role !== 'RECRUITER' && recruiter.role !== 'FREELANCE_RECRUITER')
  ) {
    throw new FirestoreHttpError(404, 'Recruiter not found', 'NOT_FOUND');
  }
  if (!recruiter.isActive) {
    throw new FirestoreHttpError(400, 'Cannot assign jobs to an inactive recruiter.', 'RECRUITER_INACTIVE');
  }

  const uniqueJobIds = [...new Set(jobIds)];
  const jobMap = await fetchDocsByIds<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, uniqueJobIds, db);
  if (jobMap.size !== uniqueJobIds.length) {
    throw new FirestoreHttpError(404, 'One or more selected jobs were not found', 'JOB_NOT_FOUND');
  }

  const jobs = uniqueJobIds.map((id) => {
    const j = jobMap.get(id)!;
    return {
      id: String(j.id || id),
      jobCode: j.jobCode,
      title: j.title,
      status: j.status,
    };
  });

  const inactiveJobs = jobs.filter((j) => j.status === 'ARCHIVED' || j.status === 'CLOSED');
  if (inactiveJobs.length > 0) {
    throw new FirestoreHttpError(
      400,
      `Cannot assign inactive jobs: ${inactiveJobs.map((j) => j.title).join(', ')}`,
      'INACTIVE_JOBS'
    );
  }

  const existingSnap = await db
    .collection('recruiterJobAssignments')
    .where('recruiterId', '==', safeRecId)
    .get();
  const previousJobIds = existingSnap.docs.map((d) => String(d.data().jobId));
  const previousSet = new Set(previousJobIds);
  const nextSet = new Set(uniqueJobIds);

  const toDelete = existingSnap.docs.filter((d) => !nextSet.has(String(d.data().jobId))).map((d) => d.ref);
  const toCreate = uniqueJobIds.filter((id) => !previousSet.has(id));

  await deleteRefsInBatches(toDelete, db);

  for (let i = 0; i < toCreate.length; i += 400) {
    const batch = db.batch();
    for (const jobId of toCreate.slice(i, i + 400)) {
      const assignId = buildRecruiterJobAssignmentId(jobId, safeRecId);
      batch.set(db.collection('recruiterJobAssignments').doc(assignId), {
        jobId,
        recruiterId: safeRecId,
      });
    }
    await batch.commit();
  }

  cache.del('jobs:');
  return {
    recruiter: {
      id: recruiterSnap.id,
      recruiterId: recruiter.recruiterId ?? null,
      fullName: recruiter.fullName,
    },
    jobs,
    previousJobIds,
    addedJobIds: toCreate,
    removedJobIds: previousJobIds.filter((id) => !nextSet.has(id)),
  };
}

export async function listFirestoreAdminBlogs(db: Firestore = requireFirestoreDb()) {
  const snapshot = await db.collection(FIRESTORE_COLLECTIONS.blogPosts).get();
  const fields = [
    'id',
    'title',
    'slug',
    'category',
    'excerpt',
    'contentMarkdown',
    'featuredImage',
    'authorName',
    'authorRole',
    'readingTime',
    'isFeatured',
    'status',
    'publishedAt',
    'views',
    'metaTitle',
    'metaDescription',
    'ogImage',
    'createdAt',
    'updatedAt',
  ];
  return snapshot.docs
    .map((doc) => doc.data())
    .sort(
      (a, b) =>
        String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')) ||
        String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? ''))
    )
    .map((row) => Object.fromEntries(fields.map((key) => [key, row[key] ?? null])));
}

export async function listFirestoreActiveSeoJobs(db: Firestore = requireFirestoreDb()) {
  const nowMs = Date.now();
  const allJobs = await listCollectionCached<Record<string, any>>(FIRESTORE_COLLECTIONS.jobs, 30, db);
  return allJobs
    .filter((j) => {
      if (j.status !== 'PUBLISHED') return false;
      if (!j.closingDate) return true;
      const ms = new Date(String(j.closingDate)).getTime();
      return !Number.isFinite(ms) || ms > nowMs;
    })
    .map((j) => ({
      id: j.id,
      slug: j.slug,
      jobCode: j.jobCode,
      title: j.title,
    }));
}

export async function generateFirestoreBlogPostDoc(
  data: Record<string, any>,
  db: Firestore = requireFirestoreDb()
) {
  const now = new Date().toISOString();
  const post = {
    ...data,
    id: randomUUID(),
    views: 0,
    createdAt: now,
    updatedAt: now,
    publishedAt: data.status === 'PUBLISHED' ? now : null,
    metaTitle: data.metaTitle ?? null,
    metaDescription: data.metaDescription ?? null,
    ogImage: data.ogImage ?? null,
  };
  const created = await createFirestoreModelDoc('blogPost', post, { db });
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.blogPosts);
  return created;
}

export async function updateFirestoreBlogPostDoc(
  id: string,
  updateData: Record<string, any>,
  db: Firestore = requireFirestoreDb()
) {
  const safeId = assertValidDocId(id, 'blogId');
  const existingSnap = await db.collection(FIRESTORE_COLLECTIONS.blogPosts).doc(safeId).get();
  if (!existingSnap.exists) {
    throw new FirestoreHttpError(404, 'Article not found', 'NOT_FOUND');
  }
  const existing = existingSnap.data()!;
  const patch: Record<string, any> = { ...updateData };
  if (updateData.status === 'PUBLISHED' && existing.status !== 'PUBLISHED') {
    patch.publishedAt = new Date().toISOString();
  } else if (updateData.status === 'DRAFT') {
    patch.publishedAt = null;
  }
  const updated = await updateFirestoreModelDoc('blogPost', safeId, patch, { db });
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.blogPosts);
  return { existing, post: updated };
}

export async function deleteFirestoreBlogPostDoc(
  id: string,
  db: Firestore = requireFirestoreDb()
) {
  const safeId = assertValidDocId(id, 'blogId');
  const deleted = await deleteFirestoreModelDoc('blogPost', safeId, db);
  invalidateFirestoreCache(FIRESTORE_COLLECTIONS.blogPosts);
  return deleted;
}
