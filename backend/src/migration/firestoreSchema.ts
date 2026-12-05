export const FIRESTORE_COLLECTIONS = {
  users: 'users',
  recruiterPermissions: 'recruiterPermissions',
  refreshTokens: 'refreshTokens',
  clients: 'clients',
  jobs: 'jobs',
  candidates: 'candidates',
  candidateActivities: 'candidateActivities',
  applications: 'applications',
  candidateTimelines: 'candidateTimelines',
  interviews: 'interviews',
  assessments: 'assessments',
  assessmentAttempts: 'assessmentAttempts',
  payouts: 'payouts',
  replacementCases: 'replacementCases',
  invoices: 'invoices',
  blogPosts: 'blogPosts',
  inquiries: 'inquiries',
  notifications: 'notifications',
  emailTemplates: 'emailTemplates',
  emailLogs: 'emailLogs',
  auditLogs: 'auditLogs',
  recruiterApplications: 'recruiterApplications',
  universalForms: 'universalForms',
  universalFormSubmissions: 'universalFormSubmissions',
  candidateStageTransitions: 'candidateStageTransitions',
  contactInquiries: 'contactInquiries',
  employerRequirements: 'employerRequirements',
  // Internal coordination collections
  counters: '_counters',
  uniqueLocks: '_uniqueLocks',
  statsSnapshots: '_statsSnapshots',
} as const;

export type FirestoreCollectionName =
  (typeof FIRESTORE_COLLECTIONS)[keyof typeof FIRESTORE_COLLECTIONS];

/**
 * Official Cloud Firestore Spark (free) tier quotas.
 */
export const FIRESTORE_SPARK_LIMITS = {
  storageBytes: 1024 * 1024 * 1024, // 1 GiB
  dailyReads: 50_000,
  dailyWrites: 20_000,
  dailyDeletes: 20_000,
  monthlyNetworkEgressBytes: 10 * 1024 * 1024 * 1024, // 10 GiB
  maxDocumentBytes: 1024 * 1024, // 1 MiB hard Firestore limit
  maxBatchWrites: 500,
} as const;

export interface CollectionMappingSpec {
  prismaModel: string;
  pgTable: string;
  firestoreCollection: FirestoreCollectionName;
  uniqueKeys: string[];
  decimalFields: string[];
  dateFields: string[];
}

export const PRISMA_TO_FIRESTORE_MAPPINGS: readonly CollectionMappingSpec[] = [
  {
    prismaModel: 'user',
    pgTable: 'users',
    firestoreCollection: FIRESTORE_COLLECTIONS.users,
    uniqueKeys: ['email', 'recruiterId'],
    decimalFields: [],
    dateFields: ['lastLoginAt', 'resetPasswordExpires', 'lockUntil', 'createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'recruiterPermission',
    pgTable: 'recruiter_permissions',
    firestoreCollection: FIRESTORE_COLLECTIONS.recruiterPermissions,
    uniqueKeys: ['recruiterId'],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'refreshToken',
    pgTable: 'refresh_tokens',
    firestoreCollection: FIRESTORE_COLLECTIONS.refreshTokens,
    uniqueKeys: ['token'],
    decimalFields: [],
    dateFields: ['expiresAt', 'createdAt'],
  },
  {
    prismaModel: 'client',
    pgTable: 'clients',
    firestoreCollection: FIRESTORE_COLLECTIONS.clients,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'job',
    pgTable: 'jobs',
    firestoreCollection: FIRESTORE_COLLECTIONS.jobs,
    uniqueKeys: ['jobCode', 'slug'],
    decimalFields: ['salaryMin', 'salaryMax'],
    dateFields: ['publishedAt', 'closingDate', 'createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'candidate',
    pgTable: 'candidates',
    firestoreCollection: FIRESTORE_COLLECTIONS.candidates,
    uniqueKeys: ['candidateCode', 'userId', 'phone', 'email'],
    decimalFields: [
      'totalExperience',
      'relevantExperience',
      'experienceYears',
      'currentSalary',
      'expectedSalary',
      'currentCtc',
      'expectedCtc',
    ],
    dateFields: [
      'dateOfBirth',
      'dateOfJoin',
      'selectionDate',
      'lastWorkingDate',
      'walkInDate',
      'followUpAt',
      'followUpCompletedAt',
      'lastCallAt',
      'nextActionDate',
      'archivedAt',
      'createdAt',
      'updatedAt',
    ],
  },
  {
    prismaModel: 'candidateActivity',
    pgTable: 'candidate_activities',
    firestoreCollection: FIRESTORE_COLLECTIONS.candidateActivities,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt'],
  },
  {
    prismaModel: 'application',
    pgTable: 'applications',
    firestoreCollection: FIRESTORE_COLLECTIONS.applications,
    uniqueKeys: ['applicationCode', 'jobId_candidateId'],
    decimalFields: [],
    dateFields: ['appliedDate', 'appliedAt', 'updatedAt'],
  },
  {
    prismaModel: 'candidateTimeline',
    pgTable: 'candidate_timelines',
    firestoreCollection: FIRESTORE_COLLECTIONS.candidateTimelines,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt'],
  },
  {
    prismaModel: 'interview',
    pgTable: 'interviews',
    firestoreCollection: FIRESTORE_COLLECTIONS.interviews,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['scheduledAt', 'createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'assessment',
    pgTable: 'Assessment',
    firestoreCollection: FIRESTORE_COLLECTIONS.assessments,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'assessmentAttempt',
    pgTable: 'assessment_attempts',
    firestoreCollection: FIRESTORE_COLLECTIONS.assessmentAttempts,
    uniqueKeys: [],
    decimalFields: ['percentage'],
    dateFields: ['submittedAt'],
  },
  {
    prismaModel: 'payout',
    pgTable: 'payouts',
    firestoreCollection: FIRESTORE_COLLECTIONS.payouts,
    uniqueKeys: [],
    decimalFields: ['amount'],
    dateFields: ['paidAt', 'createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'replacementCase',
    pgTable: 'replacement_cases',
    firestoreCollection: FIRESTORE_COLLECTIONS.replacementCases,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['requestedAt', 'resolvedAt'],
  },
  {
    prismaModel: 'invoice',
    pgTable: 'invoices',
    firestoreCollection: FIRESTORE_COLLECTIONS.invoices,
    uniqueKeys: ['invoiceNumber'],
    decimalFields: ['amount', 'gstAmount', 'totalAmount'],
    dateFields: ['billingDate', 'dueDate', 'createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'blogPost',
    pgTable: 'blog_posts',
    firestoreCollection: FIRESTORE_COLLECTIONS.blogPosts,
    uniqueKeys: ['slug'],
    decimalFields: [],
    dateFields: ['publishedAt', 'createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'inquiry',
    pgTable: 'inquiries',
    firestoreCollection: FIRESTORE_COLLECTIONS.inquiries,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'notification',
    pgTable: 'notifications',
    firestoreCollection: FIRESTORE_COLLECTIONS.notifications,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt'],
  },
  {
    prismaModel: 'emailTemplate',
    pgTable: 'email_templates',
    firestoreCollection: FIRESTORE_COLLECTIONS.emailTemplates,
    uniqueKeys: ['templateKey'],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'emailLog',
    pgTable: 'email_logs',
    firestoreCollection: FIRESTORE_COLLECTIONS.emailLogs,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt'],
  },
  {
    prismaModel: 'auditLog',
    pgTable: 'audit_logs',
    firestoreCollection: FIRESTORE_COLLECTIONS.auditLogs,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt'],
  },
  {
    prismaModel: 'recruiterApplication',
    pgTable: 'recruiter_applications',
    firestoreCollection: FIRESTORE_COLLECTIONS.recruiterApplications,
    uniqueKeys: [],
    decimalFields: ['experienceYears'],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'universalForm',
    pgTable: 'universal_forms',
    firestoreCollection: FIRESTORE_COLLECTIONS.universalForms,
    uniqueKeys: ['slug'],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'universalFormSubmission',
    pgTable: 'universal_form_submissions',
    firestoreCollection: FIRESTORE_COLLECTIONS.universalFormSubmissions,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt'],
  },
  {
    prismaModel: 'candidateStageTransition',
    pgTable: 'candidate_stage_transitions',
    firestoreCollection: FIRESTORE_COLLECTIONS.candidateStageTransitions,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['changedAt'],
  },
  {
    prismaModel: 'contactInquiry',
    pgTable: 'contact_inquiries',
    firestoreCollection: FIRESTORE_COLLECTIONS.contactInquiries,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
  {
    prismaModel: 'employerRequirement',
    pgTable: 'employer_requirements',
    firestoreCollection: FIRESTORE_COLLECTIONS.employerRequirements,
    uniqueKeys: [],
    decimalFields: [],
    dateFields: ['createdAt', 'updatedAt'],
  },
];

export const toNumberOrNull = (val: unknown): number | null => {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'object' && val !== null && 'toNumber' in val && typeof (val as any).toNumber === 'function') {
    const n = (val as any).toNumber();
    return Number.isFinite(n) ? n : null;
  }
  const parsed = Number(val);
  return Number.isFinite(parsed) ? parsed : null;
};

export const toIsoOrNull = (val: unknown): string | null => {
  if (!val) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString();
  const parsed = new Date(String(val));
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
};

/**
 * Serializes a Prisma row into a deterministic Firestore-compatible plain JSON document
 * while converting Decimal objects -> numbers and Date objects -> ISO-8601 strings.
 */
export const serializeRecordForFirestore = (
  record: Record<string, any>,
  spec: CollectionMappingSpec
): Record<string, any> => {
  const out: Record<string, any> = {};
  const decimalSet = new Set(spec.decimalFields);
  const dateSet = new Set(spec.dateFields);

  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (decimalSet.has(key)) {
      out[key] = toNumberOrNull(value);
    } else if (dateSet.has(key)) {
      out[key] = toIsoOrNull(value);
    } else if (value instanceof Date) {
      out[key] = toIsoOrNull(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item instanceof Date ? toIsoOrNull(item) : item
      );
    } else {
      out[key] = value;
    }
  }

  // Normalized lookup helper fields for case-insensitive Firestore queries
  if (typeof record.email === 'string' && record.email.trim()) {
    out.emailLower = record.email.trim().toLowerCase();
  }
  if (typeof record.fullName === 'string' && record.fullName.trim()) {
    out.fullNameLower = record.fullName.trim().toLowerCase();
  }

  return out;
};

/**
 * Builds deterministic uniqueness lock document IDs for enforcing PostgreSQL UNIQUE constraints in Firestore transactions.
 */
export const buildUniqueLockKeys = (
  record: Record<string, any>,
  spec: CollectionMappingSpec
): Array<{ lockId: string; collection: FirestoreCollectionName; docId: string; field: string; value: string }> => {
  const locks: Array<{ lockId: string; collection: FirestoreCollectionName; docId: string; field: string; value: string }> = [];
  const docId = String(record.id || '');
  if (!docId) return locks;

  for (const keyName of spec.uniqueKeys) {
    if (keyName === 'jobId_candidateId') {
      if (record.jobId && record.candidateId) {
        const val = `${record.jobId}__${record.candidateId}`;
        locks.push({
          lockId: `${spec.firestoreCollection}__${keyName}__${val}`,
          collection: spec.firestoreCollection,
          docId,
          field: keyName,
          value: val,
        });
      }
      continue;
    }

    const rawVal = record[keyName];
    if (rawVal === null || rawVal === undefined || String(rawVal).trim() === '') continue;
    const normalized = String(rawVal).trim().toLowerCase().replace(/\//g, '_');
    locks.push({
      lockId: `${spec.firestoreCollection}__${keyName}__${normalized}`,
      collection: spec.firestoreCollection,
      docId,
      field: keyName,
      value: normalized,
    });
  }

  return locks;
};

/**
 * Estimates Firestore document storage footprint (payload UTF-8 bytes + ~128 bytes per-doc & index metadata overhead).
 */
export const estimateFirestoreDocBytes = (doc: Record<string, any>): number => {
  const payloadBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  return payloadBytes + 128;
};
