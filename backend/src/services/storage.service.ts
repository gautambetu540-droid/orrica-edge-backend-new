import fs from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';

export interface UploadFileResult {
  fileUrl: string;
  key: string;
  storageType: 'DRIVE';
}

export async function driveToken(credentials = {
  client_id: process.env.GOOGLE_DRIVE_CLIENT_ID,
  client_secret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
  refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
}): Promise<string> {
  const { client_id, client_secret, refresh_token } = credentials;
  if (!client_id || !client_secret || !refresh_token) throw new Error('Resume storage is not configured');
  const response = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', body: new URLSearchParams({ client_id: client_id.trim(), client_secret: client_secret.trim(), refresh_token: refresh_token.trim(), grant_type: 'refresh_token' }),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json() as { access_token?: string; error?: string };
  if (!response.ok || !result.access_token) {
    const allowed = ['invalid_client', 'invalid_grant', 'unauthorized_client', 'invalid_request', 'unsupported_grant_type', 'invalid_scope', 'access_denied', 'temporarily_unavailable', 'server_error', 'deleted_client'];
    const code = allowed.includes(result.error || '') ? result.error : 'unknown';
    console.error('[DRIVE OAUTH] status=' + response.status + ' code=' + code);
    throw new Error('Resume storage authorization failed');
  }
  return result.access_token;
}

export const uploadResumeFile = async (file: Express.Multer.File, _candidateName: string): Promise<UploadFileResult> => {
  try {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!['.pdf', '.docx'].includes(ext)) throw new Error('Unsupported resume type');
    const token = await driveToken();
    const name = 'resume-' + randomUUID() + ext;
    const mime = ext === '.pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const boundary = randomUUID();
    const body = Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify({ name, mimeType: mime }) + '\r\n--' + boundary + '\r\nContent-Type: ' + mime + '\r\n\r\n'),
      await fs.promises.readFile(file.path),
      Buffer.from('\r\n--' + boundary + '--\r\n'),
    ]);
    const response = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'multipart/related; boundary=' + boundary }, body, signal: AbortSignal.timeout(20000),
    });
    const result = await response.json() as { id?: string };
    if (!response.ok || !result.id || !/^[A-Za-z0-9_-]+$/.test(result.id)) throw new Error('Resume storage upload failed');
    return { fileUrl: 'drive:' + result.id + ext, key: 'drive:' + result.id + ext, storageType: 'DRIVE' };
  } finally {
    await fs.promises.unlink(file.path).catch(() => undefined);
  }
};

export async function readDriveResume(reference: string) {
  const match = /^drive:([A-Za-z0-9_-]+)(\.pdf|\.docx)$/.exec(reference);
  if (!match) throw new Error('Invalid resume reference');
  const response = await fetch('https://www.googleapis.com/drive/v3/files/' + match[1] + '?alt=media', {
    headers: { Authorization: 'Bearer ' + await driveToken() }, signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error('Resume unavailable');
  return { bytes: Buffer.from(await response.arrayBuffer()), ext: match[2] };
}

// Legacy references are retained; never delete arbitrary Drive files from untrusted input.
export const deleteResumeFile = async (_fileKey: string): Promise<boolean> => false;
