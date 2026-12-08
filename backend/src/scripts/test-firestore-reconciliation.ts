import assert from 'node:assert/strict';
import {
  buildReconciliationPlan,
  type ExistingDocument,
} from './reconcile-postgres-to-firestore';
import type { MigrationBatchItem } from './migrate-postgres-to-firestore';

const user = (docId: string, name: string): MigrationBatchItem => ({
  collection: 'users',
  docId,
  data: { id: docId, name },
});

const lock = (docId: string, ownerId: string): MigrationBatchItem => ({
  collection: '_uniqueLocks',
  docId,
  data: {
    collection: 'users',
    docId: ownerId,
    field: 'email',
    value: `${ownerId}@example.test`,
  },
});

const testIncrementalActionsAndLockConflicts = (): void => {
  const batches = [
    user('missing', 'New'),
    user('changed', 'PostgreSQL'),
    user('same', 'Same'),
    lock('new-lock', 'missing'),
    lock('conflicted-lock', 'changed'),
  ];
  const existing = new Map<string, ExistingDocument>([
    ['users/changed', { exists: true, data: { id: 'changed', name: 'Old' } }],
    ['users/same', { exists: true, data: { id: 'same', name: 'Same' } }],
    ['_uniqueLocks/conflicted-lock', {
      exists: true,
      data: { collection: 'users', docId: 'another-user', field: 'email', value: 'elsewhere' },
    }],
  ]);
  const plan = buildReconciliationPlan(
    batches,
    existing,
    { currentSeq: 9, prefix: 'OE-CAND-', backupChecksumSha256: 'old' },
    4,
    'new-checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.deepEqual(plan.inserts.map((item) => item.docId), ['missing']);
  assert.deepEqual(plan.updates.map((item) => item.docId), ['changed']);
  assert.deepEqual(plan.skipped.map((item) => item.docId), ['same']);
  assert.equal(plan.lockInserts.length, 1);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].type, 'unique_lock_owned_by_another_record');
  assert.equal(plan.counter.nextSeq, 9);
  assert.equal(plan.counter.action, 'update');
};

const testDuplicateSourceIdsAreBlocked = (): void => {
  const plan = buildReconciliationPlan(
    [user('duplicate', 'One'), user('duplicate', 'Two')],
    new Map(),
    undefined,
    0,
    'checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].type, 'duplicate_source_document_id');
  assert.equal(plan.inserts.length, 1);
};

const testVerifiedStaleDocumentsAndLocksArePlannedForDeletion = (): void => {
  const sourceUser: MigrationBatchItem = {
    collection: 'users',
    docId: 'current',
    data: { id: 'current', name: 'Current', email: 'new@example.test' },
  };
  const expectedLock: MigrationBatchItem = {
    collection: '_uniqueLocks',
    docId: 'users__email__new@example.test',
    data: {
      collection: 'users',
      docId: 'current',
      field: 'email',
      value: 'new@example.test',
    },
  };
  const plan = buildReconciliationPlan(
    [sourceUser, expectedLock],
    new Map<string, ExistingDocument>([
      ['users/current', { exists: true, data: { id: 'current', name: 'Current', email: 'new@example.test' } }],
      ['users/removed', { exists: true, data: { id: 'removed', name: 'Removed' } }],
      ['_uniqueLocks/users__email__old@example.test', {
        exists: true,
        data: {
          collection: 'users',
          docId: 'current',
          field: 'email',
          value: 'old@example.test',
        },
      }],
    ]),
    { currentSeq: 4, prefix: 'OE-CAND-' },
    4,
    'checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.deepEqual(
    plan.staleDocuments.map(({ collection, docId, reason }) => ({ collection, docId, reason })),
    [
      { collection: 'users', docId: 'removed', reason: 'stale_document' },
      {
        collection: '_uniqueLocks',
        docId: 'users__email__old@example.test',
        reason: 'stale_unique_lock',
      },
    ]
  );
  assert.equal(plan.conflicts.length, 0);
};

const testStaleRecordsWithUnverifiedIdentityAreBlocked = (): void => {
  const plan = buildReconciliationPlan(
    [user('current', 'Current')],
    new Map<string, ExistingDocument>([
      ['users/removed', { exists: true, data: { id: 'different', name: 'Removed' } }],
    ]),
    undefined,
    0,
    'checksum',
    '(default)',
    '2026-12-07T00:00:00.000Z'
  );

  assert.equal(plan.staleDocuments.length, 0);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].type, 'stale_document_identity_mismatch');
};

testIncrementalActionsAndLockConflicts();
testDuplicateSourceIdsAreBlocked();
testVerifiedStaleDocumentsAndLocksArePlannedForDeletion();
testStaleRecordsWithUnverifiedIdentityAreBlocked();
console.log('Firestore reconciliation planner tests passed.');
