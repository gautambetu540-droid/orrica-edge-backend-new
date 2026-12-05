import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dotenv from 'dotenv';
import path from 'node:path';
import {
  parseFirebaseServiceAccount,
  resolveFirebaseProjectId,
  initializeFirebase,
  getFirestoreDb,
  getFirebaseAuth,
  getFirebaseStatus,
  verifyFirebaseConnection,
  redactCredentialError,
  maskServiceAccountEmail,
  resetFirebaseForTests,
} from '../config/firebase';
import { getDataStoreStatus, shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import {
  PRISMA_TO_FIRESTORE_MAPPINGS,
  serializeRecordForFirestore,
  buildUniqueLockKeys,
} from '../migration/firestoreSchema';
import { analyzeAndPlanMigration } from './migrate-postgres-to-firestore';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });

const buildEphemeralServiceAccountJson = (projectId: string) => {
  // Generate an ephemeral RSA private key in memory exclusively for offline parser/SDK unit tests.
  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  return {
    type: 'service_account',
    project_id: projectId,
    private_key_id: 'ephemeral-test-key-id',
    private_key: privateKey,
    client_email: `firebase-adminsdk-test@${projectId}.iam.gserviceaccount.com`,
    client_id: '100000000000000000000',
  };
};

async function runFirebaseTests() {
  console.log('\n======================================================');
  console.log('🔥 RUNNING FIREBASE ADMIN SDK & CONNECTION TEST SUITE');
  console.log('======================================================\n');

  const savedEnv = {
    FIREBASE_SERVICE_ACCOUNT: process.env.FIREBASE_SERVICE_ACCOUNT,
    FIREBASE_PROJECT_ID: process.env.FIREBASE_PROJECT_ID,
    FIRESTORE_EMULATOR_HOST: process.env.FIRESTORE_EMULATOR_HOST,
  };

  try {
    // ------------------------------------------------------------------
    // 1. Offline Unit & Security Tests (using ephemeral runtime test keys)
    // ------------------------------------------------------------------
    await resetFirebaseForTests();
    delete process.env.FIREBASE_SERVICE_ACCOUNT;
    delete process.env.FIREBASE_PROJECT_ID;
    delete process.env.FIRESTORE_EMULATOR_HOST;

    // Test A: Safe non-crashing state when Firebase env vars are not configured yet
    const unconfiguredApp = initializeFirebase({ serviceAccountRaw: '', projectId: '', required: false });
    assert.equal(unconfiguredApp, null, 'Expected null app when Firebase is unconfigured and not required');
    const unconfiguredStatus = getFirebaseStatus();
    assert.equal(unconfiguredStatus.configured, false);
    assert.equal(unconfiguredStatus.initialized, false);
    const unconfiguredProbe = await verifyFirebaseConnection(1000);
    assert.equal(unconfiguredProbe.status, 'not_configured');
    assert.equal(unconfiguredProbe.ok, false);
    console.log('✅ PASS: Safe graceful behavior when FIREBASE_SERVICE_ACCOUNT is unset');

    // Test B: Raw JSON parsing + escaped \\n normalization
    const testProjectId = 'orrica-edge-test-project';
    const ephemeralAccount = buildEphemeralServiceAccountJson(testProjectId);
    const rawJsonEscaped = JSON.stringify(ephemeralAccount).replace(/\\n/g, '\\\\n');
    const parsedFromJson = parseFirebaseServiceAccount(rawJsonEscaped);
    assert.equal(parsedFromJson.source, 'env_json');
    assert.equal(parsedFromJson.account?.projectId, testProjectId);
    assert.equal(parsedFromJson.account?.clientEmail, ephemeralAccount.client_email);
    assert.ok(parsedFromJson.account?.privateKey.includes('\n'), 'Expected normalized multi-line PEM private key');
    console.log('✅ PASS: Raw JSON & escaped newline private key parsing');

    // Test C: Base64-encoded JSON parsing (Render/CI safe format)
    const base64Payload = Buffer.from(JSON.stringify(ephemeralAccount), 'utf8').toString('base64');
    const parsedFromBase64 = parseFirebaseServiceAccount(base64Payload);
    assert.equal(parsedFromBase64.source, 'env_base64');
    assert.equal(parsedFromBase64.account?.projectId, testProjectId);
    console.log('✅ PASS: Base64-encoded FIREBASE_SERVICE_ACCOUNT parsing');

    // Test D: Project ID resolution (explicit env override vs JSON fallback)
    assert.equal(
      resolveFirebaseProjectId(parsedFromJson.account, 'explicit-project-id'),
      'explicit-project-id'
    );
    assert.equal(resolveFirebaseProjectId(parsedFromJson.account, ''), testProjectId);
    console.log('✅ PASS: FIREBASE_PROJECT_ID resolution');

    // Test E: Rejection of invalid JSON / missing fields + secret redaction
    assert.throws(() => parseFirebaseServiceAccount('{bad json'), /malformed JSON/i);
    assert.throws(
      () => parseFirebaseServiceAccount(JSON.stringify({ ...ephemeralAccount, type: 'authorized_user' })),
      /Unsupported Firebase credential type/i
    );
    assert.throws(
      () => parseFirebaseServiceAccount(JSON.stringify({ ...ephemeralAccount, private_key: 'not-a-key' })),
      /missing a valid PEM/i
    );
    const redacted = redactCredentialError(
      new Error(`Invalid cert: ${ephemeralAccount.private_key}`)
    );
    assert.ok(!redacted.includes('MIIE'), 'Redacted error must never expose private key material');
    assert.ok(redacted.includes('[REDACTED_PRIVATE_KEY]'));
    assert.equal(maskServiceAccountEmail(ephemeralAccount.client_email)?.startsWith('f***@'), true);
    console.log('✅ PASS: Credential validation & secret redaction');

    // Test F: Singleton Firebase Admin App + Firestore + Auth initialization via environment variables
    await resetFirebaseForTests();
    process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify(ephemeralAccount);
    process.env.FIREBASE_PROJECT_ID = testProjectId;
    const app = initializeFirebase({ required: true });
    assert.ok(app, 'Expected Firebase App instance');
    const db = getFirestoreDb();
    const auth = getFirebaseAuth();
    assert.ok(db, 'Expected Firestore instance');
    assert.ok(auth, 'Expected Firebase Auth instance');
    const initStatus = getFirebaseStatus();
    assert.equal(initStatus.configured, true);
    assert.equal(initStatus.initialized, true);
    assert.equal(initStatus.projectId, testProjectId);
    assert.equal(initStatus.error, null);
    console.log('✅ PASS: Firebase Admin SDK singleton App, Firestore & Auth initialization');

    // Test G: Phase 1-2 Data Store Guard, Schema Mapping & Dry-Run Spark Estimator
    delete process.env.DATA_STORE_MODE;
    delete process.env.FIRESTORE_READ_DOMAINS;
    const storeStatus = getDataStoreStatus();
    assert.equal(storeStatus.mode, 'postgres');
    assert.equal(storeStatus.primaryReadStore, 'postgres');
    assert.equal(storeStatus.dualWriteEnabled, false);
    assert.equal(shouldReadFromFirestore('candidates'), false);
    assert.equal(PRISMA_TO_FIRESTORE_MAPPINGS.length, 27);

    const candidateSpec = PRISMA_TO_FIRESTORE_MAPPINGS.find((m) => m.prismaModel === 'candidate')!;
    const serializedCandidate = serializeRecordForFirestore(
      {
        id: 'cand-uuid-1',
        candidateCode: 'OE-CAND-0042',
        fullName: 'Asha Verma',
        email: 'Asha@Example.com',
        phone: '+919999999999',
        totalExperience: { toNumber: () => 2.5 },
        createdAt: new Date('2026-12-01T00:00:00Z'),
      },
      candidateSpec
    );
    assert.equal(serializedCandidate.totalExperience, 2.5);
    assert.equal(serializedCandidate.emailLower, 'asha@example.com');
    const locks = buildUniqueLockKeys(serializedCandidate, candidateSpec);
    assert.equal(locks.length, 3); // candidateCode, phone, email

    const dryRun = analyzeAndPlanMigration(
      { candidate: [serializedCandidate], job: [], application: [], assessment: [], assessmentAttempt: [], interview: [] },
      'backup-file',
      'DRY-RUN'
    );
    assert.equal(dryRun.summary.mode, 'DRY-RUN');
    assert.equal(dryRun.summary.totalDataDocs, 1);
    assert.equal(dryRun.summary.totalUniqueLockDocs, 3);
    assert.equal(dryRun.summary.totalEstimatedWrites, 5); // 1 candidate + 3 uniqueLocks + 1 counter
    assert.equal(dryRun.summary.sparkQuotaAssessment.fitsSparkStorage1GiB, true);
    assert.equal(dryRun.summary.sparkQuotaAssessment.fitsSingleDaySpark20kWrites, true);
    assert.equal(dryRun.candidateMaxSeq, 42);
    console.log('✅ PASS: Phase 1-2 schema mapping, Postgres-primary guard, and dry-run Spark estimator');

    // ------------------------------------------------------------------
    // 2. Live Environment Verification (runs only if live env vars are present)
    // ------------------------------------------------------------------
    await resetFirebaseForTests();
    if (savedEnv.FIREBASE_SERVICE_ACCOUNT !== undefined) {
      process.env.FIREBASE_SERVICE_ACCOUNT = savedEnv.FIREBASE_SERVICE_ACCOUNT;
    } else {
      delete process.env.FIREBASE_SERVICE_ACCOUNT;
    }
    if (savedEnv.FIREBASE_PROJECT_ID !== undefined) {
      process.env.FIREBASE_PROJECT_ID = savedEnv.FIREBASE_PROJECT_ID;
    } else {
      delete process.env.FIREBASE_PROJECT_ID;
    }
    if (savedEnv.FIRESTORE_EMULATOR_HOST !== undefined) {
      process.env.FIRESTORE_EMULATOR_HOST = savedEnv.FIRESTORE_EMULATOR_HOST;
    } else {
      delete process.env.FIRESTORE_EMULATOR_HOST;
    }

    if ((process.env.FIREBASE_SERVICE_ACCOUNT || '').trim()) {
      const liveApp = initializeFirebase({
        serviceAccountRaw: process.env.FIREBASE_SERVICE_ACCOUNT,
        projectId: process.env.FIREBASE_PROJECT_ID,
      });
      assert.ok(liveApp, 'Expected live Firebase app to initialize from environment');
      const liveResult = await verifyFirebaseConnection(5000);
      console.log('ℹ️  LIVE PROBE RESULT:', JSON.stringify({
        ok: liveResult.ok,
        status: liveResult.status,
        projectId: liveResult.projectId,
        latencyMs: liveResult.latencyMs,
        collectionsCount: liveResult.collectionsCount,
        error: liveResult.error,
      }));
      assert.equal(liveResult.ok, true, `Live Firestore probe failed: ${liveResult.error}`);
      console.log('✅ PASS: Live Firestore connection & collection listing succeeded');
    } else {
      console.log(
        '⏭️  SKIPPED LIVE FIRESTORE PROBE: FIREBASE_SERVICE_ACCOUNT is not set in local .env yet. Configure FIREBASE_SERVICE_ACCOUNT & FIREBASE_PROJECT_ID to run the live Firestore check.'
      );
    }

    console.log('\n🎉 ALL EXECUTED FIREBASE SDK & SECURITY CHECKS PASSED!\n');
  } finally {
    await resetFirebaseForTests();
    if (savedEnv.FIREBASE_SERVICE_ACCOUNT !== undefined) {
      process.env.FIREBASE_SERVICE_ACCOUNT = savedEnv.FIREBASE_SERVICE_ACCOUNT;
    } else {
      delete process.env.FIREBASE_SERVICE_ACCOUNT;
    }
    if (savedEnv.FIREBASE_PROJECT_ID !== undefined) {
      process.env.FIREBASE_PROJECT_ID = savedEnv.FIREBASE_PROJECT_ID;
    } else {
      delete process.env.FIREBASE_PROJECT_ID;
    }
    if (savedEnv.FIRESTORE_EMULATOR_HOST !== undefined) {
      process.env.FIRESTORE_EMULATOR_HOST = savedEnv.FIRESTORE_EMULATOR_HOST;
    } else {
      delete process.env.FIRESTORE_EMULATOR_HOST;
    }
  }
}

runFirebaseTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ FIREBASE TEST FAILED:', redactCredentialError(err));
    process.exit(1);
  });
