import assert from 'node:assert/strict';
import { once } from 'node:events';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { generate } from 'otplib';
async function main() {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^(127\.0\.0\.1|localhost):\d+$/);
  assert.match(process.env.FIREBASE_PROJECT_ID || '', /^demo-/);
  assert.equal(process.env.DATA_STORE_MODE, 'firestore');
  assert.ok(!process.env.FIREBASE_SERVICE_ACCOUNT);
  const { default: app } = require('../server') as typeof import('../server');
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = 'http://127.0.0.1:' + address.port;
    const health = await fetch(base + '/health');
    assert.equal(health.status, 200);
    const body = await health.json() as any;
    assert.equal(body.dataStoreMode, 'firestore');
    assert.equal(body.database.engine, 'firestore');
    assert.equal(body.database.status, 'connected');
    for (const route of ['/api/dashboard/admin', '/api/dashboard/recruiter', '/api/dashboard/tl', '/api/dashboard/stats']) {
      const response = await fetch(base + route);
      assert.equal(response.status, 401, route);
      await response.text();
    }
    const secret = process.env.JWT_ACCESS_SECRET!;
    assert.ok(secret);
    const token = (role: string, extra: Record<string, string> = {}) => jwt.sign({ userId: 'ci-smoke-user', email: 'ci@example.invalid', role, ...extra }, secret, { expiresIn: '5m' });
    const check = async (route: string, bearer: string, status: number) => {
      const response = await fetch(base + route, { headers: { Authorization: 'Bearer ' + bearer } });
      assert.equal(response.status, status, route);
      await response.text();
    };
    await check('/api/dashboard/admin', 'invalid-token', 401);
    await check('/api/dashboard/admin', token('RECRUITER'), 403);
    await check('/api/dashboard/tl', token('RECRUITER'), 403);
    await check('/api/dashboard/admin', token('ADMIN', { mfaState: 'CHALLENGE_REQUIRED' }), 403);
    await check('/api/dashboard/admin', token('ADMIN', { mfaState: 'SETUP_REQUIRED' }), 403);
    const { requireFirestoreDb } = require('../config/firebase') as typeof import('../config/firebase');
    const { FIRESTORE_COLLECTIONS } = require('../migration/firestoreSchema') as typeof import('../migration/firestoreSchema');
    const users = requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.users);
    const password = 'CI-only-password-123!';
    const passwordHash = await bcrypt.hash(password, 4);
    for (const [id, active, mfa] of [['ci-login-setup', true, false], ['ci-login-challenge', true, true], ['ci-login-inactive', false, false]] as const) {
      await users.doc(id).set({ id, email: id + '@example.com', fullName: 'CI User', role: 'RECRUITER', isActive: active, mfaEnabled: mfa, passwordHash, mustSetPassword: false });
    }
    const login = async (id: string, pw: string, expected: number) => {
      const response = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email: id + '@example.com', password: pw }) });
      assert.equal(response.status, expected, id);
      return await response.json() as any;
    };
    await login('ci-login-inactive', password, 401);
    await login('ci-login-setup', 'wrong-password', 401);
    const setup = await login('ci-login-setup', password, 200);
    assert.equal(setup.data.requiresMfaSetup, true);
    await check('/api/auth/me', setup.data.token, 403);
    const challenge = await login('ci-login-challenge', password, 200);
    assert.equal(challenge.data.requiresMfa, true);
    await check('/api/auth/me', challenge.data.token, 403);
    const post = async (route: string, bearer: string, payload: object, status: number) => {
      const response = await fetch(base + route, { method: 'POST', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      assert.equal(response.status, status, route);
      return await response.json() as any;
    };
    const enrollment = await post('/api/auth/mfa/setup', setup.data.token, {}, 200);
    const code = await generate({ secret: enrollment.data.secret });
    const verified = await post('/api/auth/mfa/verify-setup', setup.data.token, { code }, 200);
    assert.equal(verified.data.backupCodes.length, 10);
    await check('/api/auth/me', verified.data.token, 200);
    const pending = await login('ci-login-setup', password, 200);
    const recovered = await post('/api/auth/mfa/verify', pending.data.token, { backupCode: verified.data.backupCodes[0] }, 200);
    await check('/api/auth/me', recovered.data.token, 200);
    await post('/api/auth/mfa/verify', pending.data.token, { backupCode: verified.data.backupCodes[0] }, 401);
    for (const route of ['/api/candidates', '/api/candidates/archived/count', '/api/applications']) {
      await check(route, recovered.data.token, 200);
      await check(route, 'invalid-token', 401);
      await check(route, token('ADMIN'), 200);
    }
    await check('/api/jobs', recovered.data.token, 200);
    await check('/api/jobs', token('ADMIN'), 200);
    const admin = token('ADMIN');
    const candidatePayload = { fullName: 'CI Candidate CRUD', phone: '9876504321', email: 'ci-crud@example.invalid', location: 'CI City' };
    const created = await post('/api/candidates', admin, candidatePayload, 201);
    const candidateId = created.data.candidate.id;
    assert.ok(candidateId);
    const candidateRoute = '/api/candidates/' + encodeURIComponent(candidateId);
    await check(candidateRoute, admin, 200);
    await post('/api/candidates', admin, candidatePayload, 409);
    await check(candidateRoute, token('SUB_ADMIN'), 403);
    const mutate = async (method: string, bearer: string, expected: number, payload?: object) => {
      const response = await fetch(base + candidateRoute, { method, headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, ...(payload ? { body: JSON.stringify(payload) } : {}) });
      const result = await response.text();
      assert.equal(response.status, expected, method + ' ' + candidateRoute + ': ' + result);
      return JSON.parse(result);
    };
    await mutate('PATCH', admin, 200, { location: 'Updated CI City' });
    const updated = await fetch(base + candidateRoute, { headers: { Authorization: 'Bearer ' + admin } });
    assert.equal(updated.status, 200);
    assert.equal((await updated.json() as any).data.candidate.location, 'Updated CI City');
    await mutate('DELETE', token('SUB_ADMIN'), 404);
    await mutate('DELETE', admin, 200);
    await check(candidateRoute, admin, 404);
    const clientId = '12345678-1234-4234-8234-123456789abc';
    await requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.clients).doc(clientId).set({ id: clientId, companyName: 'CI Client', status: 'ACTIVE' });
    const jobPayload = { title: 'CI Job CRUD', clientId, location: 'CI City', contentHtml: '<p>CI job description</p>', status: 'DRAFT' };
    await post('/api/jobs', recovered.data.token, jobPayload, 403);
    const createdJob = await post('/api/jobs', admin, jobPayload, 201);
    const job = createdJob.data.job;
    assert.ok(job.id && job.slug && job.jobCode);
    const jobRoute = '/api/jobs/' + encodeURIComponent(job.id);
    await check(jobRoute, admin, 200);
    const jobPatch = await fetch(base + jobRoute, { method: 'PATCH', headers: { Authorization: 'Bearer ' + admin, 'Content-Type': 'application/json' }, body: JSON.stringify({ vacancies: 5 }) });
    assert.equal(jobPatch.status, 200, await jobPatch.text());
    const storedJob = await requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.jobs).doc(job.id).get();
    assert.equal(storedJob.data()?.vacancies, 5);
    const linked = await post('/api/candidates', admin, { ...candidatePayload, phone: '9876504322', email: 'ci-linked@example.invalid' }, 201);
    const linkedId = linked.data.candidate.id;
    const applicationId = '12345678-1234-4234-8234-123456789abd';
    const db = requireFirestoreDb();
    await db.collection(FIRESTORE_COLLECTIONS.applications).doc(applicationId).set({ id: applicationId, applicationCode: 'CI-APP-STAGE', candidateId: linkedId, jobId: job.id, status: 'Submitted', stage: 'APPLIED', timeline: [], internalNotes: [], recruiterId: null });
    const stageRoute = '/api/applications/' + applicationId + '/stage';
    const stagePatch = async (bearer: string, stage: string, expected: number) => {
      const response = await fetch(base + stageRoute, { method: 'PATCH', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ stage, note: 'CI stage verification' }) });
      const result = await response.text();
      assert.equal(response.status, expected, stageRoute + ': ' + result);
    };
    await stagePatch(admin, 'INVALID_STAGE', 400);
    await stagePatch(recovered.data.token, 'Screening', 403);
    await stagePatch(admin, 'Screening', 200);
    const storedApplication = (await db.collection(FIRESTORE_COLLECTIONS.applications).doc(applicationId).get()).data();
    assert.equal(storedApplication?.stage, 'SCREENING');
    assert.equal(storedApplication?.status, 'Screening');
    assert.equal((await db.collection(FIRESTORE_COLLECTIONS.candidates).doc(linkedId).get()).data()?.status, 'Screening');
    const interviewPayload = { applicationId, roundName: 'CI HR Round', scheduledAt: new Date(Date.now() + 86400000).toISOString(), interviewerName: 'CI Interviewer' };
    await post('/api/interviews', recovered.data.token, interviewPayload, 403);
    const scheduled = await post('/api/interviews', admin, interviewPayload, 200);
    const interviewId = scheduled.data.interview.id;
    assert.ok(interviewId);
    assert.equal((await db.collection(FIRESTORE_COLLECTIONS.applications).doc(applicationId).get()).data()?.stage, 'INTERVIEW');
    assert.equal((await db.collection(FIRESTORE_COLLECTIONS.candidates).doc(linkedId).get()).data()?.status, 'INTERVIEW');
    const interviewRoute = '/api/interviews/' + interviewId + '/status';
    for (const [bearer, expected] of [[recovered.data.token, 403], [admin, 200]] as const) {
      const response = await fetch(base + interviewRoute, { method: 'PATCH', headers: { Authorization: 'Bearer ' + bearer, 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'COMPLETED', feedbackRating: 4 }) });
      assert.equal(response.status, expected, await response.text());
    }
    assert.equal((await db.collection(FIRESTORE_COLLECTIONS.interviews).doc(interviewId).get()).data()?.status, 'COMPLETED');
    // Public application flow: closed jobs rejected, published jobs accept once.
    const publicPayload = { jobId: job.id, fullName: 'CI Public Applicant', email: 'ci-public@example.invalid', phone: '9876504323', location: 'CI City' };
    await post('/api/applications/apply', '', publicPayload, 404);
    await db.collection(FIRESTORE_COLLECTIONS.jobs).doc(job.id).update({ status: 'PUBLISHED' });
    const publicApplication = await post('/api/applications/apply', '', publicPayload, 201);
    assert.ok(publicApplication.data.applicationId && publicApplication.data.candidateId);
    await post('/api/applications/apply', '', publicPayload, 409);
    const publicStored = await db.collection(FIRESTORE_COLLECTIONS.applications).doc(publicApplication.data.applicationId).get();
    assert.equal(publicStored.data()?.candidateId, publicApplication.data.candidateId);
    assert.equal(publicStored.data()?.jobId, job.id);
    assert.equal(publicStored.data()?.stage, 'APPLIED');
    const deniedJobDelete = await fetch(base + jobRoute, { method: 'DELETE', headers: { Authorization: 'Bearer ' + recovered.data.token } });
    assert.equal(deniedJobDelete.status, 403);
    const jobDelete = await fetch(base + jobRoute, { method: 'DELETE', headers: { Authorization: 'Bearer ' + admin } });
    assert.equal(jobDelete.status, 200, await jobDelete.text());
    assert.equal((await requireFirestoreDb().collection(FIRESTORE_COLLECTIONS.jobs).doc(job.id).get()).exists, false);
    const publicJobs = await fetch(base + '/api/jobs');
    assert.equal(publicJobs.status, 200);
    await publicJobs.text();
    await check('/api/dashboard/recruiter', recovered.data.token, 200);
    await check('/api/dashboard/stats', recovered.data.token, 403);
    await check('/api/dashboard/stats', token('SUB_ADMIN'), 403);
    await check('/api/dashboard/tl?teamLeaderId=other-team', token('SUB_ADMIN'), 403);
    await check('/api/dashboard/stats', token('ADMIN'), 200);
    await check('/api/dashboard/admin', token('ADMIN'), 200);
    await check('/api/dashboard/admin', recovered.data.token, 403);
    await check('/api/dashboard/tl', recovered.data.token, 403);
    const payoutId = 'ci-payout';
    await db.collection(FIRESTORE_COLLECTIONS.payouts).doc(payoutId).set({ id: payoutId, amount: 2500, status: 'PENDING', createdAt: new Date().toISOString() });
    const portal = async (bearer: string) => {
      const response = await fetch(base + '/api/admin/portal-data', { headers: { Authorization: 'Bearer ' + bearer } });
      const result = await response.text();
      assert.equal(response.status, 200, result);
      return JSON.parse(result).data;
    };
    assert.ok((await portal(admin)).payouts.some((p: any) => p.id === payoutId && p.amount === 2500));
    const subPortal = await portal(token('SUB_ADMIN'));
    assert.deepEqual(subPortal.payouts, []);
    assert.deepEqual(subPortal.invoices, []);
    await check('/api/admin/portal-data', recovered.data.token, 403);
    // Audit remaining operational read routes with PostgreSQL deliberately unreachable.
    for (const route of ['/api/clients', '/api/blogs/admin', '/api/inquiries', '/api/notifications', '/api/email-templates', '/api/email-templates/logs', '/api/universal-forms', '/api/search?q=CI', '/api/team-leader/pending', '/api/team-leader/team-members', '/api/admin/team-calling/summary', '/api/admin/audit-logs', '/api/admin/employees', '/api/recruiters', '/api/walk-in/sessions', '/api/walk-in/locations']) {
      await check(route, admin, 200);
      await check(route, 'invalid-token', 401);
    }
    console.log('Firestore MFA enrollment, recovery and authenticated recruiter dashboard checks passed');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err?: Error) => err ? reject(err) : resolve()));
  }
}
main().then(() => process.exit(process.exitCode || 0)).catch(err => { console.error(err); process.exit(1); });
