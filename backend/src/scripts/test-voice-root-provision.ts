import assert from 'node:assert/strict';
import { provisionProductionVoiceRoot } from '../services/voiceScreening/drive';

async function main() {
  process.env.GOOGLE_DRIVE_CLIENT_ID = 'synthetic';
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = 'synthetic';
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = 'synthetic';
  const original = globalThis.fetch;
  const root = { id: 'synthetic-root-id', mimeType: 'application/vnd.google-apps.folder', ownedByMe: true, shared: false, trashed: false };
  let current: typeof root[] = [];
  let creates = 0;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('oauth2.googleapis.com')) return Response.json({ access_token: 'synthetic' });
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      assert.equal(body.name, 'Orrica Edge Voice Screenings Production');
      assert.equal(body.appProperties.purpose, 'production-root');
      assert.equal(body.parents, undefined);
      creates++;
      current = [root];
      return Response.json(root);
    }
    return Response.json({ files: current });
  };
  try {
    assert.equal(await provisionProductionVoiceRoot(), root.id);
    assert.equal(await provisionProductionVoiceRoot(), root.id);
    assert.equal(creates, 1);
    current = [{ ...root, shared: true }];
    await assert.rejects(provisionProductionVoiceRoot(), /private/);
    current = [root, root];
    await assert.rejects(provisionProductionVoiceRoot(), /Multiple/);
    console.log('Dedicated private Drive root provisioning, idempotence and sharing rejection passed');
  } finally { globalThis.fetch = original; }
}
main().catch(e => { console.error(e); process.exitCode = 1; });
