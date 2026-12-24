import assert from 'node:assert/strict';
import { getDirectoryRevision, invalidateDirectory } from '../utils/live';

async function main() {
  const initial = await getDirectoryRevision();
  assert.equal(initial, await getDirectoryRevision(), 'Repeated reads are stable without writes');
  await invalidateDirectory();
  const updated = await getDirectoryRevision();
  assert.notEqual(initial, updated, 'Mutation rotates opaque revision');
  assert.equal(updated, await getDirectoryRevision(), 'New revision is stable');
  assert.match(updated, /^[a-f0-9-]{36}$/i, 'Only opaque UUID travels to clients');
  console.log('PASS: directory revision stable across reads and rotated after successful invalidation');
}
void main();
