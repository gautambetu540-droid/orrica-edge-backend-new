import { getApps } from 'firebase-admin/app';
import { FIRESTORE_SPARK_LIMITS } from '../migration/firestoreSchema';
import { initializeFirebase, parseFirebaseServiceAccount } from '../config/firebase';

const TARGET_PROJECT_ID = 'rojgarai-4df11';

interface MonitoringResponse {
  timeSeries?: Array<{
    points?: Array<{
      value?: {
        int64Value?: string;
        doubleValue?: number;
      };
    }>;
  }>;
  nextPageToken?: string;
}

interface TokenCredential {
  getAccessToken(): Promise<{ access_token: string }>;
}

const pacificMidnight = (now: Date): Date => {
  const dateParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string): number => {
    const value = dateParts.find((entry) => entry.type === type)?.value;
    if (!value) throw new Error(`Could not resolve Pacific date component: ${type}.`);
    return Number(value);
  };
  const targetUtc = Date.UTC(part('year'), part('month') - 1, part('day'));
  let candidateUtc = targetUtc;

  for (let attempt = 0; attempt < 3; attempt++) {
    const localParts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(candidateUtc));
    const values = Object.fromEntries(localParts.map(({ type, value }) => [type, Number(value)]));
    const observedAsUtc = Date.UTC(
      values.year,
      values.month - 1,
      values.day,
      values.hour,
      values.minute,
      values.second
    );
    candidateUtc += targetUtc - observedAsUtc;
  }

  return new Date(candidateUtc);
};

const fetchJson = async <T>(url: URL, accessToken: string): Promise<T> => {
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) {
    throw new Error(`Google Cloud API request failed (${response.status} ${response.statusText}).`);
  }
  return response.json() as Promise<T>;
};

const readDailyMetric = async (
  accessToken: string,
  metricType: string,
  startTime: Date,
  endTime: Date
): Promise<number> => {
  let pageToken: string | undefined;
  let pointCount = 0;
  let total = 0;

  do {
    const url = new URL(`https://monitoring.googleapis.com/v3/projects/${TARGET_PROJECT_ID}/timeSeries`);
    url.searchParams.set('filter', `metric.type="${metricType}"`);
    url.searchParams.set('interval.startTime', startTime.toISOString());
    url.searchParams.set('interval.endTime', endTime.toISOString());
    url.searchParams.set('pageSize', '10000');
    if (pageToken) url.searchParams.set('pageToken', pageToken);

    const result = await fetchJson<MonitoringResponse>(url, accessToken);
    for (const series of result.timeSeries || []) {
      for (const point of series.points || []) {
        pointCount++;
        total += Number(point.value?.int64Value || point.value?.doubleValue || 0);
      }
    }
    pageToken = result.nextPageToken;
  } while (pageToken);

  if (pointCount === 0 || !Number.isSafeInteger(total) || total < 0) {
    throw new Error(`Usage metric could not be verified: ${metricType}.`);
  }
  return total;
};

const verifyBillingDisabled = async (accessToken: string): Promise<boolean> => {
  const url = new URL(`https://cloudbilling.googleapis.com/v1/projects/${TARGET_PROJECT_ID}/billingInfo`);
  const result = await fetchJson<{ billingEnabled?: boolean }>(url, accessToken);
  if (typeof result.billingEnabled !== 'boolean') {
    throw new Error('Project billing status was not returned by Cloud Billing.');
  }
  if (result.billingEnabled) {
    throw new Error('Billing is enabled for the target project; this operation requires Firebase Spark and will stop.');
  }
  return result.billingEnabled;
};

async function main(): Promise<void> {
  const { account } = parseFirebaseServiceAccount(process.env.FIREBASE_SERVICE_ACCOUNT);
  if (!account || account.projectId !== TARGET_PROJECT_ID) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT must identify the approved Firebase project.');
  }
  if (process.env.FIREBASE_PROJECT_ID !== TARGET_PROJECT_ID) {
    throw new Error('FIREBASE_PROJECT_ID must be set to the approved Firebase project.');
  }

  initializeFirebase({ projectId: TARGET_PROJECT_ID, required: true });
  const app = getApps().find((candidate) => candidate.name === '[DEFAULT]');
  const credential = app?.options.credential as TokenCredential | undefined;
  if (!credential || typeof credential.getAccessToken !== 'function') {
    throw new Error('Firebase service-account credentials could not obtain a Google Cloud access token.');
  }
  const { access_token: accessToken } = await credential.getAccessToken();
  const now = new Date();
  const startTime = pacificMidnight(now);
  const billingEnabled = await verifyBillingDisabled(accessToken);

  const [reads, writes, deletes] = await Promise.all([
    readDailyMetric(accessToken, 'firestore.googleapis.com/document/read_count', startTime, now),
    readDailyMetric(accessToken, 'firestore.googleapis.com/document/write_count', startTime, now),
    readDailyMetric(accessToken, 'firestore.googleapis.com/document/delete_count', startTime, now),
  ]);
  const remaining = {
    reads: Math.max(0, FIRESTORE_SPARK_LIMITS.dailyReads - reads),
    writes: Math.max(0, FIRESTORE_SPARK_LIMITS.dailyWrites - writes),
    deletes: Math.max(0, FIRESTORE_SPARK_LIMITS.dailyDeletes - deletes),
  };

  console.log(JSON.stringify({
    projectId: TARGET_PROJECT_ID,
    billingEnabled,
    billingPlanCheck: 'Spark-compatible (billing disabled)',
    usageWindow: {
      startPacificMidnight: startTime.toISOString(),
      checkedAt: now.toISOString(),
      note: 'Cloud Monitoring can lag; keep a quota reserve and stop if any value is unavailable.',
    },
    dailyLimits: {
      reads: FIRESTORE_SPARK_LIMITS.dailyReads,
      writes: FIRESTORE_SPARK_LIMITS.dailyWrites,
      deletes: FIRESTORE_SPARK_LIMITS.dailyDeletes,
    },
    used: { reads, writes, deletes },
    remaining,
  }, null, 2));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : 'Unknown quota verification error.';
  console.error(`Firestore quota verification failed: ${message}`);
  process.exitCode = 1;
});
