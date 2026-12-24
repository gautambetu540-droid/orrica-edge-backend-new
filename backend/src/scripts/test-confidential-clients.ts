import assert from 'node:assert/strict';
import { publicJob, scopedJob, canViewJobClient } from '../utils/confidentialClient';
const secret = 'Synthetic Confidential Client';
const row = { id: 'job-1', clientId: 'private-id', client: { id: 'private-id', companyName: secret, website: 'https://private.example', contactEmail: 'private@example.test' },
  title: 'Customer Support', processName: 'Public Process', status: 'PUBLISHED',
  hiringProcess: { steps: [{ title: 'HR', description: 'First phase', clientId: 'private-id' }], walkInSession: { companyName: secret } },
  faqs: [{ question: 'When?', answer: 'Tomorrow', clientName: secret }], applicationQuestions: { clientName: secret }, createdById: 'internal-user' };
for (const role of [undefined, 'CANDIDATE', 'CLIENT', 'SUB_ADMIN', 'TEAM_LEADER', 'RECRUITER', 'FREELANCE_RECRUITER']) {
  const json = JSON.stringify(scopedJob(row, role, false));
  assert(!json.includes(secret), role);
  assert(!json.includes('private-id'), role);
  assert(!json.includes('private.example'), role);
  assert(!json.includes('internal-user'), role);
  assert.equal(scopedJob(row, role).publicEmployerName, 'Orrica Edge');
}
for (const role of ['SUPER_ADMIN','ADMIN','RECRUITER','FREELANCE_RECRUITER']) {
  const job = scopedJob(row, role, true);
  assert.equal(job.actualClientName, secret);
  assert(!JSON.stringify(job.client).includes('private.example'));
}
assert.equal(canViewJobClient('RECRUITER'), false);
assert.equal(canViewJobClient('RECRUITER', true), true);
assert.equal(scopedJob({ ...row, client: null }, 'SUPER_ADMIN').actualClientName, null);
assert.equal(scopedJob({ ...row, client: { id: 'placeholder', companyName: 'Orrica Edge LLP' } }, 'ADMIN').actualClientName, null);
assert.deepEqual(publicJob(row).hiringProcess, [{ title: 'HR', description: 'First phase' }]);
assert.equal(publicJob(row).processName, 'Public Process');
assert.equal(publicJob(row).title, 'Customer Support');
console.log('PASS: confidential job DTO, public nested metadata exclusion, and role matrix');
