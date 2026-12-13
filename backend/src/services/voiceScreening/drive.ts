import { randomUUID } from 'node:crypto';
import { driveToken } from '../storage.service';
import type { AudioType } from './audio';
import { voiceLimits } from './config';

const drive = 'https://www.googleapis.com/drive/v3';
const folderMime = 'application/vnd.google-apps.folder';
const scopeTag = { orricaArea: 'voice-screening' };
const fileId = (id: string) => {
  if (!/^[A-Za-z0-9_-]{6,200}$/.test(id)) throw new Error('Invalid voice storage reference');
  return id;
};

const request = (token: string, url: string, init?: RequestInit) => fetch(url, {
  ...init,
  headers: { ...init?.headers, Authorization: `Bearer ${token}` },
  signal: AbortSignal.timeout(12000),
});

type DriveMetadata = { id: string; mimeType: string; ownedByMe?: boolean; shared?: boolean; trashed?: boolean; appProperties?: Record<string, string> };
async function metadata(token: string, id: string): Promise<DriveMetadata | null> {
  const response = await request(token, `${drive}/files/${fileId(id)}?fields=id,mimeType,ownedByMe,shared,trashed,appProperties`);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error('Voice storage metadata unavailable');
  return response.json() as Promise<DriveMetadata>;
}

function requirePrivate(file: DriveMetadata | null) {
  if (!file || file.ownedByMe !== true || file.shared !== false || file.trashed === true) {
    throw new Error('Voice storage location must be private and owned by the connected Drive account');
  }
  return file;
}

const folderTasks = new Map<string, Promise<string>>();
async function findOrCreateFolder(token: string, parent: string, name: string): Promise<string> {
  const key = `${parent}/${name}`;
  const active = folderTasks.get(key);
  if (active) return active;
  const promise = (async () => {
    const params = new URLSearchParams({
      q: `'${fileId(parent)}' in parents and name = '${name}' and mimeType = '${folderMime}' and trashed = false and appProperties has { key='orricaArea' and value='voice-screening' }`,
      fields: 'files(id,mimeType,ownedByMe,shared,trashed,appProperties)',
      pageSize: '10',
    });
    const listed = await request(token, `${drive}/files?${params}`);
    if (!listed.ok) throw new Error('Voice storage folder lookup failed');
    const matches = (await listed.json() as { files?: DriveMetadata[] }).files || [];
    if (matches.length) return fileId(requirePrivate(matches[0]).id);
    const created = await request(token, `${drive}/files?fields=id,mimeType,ownedByMe,shared,trashed,appProperties`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: folderMime, parents: [parent], appProperties: scopeTag }),
    });
    if (!created.ok) throw new Error('Voice storage folder creation failed');
    return fileId(requirePrivate(await created.json() as DriveMetadata).id);
  })();
  folderTasks.set(key, promise);
  try {
    return await promise;
  } finally {
    folderTasks.delete(key);
  }
}

// A dedicated, private app-created folder is visible to the existing drive.file OAuth scope.
export async function provisionProductionVoiceRoot() {
  const token = await driveToken();
  const name = 'Orrica Edge Voice Screenings Production';
  const appProperties = { ...scopeTag, purpose: 'production-root' };
  const params = new URLSearchParams({
    q: "name = '" + name + "' and mimeType = '" + folderMime + "' and trashed = false and appProperties has { key='purpose' and value='production-root' } and appProperties has { key='orricaArea' and value='voice-screening' }",
    fields: 'files(id,mimeType,ownedByMe,shared,trashed,appProperties)',
    pageSize: '10',
  });
  const listed = await request(token, `${drive}/files?${params}`);
  if (!listed.ok) throw new Error('Voice root lookup failed');
  const matches = (await listed.json() as { files?: DriveMetadata[] }).files || [];
  if (matches.length > 1) throw new Error('Multiple dedicated voice roots found; operator selection required');
  if (matches.length === 1) return fileId(requirePrivate(matches[0]).id);
  const created = await request(token, `${drive}/files?fields=id,mimeType,ownedByMe,shared,trashed,appProperties`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, mimeType: folderMime, appProperties }),
  });
  if (!created.ok) throw new Error('Voice root creation failed');
  return fileId(requirePrivate(await created.json() as DriveMetadata).id);
}

export async function reserveVoiceFileId() {
  const response = await request(await driveToken(), `${drive}/files/generateIds?count=1&space=drive`);
  if (!response.ok) throw new Error('Voice storage unavailable');
  return fileId((await response.json() as { ids: string[] }).ids?.[0] || '');
}

export async function storeVoiceFile(id: string, candidateId: string, createdAt: Date, bytes: Buffer, audio: AudioType, digest: string) {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(candidateId)) throw new Error('Invalid candidate storage reference');
  const configuredRoot = fileId(process.env.VOICE_SCREENING_DRIVE_FOLDER_ID?.trim() || '');
  const token = await driveToken();
  const root = requirePrivate(await metadata(token, configuredRoot));
  if (root.mimeType !== folderMime) throw new Error('Voice storage requires a dedicated folder');
  const date = createdAt.toISOString();
  const year = await findOrCreateFolder(token, root.id, date.slice(0, 4));
  const month = await findOrCreateFolder(token, year, date.slice(5, 7));
  const folder = await findOrCreateFolder(token, month, candidateId);
  const boundary = randomUUID();
  const fields = { name: `recording-${fileId(id)}.${audio.extension}`, id, parents: [folder], mimeType: audio.mime, appProperties: { ...scopeTag, digest } };
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(fields)}\r\n--${boundary}\r\nContent-Type: ${audio.mime}\r\n\r\n`),
    bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const response = await request(token, 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,mimeType,ownedByMe,shared,trashed,appProperties', {
    method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${boundary}` }, body,
  });
  if (!response.ok && response.status !== 409) throw new Error('Voice upload failed');
  const stored = requirePrivate(response.status === 409 ? await metadata(token, id) : await response.json() as DriveMetadata);
  if (stored.id !== id || stored.appProperties?.orricaArea !== scopeTag.orricaArea || stored.appProperties?.digest !== digest) {
    throw new Error('Voice storage could not confirm the uploaded file');
  }
}

export async function readVoiceFile(id: string) {
  const token = await driveToken();
  const file = requirePrivate(await metadata(token, id));
  if (file.appProperties?.orricaArea !== scopeTag.orricaArea) throw new Error('Voice file unavailable');
  const response = await request(token, `${drive}/files/${fileId(id)}?alt=media`);
  if (!response.ok || !response.body) throw new Error('Voice file unavailable');
  const stream = response.body.getReader();
  const chunks: Buffer[] = [];
  const maxBytes = voiceLimits().maxBytes;
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await stream.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > maxBytes) throw new Error('Voice file exceeds the read limit');
      chunks.push(Buffer.from(value));
    }
  } finally {
    await stream.cancel().catch(() => undefined);
  }
}

export async function deleteVoiceFile(id: string) {
  const token = await driveToken();
  const file = await metadata(token, id);
  if (!file) return;
  // Delete only data written by the voice module, even when a Drive folder was later shared.
  if (file.appProperties?.orricaArea !== scopeTag.orricaArea || file.ownedByMe !== true) throw new Error('Voice storage reference could not be verified');
  const response = await request(token, `${drive}/files/${fileId(id)}`, { method: 'DELETE' });
  if (!response.ok && response.status !== 404) throw new Error('Voice deletion failed');
}
