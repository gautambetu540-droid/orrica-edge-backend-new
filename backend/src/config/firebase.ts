import fs from 'fs';
import path from 'path';
import {
  initializeApp,
  getApps,
  cert,
  deleteApp,
  type App,
  type ServiceAccount,
} from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { config } from './index';

export interface ParsedServiceAccount extends ServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
  type?: string;
}

export type CredentialSource = 'unset' | 'env_json' | 'env_base64' | 'env_file_path' | 'invalid';

export interface FirebaseStatus {
  configured: boolean;
  initialized: boolean;
  required: boolean;
  projectId: string | null;
  clientEmailMasked: string | null;
  source: CredentialSource;
  emulatorHost: string | null;
  error: string | null;
}

export interface FirebaseVerificationResult {
  ok: boolean;
  configured: boolean;
  status: 'connected' | 'not_configured' | 'error';
  projectId: string | null;
  latencyMs: number | null;
  collectionsCount: number | null;
  collections: string[];
  error: string | null;
}

interface ParseResult {
  account: ParsedServiceAccount | null;
  source: CredentialSource;
}

let cachedApp: App | null = null;
let cachedDb: Firestore | null = null;
let cachedAuth: Auth | null = null;
let firestoreConfigured = false;
let lastInitError: string | null = null;
let lastSource: CredentialSource = 'unset';
let resolvedProjectId: string | null = null;
let maskedClientEmail: string | null = null;

/**
 * Masks service account emails before logging or returning health metadata.
 */
export const maskServiceAccountEmail = (email?: string | null): string | null => {
  if (!email || typeof email !== 'string') return null;
  const trimmed = email.trim();
  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 1) return '***';
  return `${trimmed[0]}***${trimmed.slice(atIndex)}`;
};

/**
 * Scrubs PEM blocks or raw credential strings from error messages before logging.
 */
export const redactCredentialError = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown Firebase error');
  return raw
    .replace(/-----BEGIN[^-]+-----[\s\S]*?-----END[^-]+-----/gi, '[REDACTED_PRIVATE_KEY]')
    .replace(/"private_key"\s*:\s*"[^"]*"/gi, '"private_key":"[REDACTED]"')
    .slice(0, 300);
};

const normalizePrivateKey = (rawKey: unknown): string => {
  if (typeof rawKey !== 'string') return '';
  return rawKey.replace(/\\n/g, '\n').trim();
};

const tryDecodeBase64Json = (value: string): Record<string, any> | null => {
  const cleaned = value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleaned) || cleaned.length < 20) {
    return null;
  }

  try {
    const decoded = Buffer.from(cleaned, 'base64').toString('utf8').trim();
    if (!decoded.startsWith('{')) return null;
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
};

/**
 * Parses FIREBASE_SERVICE_ACCOUNT from raw JSON, Base64-encoded JSON, or an explicit .json file path.
 * Never embeds or falls back to hardcoded credentials.
 */
export const parseFirebaseServiceAccount = (rawValue?: string): ParseResult => {
  const trimmed = (rawValue || '').trim();
  if (!trimmed) {
    return { account: null, source: 'unset' };
  }

  let parsedJson: Record<string, any> | null = null;
  let source: CredentialSource = 'invalid';

  if (trimmed.startsWith('{')) {
    try {
      parsedJson = JSON.parse(trimmed);
      source = 'env_json';
    } catch {
      throw new Error('FIREBASE_SERVICE_ACCOUNT contains malformed JSON.');
    }
  } else if (trimmed.endsWith('.json') || (trimmed.length < 260 && fs.existsSync(trimmed))) {
    const resolvedPath = path.resolve(trimmed);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT file path does not exist: ${path.basename(resolvedPath)}`);
    }
    try {
      parsedJson = JSON.parse(fs.readFileSync(resolvedPath, 'utf8'));
      source = 'env_file_path';
    } catch {
      throw new Error(`FIREBASE_SERVICE_ACCOUNT file could not be parsed as JSON: ${path.basename(resolvedPath)}`);
    }
  } else {
    parsedJson = tryDecodeBase64Json(trimmed);
    if (parsedJson) {
      source = 'env_base64';
    } else {
      throw new Error('FIREBASE_SERVICE_ACCOUNT must be a valid service account JSON string, Base64 JSON, or .json path.');
    }
  }

  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT must decode to a JSON object.');
  }

  if (parsedJson.type && parsedJson.type !== 'service_account') {
    throw new Error(`Unsupported Firebase credential type "${String(parsedJson.type)}". Expected "service_account".`);
  }

  const clientEmail = String(parsedJson.client_email || parsedJson.clientEmail || '').trim();
  const privateKey = normalizePrivateKey(parsedJson.private_key || parsedJson.privateKey);
  const projectId = String(parsedJson.project_id || parsedJson.projectId || '').trim();

  if (!clientEmail) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is missing required "client_email".');
  }
  if (!privateKey || !privateKey.includes('BEGIN') || !privateKey.includes('PRIVATE KEY')) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is missing a valid PEM "private_key".');
  }
  if (!projectId) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT is missing required "project_id".');
  }

  return {
    source,
    account: {
      type: parsedJson.type || 'service_account',
      projectId,
      clientEmail,
      privateKey,
    },
  };
};

/**
 * Resolves the effective Firebase Project ID from FIREBASE_PROJECT_ID and the service account JSON.
 */
export const resolveFirebaseProjectId = (
  serviceAccount: ParsedServiceAccount | null,
  explicitProjectId?: string
): string | null => {
  const envProjectId = (explicitProjectId ?? config.firebase.projectId ?? '').trim();
  if (envProjectId && serviceAccount && envProjectId !== serviceAccount.projectId) {
    console.warn(
      `[FIREBASE WARNING] FIREBASE_PROJECT_ID ("${envProjectId}") differs from service account project_id ("${serviceAccount.projectId}"). Using FIREBASE_PROJECT_ID.`
    );
  }
  return envProjectId || serviceAccount?.projectId || null;
};

export const isFirebaseConfigured = (): boolean => {
  if (cachedApp) return true;
  const rawAccount = (process.env.FIREBASE_SERVICE_ACCOUNT ?? config.firebase.serviceAccountRaw ?? '').trim();
  const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST ?? config.firebase.emulatorHost ?? '').trim();
  const explicitProjectId = (process.env.FIREBASE_PROJECT_ID ?? config.firebase.projectId ?? '').trim();
  return Boolean(rawAccount || (emulatorHost && explicitProjectId));
};

/**
 * Initializes the singleton Firebase Admin SDK app securely from environment variables.
 * Safe during phased migration: logs a diagnostic notice and returns null when unconfigured unless FIREBASE_REQUIRED=true.
 */
export const initializeFirebase = (options?: {
  serviceAccountRaw?: string;
  projectId?: string;
  required?: boolean;
}): App | null => {
  if (cachedApp) {
    return cachedApp;
  }

  const rawServiceAccount = (
    options?.serviceAccountRaw ??
    process.env.FIREBASE_SERVICE_ACCOUNT ??
    config.firebase.serviceAccountRaw ??
    ''
  ).trim();
  const explicitProjectId = (
    options?.projectId ??
    process.env.FIREBASE_PROJECT_ID ??
    config.firebase.projectId ??
    ''
  ).trim();
  const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST ?? config.firebase.emulatorHost ?? '').trim();
  const isRequired = options?.required ?? config.firebase.required;

  lastInitError = null;

  try {
    const { account, source } = parseFirebaseServiceAccount(rawServiceAccount);
    lastSource = source;

    const effectiveProjectId = resolveFirebaseProjectId(account, explicitProjectId);
    resolvedProjectId = effectiveProjectId;
    maskedClientEmail = maskServiceAccountEmail(account?.clientEmail);

    if (!account) {
      // Allow local Firestore emulator testing when explicit emulator host + project ID are provided
      if (emulatorHost && effectiveProjectId) {
        const existingApp = getApps().find((app) => app.name === '[DEFAULT]');
        cachedApp = existingApp || initializeApp({ projectId: effectiveProjectId });
        return cachedApp;
      }

      const message = 'FIREBASE_SERVICE_ACCOUNT is not configured in environment variables.';
      if (isRequired) {
        lastInitError = message;
        throw new Error(`[FIREBASE ERROR] ${message}`);
      }
      return null;
    }

    if (!effectiveProjectId) {
      throw new Error('FIREBASE_PROJECT_ID could not be resolved from environment or service account.');
    }

    const existingApp = getApps().find((app) => app.name === '[DEFAULT]');
    cachedApp =
      existingApp ||
      initializeApp({
        credential: cert(account),
        projectId: effectiveProjectId,
      });

    return cachedApp;
  } catch (err) {
    lastSource = rawServiceAccount ? 'invalid' : 'unset';
    lastInitError = redactCredentialError(err);

    if (isRequired) {
      throw new Error(`[FIREBASE ERROR] ${lastInitError}`);
    }

    console.warn(`[FIREBASE WARNING] Initialization deferred: ${lastInitError}`);
    return null;
  }
};

export const getFirebaseApp = (): App | null => cachedApp || initializeFirebase();

export const getFirestoreDb = (): Firestore | null => {
  if (cachedDb) return cachedDb;
  const app = getFirebaseApp();
  if (!app) return null;

  const db = getFirestore(app);
  if (!firestoreConfigured) {
    db.settings({ ignoreUndefinedProperties: true });
    firestoreConfigured = true;
  }
  cachedDb = db;
  return cachedDb;
};

export const requireFirestoreDb = (): Firestore => {
  const db = getFirestoreDb();
  if (!db) {
    const detail = lastInitError || 'FIREBASE_SERVICE_ACCOUNT and FIREBASE_PROJECT_ID must be configured.';
    throw new Error(`Firestore unavailable: ${detail}`);
  }
  return db;
};

export const getFirebaseAuth = (): Auth | null => {
  if (cachedAuth) return cachedAuth;
  const app = getFirebaseApp();
  if (!app) return null;
  cachedAuth = getAuth(app);
  return cachedAuth;
};

export const getFirebaseStatus = (): FirebaseStatus => {
  const configured = isFirebaseConfigured();
  const emulatorHost = (process.env.FIRESTORE_EMULATOR_HOST ?? config.firebase.emulatorHost ?? '').trim() || null;
  const projectId =
    resolvedProjectId ||
    (process.env.FIREBASE_PROJECT_ID ?? config.firebase.projectId ?? '').trim() ||
    null;

  return {
    configured,
    initialized: Boolean(cachedApp),
    required: config.firebase.required,
    projectId,
    clientEmailMasked: maskedClientEmail,
    source: lastSource,
    emulatorHost,
    error: lastInitError,
  };
};

/**
 * Performs a lightweight live Firestore connectivity probe without modifying data.
 */
export const verifyFirebaseConnection = async (timeoutMs = 4000): Promise<FirebaseVerificationResult> => {
  const statusBefore = getFirebaseStatus();

  if (!statusBefore.configured) {
    return {
      ok: false,
      configured: false,
      status: 'not_configured',
      projectId: statusBefore.projectId,
      latencyMs: null,
      collectionsCount: null,
      collections: [],
      error: statusBefore.error || 'FIREBASE_SERVICE_ACCOUNT is not configured yet.',
    };
  }

  const db = getFirestoreDb();
  if (!db) {
    const current = getFirebaseStatus();
    return {
      ok: false,
      configured: true,
      status: 'error',
      projectId: current.projectId,
      latencyMs: null,
      collectionsCount: null,
      collections: [],
      error: current.error || 'Firebase Admin SDK failed to initialize.',
    };
  }

  const start = Date.now();
  try {
    const collections = await Promise.race([
      db.listCollections(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`Firestore connection probe timed out after ${timeoutMs}ms`)), timeoutMs)
      ),
    ]);

    return {
      ok: true,
      configured: true,
      status: 'connected',
      projectId: getFirebaseStatus().projectId,
      latencyMs: Date.now() - start,
      collectionsCount: collections.length,
      collections: collections.map((col) => col.id).slice(0, 50),
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      configured: true,
      status: 'error',
      projectId: getFirebaseStatus().projectId,
      latencyMs: Date.now() - start,
      collectionsCount: null,
      collections: [],
      error: redactCredentialError(err),
    };
  }
};

/**
 * Clears cached Firebase Admin handles cleanly for isolated unit/integration tests.
 */
export const resetFirebaseForTests = async (): Promise<void> => {
  const appsToDelete = getApps();
  await Promise.all(appsToDelete.map((app) => deleteApp(app).catch(() => undefined)));
  cachedApp = null;
  cachedDb = null;
  cachedAuth = null;
  firestoreConfigured = false;
  lastInitError = null;
  lastSource = 'unset';
  resolvedProjectId = null;
  maskedClientEmail = null;
};
