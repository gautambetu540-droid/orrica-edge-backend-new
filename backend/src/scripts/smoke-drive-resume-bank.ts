import { strict as assert } from 'node:assert';
import { randomUUID } from 'node:crypto';
import { GoogleResumeDrive, readResumeDriveCredentials } from '../services/googleResumeDrive';

async function run() {
  const credentials = readResumeDriveCredentials();
  const registry = new Map<string, string>();
  const drive = new GoogleResumeDrive(credentials, async (key, newId) => {
    if (!registry.has(key)) registry.set(key, newId);
    return registry.get(key)!;
  }, fetch, 'Orrica Edge Resume Verification - ' + randomUUID());

  await drive.authenticate();
  await drive.authenticate(true);
  console.log('Google Drive OAuth token obtained and refreshed.');
  if (!process.argv.includes('--write-dummy')) return;

  const pdf = Buffer.from('%PDF-1.4\nOrrica Edge synthetic resume verification only.\n%%EOF\n');
  const now = new Date();
  const ids: string[] = [];
  try {
    const initial = await drive.folder(now, false);
    assert.equal(initial, await drive.folder(now, false));
    const updated = await drive.folder(now, true);
    assert.notEqual(initial, updated);
    for (const parent of [initial, updated]) {
      const id = await drive.upload({ name: 'synthetic-resume.pdf', bytes: pdf, mimeType: 'application/pdf' }, parent);
      ids.push(id);
      const response = await drive.download(id, 'application/pdf');
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
    }
    console.log('Private Google Drive folders, reuse, dummy upload and readback verified.');
  } finally {
    const folders = [...registry.values()].reverse();
    const cleanup = await Promise.allSettled(ids.map((id) => drive.trash(id)));
    for (const id of folders) {
      await drive.trash(id).catch(() => { process.exitCode = 1; });
    }
    if (cleanup.some((result) => result.status === 'rejected') || process.exitCode) {
      console.error('Dummy artifact cleanup was incomplete. Check the verification folders in Drive.');
      process.exitCode = 1;
    }
  }
}

run().catch((error) => {
  console.error('Google Drive smoke test could not finish. Check staging OAuth configuration and folder permissions.', error?.code || '');
  process.exitCode = 1;
});
