import assert from 'node:assert/strict';
import { once } from 'node:events';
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
    console.log('Firestore HTTP health and unauthenticated dashboard checks passed');
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err?: Error) => err ? reject(err) : resolve()));
  }
}
main().then(() => process.exit(process.exitCode || 0)).catch(err => { console.error(err); process.exit(1); });
