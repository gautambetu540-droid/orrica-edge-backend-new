import { FIRESTORE_SPARK_LIMITS } from './firestoreSchema';

export const FIRESTORE_MANUAL_QUOTA_MAX_AGE_MS = 10 * 60 * 1000;

export const FIRESTORE_PRODUCTION_TRAFFIC_RESERVE = {
  reads: 13_000,
  writes: 1_000,
  deletes: 1_000,
} as const;

export interface FirestoreQuotaUsage {
  reads: number;
  writes: number;
  deletes: number;
}

export interface ManualFirestoreQuotaInput {
  projectId: string;
  sparkFreeConfirmed: boolean;
  currentDailyWindowConfirmed: boolean;
  verifiedAt: string;
  usage: FirestoreQuotaUsage;
  productionTrafficReserve: FirestoreQuotaUsage;
}

const validateCount = (
  label: string,
  value: number,
  limit: number
): void => {
  if (!Number.isSafeInteger(value) || value < 0 || value > limit) {
    throw new Error(`${label} must be a whole number between 0 and ${limit}.`);
  }
};

export const calculateManualFirestoreQuotaBudget = (
  input: ManualFirestoreQuotaInput,
  now = new Date()
): {
  projectId: string;
  source: 'operator-confirmed-firebase-console';
  billingApiChecked: false;
  usageWindow: 'operator-confirmed-current-daily-window';
  verifiedAt: string;
  dailyLimits: FirestoreQuotaUsage;
  used: FirestoreQuotaUsage;
  remaining: FirestoreQuotaUsage;
  productionTrafficReserve: FirestoreQuotaUsage;
  availableAfterTrafficReserve: FirestoreQuotaUsage;
} => {
  if (input.projectId !== 'rojgarai-4df11') {
    throw new Error('Manual quota verification is restricted to project rojgarai-4df11.');
  }
  if (!input.sparkFreeConfirmed) {
    throw new Error('Explicitly confirm in Firebase console that the project remains on the free Spark plan.');
  }
  if (!input.currentDailyWindowConfirmed) {
    throw new Error('Explicitly confirm the usage values are upper bounds for the current daily quota window.');
  }

  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(input.verifiedAt)) {
    throw new Error('--verified-at must be an ISO-8601 UTC timestamp.');
  }
  const verifiedAtMs = Date.parse(input.verifiedAt);
  const ageMs = now.getTime() - verifiedAtMs;
  if (
    !Number.isFinite(verifiedAtMs) ||
    ageMs < -2 * 60 * 1000 ||
    ageMs > FIRESTORE_MANUAL_QUOTA_MAX_AGE_MS
  ) {
    throw new Error('Firebase console usage verification must be no more than 10 minutes old.');
  }

  const dailyLimits: FirestoreQuotaUsage = {
    reads: FIRESTORE_SPARK_LIMITS.dailyReads,
    writes: FIRESTORE_SPARK_LIMITS.dailyWrites,
    deletes: FIRESTORE_SPARK_LIMITS.dailyDeletes,
  };
  for (const key of Object.keys(dailyLimits) as Array<keyof FirestoreQuotaUsage>) {
    validateCount(`${key} usage`, input.usage[key], dailyLimits[key]);
    validateCount(`${key} production traffic reserve`, input.productionTrafficReserve[key], dailyLimits[key]);
    const minimumReserve = Math.max(
      FIRESTORE_PRODUCTION_TRAFFIC_RESERVE[key],
      input.usage[key]
    );
    if (input.productionTrafficReserve[key] < minimumReserve) {
      throw new Error(
        `${key} production traffic reserve must be at least ${minimumReserve} ` +
        '(the larger of the prior observed usage and the minimum reserve).'
      );
    }
  }

  const remaining = {
    reads: dailyLimits.reads - input.usage.reads,
    writes: dailyLimits.writes - input.usage.writes,
    deletes: dailyLimits.deletes - input.usage.deletes,
  };
  const availableAfterTrafficReserve = {
    reads: remaining.reads - input.productionTrafficReserve.reads,
    writes: remaining.writes - input.productionTrafficReserve.writes,
    deletes: remaining.deletes - input.productionTrafficReserve.deletes,
  };
  if (Object.values(availableAfterTrafficReserve).some((value) => value <= 0)) {
    throw new Error('Insufficient Spark headroom after preserving production traffic reserves; stop.');
  }

  return {
    projectId: input.projectId,
    source: 'operator-confirmed-firebase-console',
    billingApiChecked: false,
    usageWindow: 'operator-confirmed-current-daily-window',
    verifiedAt: new Date(verifiedAtMs).toISOString(),
    dailyLimits,
    used: input.usage,
    remaining,
    productionTrafficReserve: input.productionTrafficReserve,
    availableAfterTrafficReserve,
  };
};
