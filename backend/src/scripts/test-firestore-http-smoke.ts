import assert from 'node:assert/strict';
import { once } from 'node:events';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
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
    console.log('Firestore login, inactive account, wrong password and MFA pending token checks passed');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err?: Error) => err ? reject(err) : resolve()));
  }
}
main().then(() => process.exit(process.exitCode || 0)).catch(err => { console.error(err); process.exit(1); });
