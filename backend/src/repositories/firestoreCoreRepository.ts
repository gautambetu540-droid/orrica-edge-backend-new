import { createHash, randomUUID } from 'node:crypto';
import type { DocumentReference, Firestore, Transaction } from 'firebase-admin/firestore';
import { requireFirestoreDb } from '../config/firebase';
import { cache } from '../utils/cache';
import {
  FIRESTORE_COLLECTIONS,
  PRISMA_TO_FIRESTORE_MAPPINGS,
  buildUniqueLockKeys,
  serializeRecordForFirestore,
  type CollectionMappingSpec,
  type FirestoreCollectionName,
} from '../migration/firestoreSchema';

export class FirestoreHttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;

  constructor(statusCode: number, message: string, code?: string) {
    super(message);
    this.name = 'FirestoreHttpError';
    this.statusCode = statusCode;
    this.code =
      code ||
      (statusCode === 409
        ? 'CONFLICT'
        : statusCode === 404
          ? 'NOT_FOUND'
          : statusCode === 403
            ? 'FORBIDDEN'
            : statusCode === 400
              ? 'BAD_REQUEST'
              : 'INTERNAL_SERVER_ERROR');
  }
}

export const getMappingSpec = (prismaModel: string): CollectionMappingSpec => {
  const spec = PRISMA_TO_FIRESTORE_MAPPINGS.find((item) => item.prismaModel === prismaModel);
  if (!spec) {
    throw new Error(`Unsupported Firestore model mapping: ${prismaModel}`);
  }
  return spec;
};

export const assertValidDocId = (id: string, label = 'Document ID'): string => {
  const clean = typeof id === 'string' ? id.trim() : '';
  if (!clean || clean.includes('/') || clean === '.' || clean === '..') {
    throw new FirestoreHttpError(400, `Invalid ${label}`, 'INVALID_DOCUMENT_ID');
  }
  return clean;
};

export const isUuidString = (val: unknown): val is string =>
  typeof val === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(val.trim());

export const toDateOrNull = (value: unknown): Date | null => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
};

export const toIsoTimestamp = (value: unknown): string | null => {
  const d = toDateOrNull(value);
  return d ? d.toISOString() : null;
};

const isRetryableTxError = (err: any): boolean => {
  const code = err?.code;
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === 10 ||
    code === 'aborted' ||
    code === 'ABORTED' ||
    msg.includes('aborted') ||
    msg.includes('cross-transaction contention') ||
    msg.includes('too much contention')
  );
};

/**
 * Executes a Firestore transaction with bounded retry on transient contention (ABORTED / code 10).
 */
export async function runFirestoreTransaction<T>(
  fn: (tx: Transaction, db: Firestore) => Promise<T>,
  db: Firestore = requireFirestoreDb(),
  maxAttempts = 5
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await db.runTransaction((tx) => fn(tx, db));
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts && isRetryableTxError(err)) {
        const delayMs = 25 * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 25);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      if ((err as any)?.code === 6 || (err as any)?.code === 'ALREADY_EXISTS') {
        throw new FirestoreHttpError(409, 'A record with this unique value already exists.', 'UNIQUE_CONSTRAINT_VIOLATION');
      }
      throw err;
    }
  }
  throw lastError;
}

/**
 * Fetches documents in chunks of 100 via db.getAll to minimize Spark read roundtrips and skip duplicates.
 */
export async function fetchDocsByIds<T = Record<string, any>>(
  collection: FirestoreCollectionName | string,
  ids: Array<string | null | undefined>,
  db: Firestore = requireFirestoreDb()
): Promise<Map<string, T>> {
  const result = new Map<string, T>();
  const uniqueIds = Array.from(
    new Set(
      ids.filter(
        (id): id is string =>
          typeof id === 'string' && Boolean(id.trim()) && !id.includes('/') && id !== '.' && id !== '..'
      )
    )
  );
  if (!uniqueIds.length) return result;

  const colRef = db.collection(collection);
  for (let i = 0; i < uniqueIds.length; i += 100) {
    const chunk = uniqueIds.slice(i, i + 100);
    const refs = chunk.map((id) => colRef.doc(id));
    const snaps = await db.getAll(...refs);
    for (const snap of snaps) {
      if (snap.exists) {
        const data = snap.data() as T | undefined;
        if (data) result.set(snap.id, data);
      }
    }
  }
  return result;
}

const REFERENCE_CACHE_PREFIX = 'fs:ref:';

export const invalidateFirestoreCache = (collection?: string): void => {
  if (collection) {
    cache.del(`${REFERENCE_CACHE_PREFIX}${collection}`);
    if (collection === FIRESTORE_COLLECTIONS.jobs) cache.del('jobs:');
    if (collection === FIRESTORE_COLLECTIONS.blogPosts) {
      cache.del('blogs:');
      cache.del('blog:');
    }
    if (collection === FIRESTORE_COLLECTIONS.emailTemplates) cache.del('email_tpl:');
  } else {
    cache.del(REFERENCE_CACHE_PREFIX);
  }
};

/**
 * Reads a small reference collection (users, clients, jobs, assessments, emailTemplates, universalForms)
 * with short-lived in-memory caching to keep Spark read usage minimal.
 */
export async function listCollectionCached<T = Record<string, any>>(
  collection: FirestoreCollectionName | string,
  ttlSeconds = 30,
  db: Firestore = requireFirestoreDb()
): Promise<T[]> {
  const key = `${REFERENCE_CACHE_PREFIX}${collection}`;
  if (ttlSeconds > 0 && process.env.NODE_ENV !== 'test') {
    const hit = cache.get<T[]>(key);
    if (hit) return hit;
  }
  const snap = await db.collection(collection).get();
  const rows = snap.docs.map((d) => ({ id: d.id, ...(d.data() as Record<string, any>) }) as T);
  if (ttlSeconds > 0 && process.env.NODE_ENV !== 'test') {
    cache.set(key, rows, ttlSeconds);
  }
  return rows;
}

export async function getUniqueLockOwner(
  collection: FirestoreCollectionName,
  field: string,
  rawValue: string,
  db: Firestore = requireFirestoreDb()
): Promise<string | null> {
  const normalized = String(rawValue || '').trim().toLowerCase().replace(/\//g, '_');
  if (!normalized) return null;
  const lockId = `${collection}__${field}__${normalized}`;
  const snap = await db.collection(FIRESTORE_COLLECTIONS.uniqueLocks).doc(lockId).get();
  if (!snap.exists) return null;
  const data = snap.data();
  return data?.docId ? String(data.docId) : null;
}

/**
 * Finds a single document using a unique lock first (1 read!), falling back to indexed query if lock is absent.
 */
export async function findByUniqueField<T = Record<string, any>>(
  prismaModel: string,
  field: string,
  value: string,
  db: Firestore = requireFirestoreDb()
): Promise<T | null> {
  const spec = getMappingSpec(prismaModel);
  const trimmed = String(value || '').trim();
  if (!trimmed) return null;

  const lockOwnerId = await getUniqueLockOwner(spec.firestoreCollection, field, trimmed, db);
  if (lockOwnerId) {
    const snap = await db.collection(spec.firestoreCollection).doc(lockOwnerId).get();
    if (snap.exists) return { id: snap.id, ...(snap.data() as Record<string, any>) } as T;
  }

  // Fallback query for records created without a lock or case-insensitive email
  const col = db.collection(spec.firestoreCollection);
  const queryField = field === 'email' ? 'emailLower' : field;
  const queryVal = field === 'email' ? trimmed.toLowerCase() : trimmed;
  let snap = await col.where(queryField, '==', queryVal).limit(1).get();
  if (snap.empty && field === 'email') {
    snap = await col.where('email', '==', trimmed.toLowerCase()).limit(1).get();
  }
  if (snap.empty) return null;
  const doc = snap.docs[0];
  return { id: doc.id, ...(doc.data() as Record<string, any>) } as T;
}

/**
 * Concurrency-safe atomic sequence allocation backed by _counters/{counterKey}.
 * Preserves the { currentSeq, prefix, updatedAt } document shape written during PostgreSQL->Firestore backfill.
 */
export async function allocateFirestoreSequenceBatch(
  counterKey: string,
  count: number,
  prefix: string,
  seedMaxSeqFn: (db: Firestore) => Promise<number>,
  db: Firestore = requireFirestoreDb()
): Promise<number[]> {
  if (!Number.isSafeInteger(count) || count < 0 || count > 10000) throw new FirestoreHttpError(400, 'Invalid sequence batch size');
  if (count === 0) return [];
  const safeKey = assertValidDocId(counterKey, 'counterKey');
  const counterRef = db.collection(FIRESTORE_COLLECTIONS.counters).doc(safeKey);

  // Check if counter needs initial seeding outside/before tx so tx stays clean & small
  const preSnap = await counterRef.get();
  const initialSeed = preSnap.exists ? 0 : await seedMaxSeqFn(db);

  const startSeq = await runFirestoreTransaction(async (tx) => {
    const snap = await tx.get(counterRef);
    let currentSeq = 0;
    if (snap.exists) {
      const raw = snap.data()?.currentSeq;
      if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) throw new Error('Invalid persisted sequence counter');
      currentSeq = raw;
    } else {
      if (!Number.isSafeInteger(initialSeed) || initialSeed < 0) throw new Error('Invalid sequence seed');
      currentSeq = initialSeed;
    }

    const nextStart = currentSeq + 1;
    const nextEnd = currentSeq + count;
    if (!Number.isSafeInteger(nextEnd)) throw new Error('Sequence exhausted');
    tx.set(
      counterRef,
      {
        currentSeq: nextEnd,
        prefix,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    return nextStart;
  }, db);

  const seqs: number[] = [];
  for (let i = 0; i < count; i += 1) {
    seqs.push(startSeq + i);
  }
  return seqs;
}

/**
 * Atomic creation of a Firestore document along with all PostgreSQL-equivalent UNIQUE locks.
 */
export async function createFirestoreModelDoc<T extends Record<string, any> = Record<string, any>>(
  prismaModel: string,
  rawRow: Record<string, any>,
  options?: {
    tx?: Transaction;
    db?: Firestore;
    skipUniqueFields?: string[];
  }
): Promise<T> {
  const db = options?.db || requireFirestoreDb();
  const spec = getMappingSpec(prismaModel);
  const nowIso = new Date().toISOString();
  const id = rawRow.id ? assertValidDocId(String(rawRow.id)) : randomUUID();

  const rowWithDefaults: Record<string, any> = {
    ...rawRow,
    id,
  };
  if (spec.dateFields.includes('createdAt') && !rowWithDefaults.createdAt) {
    rowWithDefaults.createdAt = nowIso;
  }
  if (spec.dateFields.includes('updatedAt') && !rowWithDefaults.updatedAt) {
    rowWithDefaults.updatedAt = nowIso;
  }

  const data = serializeRecordForFirestore(rowWithDefaults, spec);
  const skipSet = new Set(options?.skipUniqueFields || []);
  const locks = buildUniqueLockKeys(data, spec).filter((l) => !skipSet.has(l.field));

  const docRef = db.collection(spec.firestoreCollection).doc(id);
  const lockRefs = locks.map((l) => db.collection(FIRESTORE_COLLECTIONS.uniqueLocks).doc(l.lockId));

  const execute = async (tx: Transaction) => {
    // Nested creates use atomic create preconditions instead of reading after earlier writes.
    if (!options?.tx) {
    const snapshots = await tx.getAll(docRef, ...lockRefs);
    if (snapshots[0].exists) {
      throw new FirestoreHttpError(409, `${spec.prismaModel} record already exists.`, 'DOCUMENT_EXISTS');
    }
    const lockSnaps = snapshots.slice(1);
    for (let i = 0; i < lockSnaps.length; i += 1) {
      if (lockSnaps[i].exists) {
        throw new FirestoreHttpError(
          409,
          `A record with this ${locks[i].field} already exists.`,
          'UNIQUE_CONSTRAINT_VIOLATION'
        );
      }
    }
    }
    tx.create(docRef, data);
    locks.forEach((lock, i) => {
      tx.create(lockRefs[i], {
        collection: lock.collection,
        docId: lock.docId,
        field: lock.field,
        value: lock.value,
        updatedAt: nowIso,
      });
    });
  };

  if (options?.tx) {
    await execute(options.tx);
  } else {
    await runFirestoreTransaction(execute, db);
  }

  invalidateFirestoreCache(spec.firestoreCollection);
  return data as T;
}

/**
 * Atomic partial/full update with transactional _uniqueLocks reconciliation.
 */
export async function updateFirestoreModelDoc<T extends Record<string, any> = Record<string, any>>(
  prismaModel: string,
  id: string,
  update: Record<string, any> | ((previous: Record<string, any>) => Record<string, any>),
  options?: {
    db?: Firestore;
    tx?: Transaction;
    expectedUpdatedAt?: string | Date | null;
    skipUniqueFields?: string[];
  }
): Promise<T> {
  const db = options?.db || requireFirestoreDb();
  const safeId = assertValidDocId(id);
  const spec = getMappingSpec(prismaModel);
  const docRef = db.collection(spec.firestoreCollection).doc(safeId);
  const skipSet = new Set(options?.skipUniqueFields || []);

  const execute = async (tx: Transaction) => {
    const snap = await tx.get(docRef);
    const previous = snap.data();
    if (!snap.exists || !previous) {
      throw new FirestoreHttpError(404, `${spec.prismaModel} not found.`, 'RECORD_NOT_FOUND');
    }

    if (options?.expectedUpdatedAt) {
      const expectedTime = toDateOrNull(options.expectedUpdatedAt)?.getTime() ?? NaN;
      const currentTime = toDateOrNull(previous.updatedAt)?.getTime() ?? NaN;
      if (!Number.isFinite(expectedTime) || !Number.isFinite(currentTime) || currentTime !== expectedTime) {
        throw new FirestoreHttpError(
          409,
          'Record was modified by another user. Please refresh and try again.',
          'VERSION_CONFLICT'
        );
      }
    }

    const patch = typeof update === 'function' ? update({ ...previous, id: safeId }) : update;
    const nowIso = new Date().toISOString();
    const mergedRaw: Record<string, any> = {
      ...previous,
      ...patch,
      id: safeId,
    };
    if (spec.dateFields.includes('updatedAt') && patch.updatedAt === undefined) {
      mergedRaw.updatedAt = nowIso;
    }

    // Recompute normalized search helpers cleanly even if email/fullName cleared or updated
    const nextData = serializeRecordForFirestore(mergedRaw, spec);

    const oldLocks = buildUniqueLockKeys(previous, spec).filter((l) => !skipSet.has(l.field));
    const newLocks = buildUniqueLockKeys(nextData, spec).filter((l) => !skipSet.has(l.field));

    const oldLockMap = new Map(oldLocks.map((l) => [l.lockId, l]));
    const newLockMap = new Map(newLocks.map((l) => [l.lockId, l]));

    const toAcquire = newLocks.filter((l) => !oldLockMap.has(l.lockId));
    const toRelease = oldLocks.filter((l) => !newLockMap.has(l.lockId));

    const acquireRefs = toAcquire.map((l) => db.collection(FIRESTORE_COLLECTIONS.uniqueLocks).doc(l.lockId));
    const releaseRefs = toRelease.map((l) => db.collection(FIRESTORE_COLLECTIONS.uniqueLocks).doc(l.lockId));

    // Perform ALL Firestore transaction reads before ANY writes
    const acquireSnaps = acquireRefs.length > 0 ? await tx.getAll(...acquireRefs) : [];
    const releaseSnaps = releaseRefs.length > 0 ? await tx.getAll(...releaseRefs) : [];

    acquireSnaps.forEach((s, i) => {
      if (s.exists && s.data()?.docId !== safeId) {
        throw new FirestoreHttpError(
          409,
          `A record with this ${toAcquire[i].field} already exists.`,
          'UNIQUE_CONSTRAINT_VIOLATION'
        );
      }
    });

    toAcquire.forEach((lock, i) => {
      tx.set(acquireRefs[i], {
        collection: lock.collection,
        docId: safeId,
        field: lock.field,
        value: lock.value,
        updatedAt: nowIso,
      });
    });

    releaseSnaps.forEach((oldSnap, i) => {
      if (oldSnap.exists && oldSnap.data()?.docId === safeId) {
        tx.delete(releaseRefs[i]);
      }
    });

    tx.set(docRef, nextData);
    return nextData;
  };

  const updated = options?.tx
    ? await execute(options.tx)
    : await runFirestoreTransaction(execute, db);

  invalidateFirestoreCache(spec.firestoreCollection);
  return updated as T;
}

/**
 * Deletes a document and releases any owned _uniqueLocks atomically.
 */
export async function deleteFirestoreModelDoc(
  prismaModel: string,
  id: string,
  db: Firestore = requireFirestoreDb()
): Promise<Record<string, any>> {
  const safeId = assertValidDocId(id);
  const spec = getMappingSpec(prismaModel);
  const docRef = db.collection(spec.firestoreCollection).doc(safeId);

  const removed = await runFirestoreTransaction(async (tx) => {
    const snap = await tx.get(docRef);
    const previous = snap.data();
    if (!snap.exists || !previous) {
      throw new FirestoreHttpError(404, `${spec.prismaModel} not found.`, 'RECORD_NOT_FOUND');
    }

    const locks = buildUniqueLockKeys(previous, spec);
    const lockRefs = locks.map((l) => db.collection(FIRESTORE_COLLECTIONS.uniqueLocks).doc(l.lockId));
    const lockSnaps = lockRefs.length > 0 ? await tx.getAll(...lockRefs) : [];
    lockSnaps.forEach((s, i) => {
      if (s.exists && s.data()?.docId === safeId) {
        tx.delete(lockRefs[i]);
      }
    });
    tx.delete(docRef);
    return previous;
  }, db);

  invalidateFirestoreCache(spec.firestoreCollection);
  return removed;
}

/**
 * Deletes arbitrary document references in chunked 400-op batches (under Firestore's 500-op limit).
 */
export async function deleteRefsInBatches(
  refs: DocumentReference[],
  db: Firestore = requireFirestoreDb()
): Promise<void> {
  if (!refs.length) return;
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch();
    for (const ref of refs.slice(i, i + 400)) {
      batch.delete(ref);
    }
    await batch.commit();
  }
}

export const buildRecruiterJobAssignmentId = (jobId: string, recruiterId: string): string =>
  createHash('sha256').update(JSON.stringify([jobId, recruiterId])).digest('hex');
