export type DataStoreMode = 'postgres' | 'dual' | 'firestore';

export type DataDomain =
  | 'auth'
  | 'users'
  | 'clients'
  | 'jobs'
  | 'candidates'
  | 'applications'
  | 'interviews'
  | 'assessments'
  | 'dashboard'
  | 'blogs'
  | 'inquiries'
  | 'publicForms'
  | 'universalForms'
  | 'notifications'
  | 'emailTemplates'
  | 'auditLogs'
  | 'recruiters'
  | 'teamLeader'
  | 'search'
  | 'seo'
  | 'subAdmin'
  | 'teamCalling'
  | 'adminPortal';

export interface DataStoreStatus {
  mode: DataStoreMode;
  primaryReadStore: 'postgres' | 'firestore';
  firestoreReadDomains: DataDomain[];
  dualWriteEnabled: boolean;
}

const VALID_MODES: ReadonlySet<string> = new Set(['postgres', 'dual', 'firestore']);

const VALID_DOMAINS: ReadonlySet<string> = new Set([
  'auth',
  'users',
  'clients',
  'jobs',
  'candidates',
  'applications',
  'interviews',
  'assessments',
  'dashboard',
  'blogs',
  'inquiries',
  'publicForms',
  'universalForms',
  'notifications',
  'emailTemplates',
  'auditLogs',
  'recruiters',
  'teamLeader',
  'search',
  'seo',
  'subAdmin',
  'teamCalling',
  'adminPortal',
]);

/**
 * Resolves the active datastore routing mode.
 * Defaults strictly to "postgres" until final approved cutover.
 */
export const getDataStoreStatus = (): DataStoreStatus => {
  const rawMode = (process.env.DATA_STORE_MODE || 'postgres').trim().toLowerCase();
  if (!VALID_MODES.has(rawMode)) throw new Error('Invalid DATA_STORE_MODE');
  if (rawMode === 'dual') throw new Error('Dual mode is not supported until synchronized writes are implemented');
  const mode: DataStoreMode = rawMode as DataStoreMode;

  const rawDomains = (process.env.FIRESTORE_READ_DOMAINS || '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => VALID_DOMAINS.has(item)) as DataDomain[];

  return {
    mode,
    primaryReadStore: mode === 'firestore' ? 'firestore' : 'postgres',
    firestoreReadDomains: rawDomains,
    dualWriteEnabled: false,
  };
};

export const isFirestoreRuntime = (): boolean => getDataStoreStatus().mode === 'firestore';

export const shouldReadFromFirestore = (domain: DataDomain): boolean => {
  const status = getDataStoreStatus();
  if (status.mode === 'firestore') return true;
  if (status.mode === 'dual') {
    return status.firestoreReadDomains.includes(domain);
  }
  return false;
};
