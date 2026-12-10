import { randomUUID } from 'node:crypto';
import { ResumeError, resumeUnavailable } from './resumeErrors';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const RESUME_BANK_NAME = 'Orrica Edge LLP - Resume Bank';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,size,ownedByMe,shared,trashed,driveId,parents,createdTime,permissions(type,role)';
const DRIVE_API = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';

export interface DriveCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  redirectUri: string;
}
type DriveFile = {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  shared?: boolean;
  ownedByMe?: boolean;
  trashed?: boolean;
  driveId?: string;
  parents?: string[];
  permissions?: Array<{ type: string; role: string }>;
  appProperties?: Record<string, string>;
  createdTime?: string;
};
type FolderRegistry = (key: string, suggestedId: string) => Promise<string>;
type Fetcher = typeof fetch;

export function readResumeDriveCredentials(): DriveCredentials {
  const { GOOGLE_DRIVE_CLIENT_ID: clientId, GOOGLE_DRIVE_CLIENT_SECRET: clientSecret,
    GOOGLE_DRIVE_REFRESH_TOKEN: refreshToken, GOOGLE_DRIVE_REDIRECT_URI: redirectUri } = process.env;
  if (!clientId || !clientSecret || !refreshToken || !redirectUri) throw resumeUnavailable();
  try {
    const parsed = new URL(redirectUri);
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname))) {
      throw new Error('Invalid redirect URI');
    }
  } catch {
    throw resumeUnavailable();
  }
  return { clientId, clientSecret, refreshToken, redirectUri };
}

export class GoogleResumeDrive {
  private token?: { value: string; expiresAt: number };
  private refreshing?: Promise<string>;
  private folders = new Map<string, { id: string; expiresAt: number }>();
  private resolving = new Map<string, Promise<string>>();

  constructor(
    private readonly credentials: DriveCredentials,
    private readonly reserveFolderId: FolderRegistry,
    private readonly fetcher: Fetcher = fetch,
    private readonly rootName = RESUME_BANK_NAME,
    private readonly rootId?: string,
  ) {}

  async authenticate(force = false): Promise<void> {
    await this.accessToken(force);
  }

  private async accessToken(force = false): Promise<string> {
    if (!force && this.token && this.token.expiresAt > Date.now()) return this.token.value;
    if (this.refreshing) return this.refreshing;
    this.refreshing = this.refreshAccessToken();
    try {
      return await this.refreshing;
    } finally {
      this.refreshing = undefined;
    }
  }

  private async refreshAccessToken(): Promise<string> {
    const result = await this.fetcher(TOKEN_ENDPOINT, {
      method: 'POST',
      body: new URLSearchParams({
        client_id: this.credentials.clientId,
        client_secret: this.credentials.clientSecret,
        refresh_token: this.credentials.refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(8_000),
      redirect: 'error',
    }).catch(() => { throw resumeUnavailable(); });
    if (!result.ok) {
      await result.body?.cancel().catch(() => {});
      throw new ResumeError(503, 'DRIVE_AUTH_FAILED', 'Resume storage authentication is unavailable.');
    }
    const data = await result.json().catch(() => { throw resumeUnavailable(); });
    const scopes: string[] = typeof data.scope === 'string' ? data.scope.split(/\s+/) : [];
    const lifetime = Number(data.expires_in);
    if (typeof data.access_token !== 'string' || !data.access_token || lifetime < 1 || !Number.isFinite(lifetime)
      || !scopes.includes(DRIVE_FILE_SCOPE)
      || scopes.some((scope) => scope.startsWith('https://www.googleapis.com/auth/drive') && scope !== DRIVE_FILE_SCOPE)) {
      throw new ResumeError(503, 'DRIVE_SCOPE_INVALID', 'Resume storage authorization could not be verified.');
    }
    this.token = { value: data.access_token, expiresAt: Date.now() + Math.max(0, lifetime - 30) * 1000 };
    return data.access_token;
  }

  private async request(url: string, init: RequestInit = {}, expected: number[] = []): Promise<Response> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const token = await this.accessToken();
      const headers = new Headers(init.headers);
      headers.set('Authorization', 'Bearer ' + token);
      const response = await this.fetcher(url, {
        ...init, headers, redirect: 'error', signal: AbortSignal.timeout(12_000),
      }).catch(() => null);
      if (response && (response.ok || expected.includes(response.status))) return response;
      const status = response?.status;
      const googleError = status === 403 ? await response?.json().catch(() => null) : null;
      const throttled = Array.isArray(googleError?.error?.errors) &&
        googleError.error.errors.some((item: { reason?: string } | null) =>
          item?.reason === 'userRateLimitExceeded' || item?.reason === 'rateLimitExceeded');
      if (!googleError) await response?.body?.cancel().catch(() => {});
      if (status === 401) {
        if (this.token?.value === token) this.token = undefined;
        continue;
      }
      if (status && status !== 429 && status < 500 && !throttled) break;
      if (attempt < 2) {
        const retryAfter = Number(response?.headers.get('Retry-After')) * 1000;
        const backoff = 200 * 2 ** attempt + Math.random() * 200;
        await new Promise((resolve) => setTimeout(resolve, Math.min(3000, Math.max(backoff, retryAfter || 0))));
      }
    }
    throw resumeUnavailable();
  }

  private assertPrivate(file: DriveFile, mime?: string): DriveFile {
    if (!file.id || !file.ownedByMe || file.shared !== false || file.trashed || file.driveId
      || !file.permissions?.length || file.permissions.some((permission) => permission.role !== 'owner')
      || (mime && file.mimeType !== mime)) {
      throw new ResumeError(503, 'DRIVE_FILE_NOT_PRIVATE', 'Resume storage is not available with private permissions.');
    }
    return file;
  }

  private async metadata(id: string): Promise<DriveFile | null> {
    const response = await this.request(DRIVE_API + '/files/' + encodeURIComponent(id) + '?fields=' + FILE_FIELDS, {}, [404]);
    return response.status === 404 ? null : response.json().catch(() => { throw resumeUnavailable(); });
  }

  private async id(): Promise<string> {
    const response = await this.request(DRIVE_API + '/files/generateIds?count=1&space=drive');
    const data = await response.json().catch(() => { throw resumeUnavailable(); });
    if (typeof data.ids?.[0] !== 'string') throw resumeUnavailable();
    return data.ids[0];
  }

  private async resolveFolder(name: string, parent?: string): Promise<string> {
    const key = (parent || 'root') + '/' + name;
    const cached = this.folders.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.id;
    const existing = this.resolving.get(key);
    if (existing) return existing;
    const pending = this.findOrCreateFolder(name, key, parent);
    this.resolving.set(key, pending);
    try {
      const id = await pending;
      if (this.folders.size >= 100) this.folders.clear();
      this.folders.set(key, { id, expiresAt: Date.now() + 300_000 });
      return id;
    } finally {
      this.resolving.delete(key);
    }
  }

  private async findOrCreateFolder(name: string, key: string, parent?: string): Promise<string> {
    if (!parent && this.rootId) {
      const root = await this.metadata(this.rootId);
      if (!root || root.name !== name) throw resumeUnavailable();
      return this.assertPrivate(root, FOLDER_MIME).id;
    }
    const escapeQuery = (value: string) => value.replaceAll('\\', '\\\\').replaceAll("'", "\\'");
    const query = new URLSearchParams({
      q: "trashed = false and mimeType = '" + FOLDER_MIME + "' and name = '" + escapeQuery(name) + "'"
        + (parent ? " and '" + escapeQuery(parent) + "' in parents" : ''),
      fields: 'files(' + FILE_FIELDS + ')', orderBy: 'createdTime', pageSize: '100', spaces: 'drive',
    });
    const response = await this.request(DRIVE_API + '/files?' + query);
    const list = await response.json().catch(() => { throw resumeUnavailable(); });
    if (!Array.isArray(list.files)) throw resumeUnavailable();
    if (list.files.length) return this.assertPrivate(list.files[0], FOLDER_MIME).id;

    const id = await this.reserveFolderId(key, await this.id());
    const create = await this.request(DRIVE_API + '/files?fields=' + FILE_FIELDS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, name, mimeType: FOLDER_MIME, ...(parent ? { parents: [parent] } : {}) }),
    }, [409]);
    const folder = create.status === 409 ? await this.metadata(id) : await create.json().catch(() => { throw resumeUnavailable(); });
    if (!folder || folder.name !== name || (parent && !folder.parents?.includes(parent))) throw resumeUnavailable();
    return this.assertPrivate(folder, FOLDER_MIME).id;
  }

  async folder(now: Date, updated: boolean): Promise<string> {
    const dateParts = new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata', year: 'numeric', month: 'long',
    }).formatToParts(now);
    const year = dateParts.find((part) => part.type === 'year')!.value;
    const month = dateParts.find((part) => part.type === 'month')!.value;
    const root = await this.resolveFolder(this.rootName);
    const yearFolder = await this.resolveFolder(year, root);
    const monthFolder = await this.resolveFolder(month, yearFolder);
    const folderId = await this.resolveFolder(updated ? 'Updated Resumes' : 'New Resumes', monthFolder);
    const folder = await this.metadata(folderId);
    if (!folder) throw resumeUnavailable();
    return this.assertPrivate(folder, FOLDER_MIME).id;
  }

  async upload(file: { name: string; mimeType: string; bytes: Buffer }, parent: string, candidateId?: string): Promise<string> {
    const id = await this.id();
    const boundary = 'resume_' + randomUUID();
    const metadata = { id, name: file.name, mimeType: file.mimeType, parents: [parent],
      appProperties: { orricaResume: '1', ...(candidateId ? { candidateRef: candidateId } : {}) } };
    const body = Buffer.concat([
      Buffer.from('--' + boundary + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify(metadata)
        + '\r\n--' + boundary + '\r\nContent-Type: ' + file.mimeType + '\r\n\r\n'),
      file.bytes,
      Buffer.from('\r\n--' + boundary + '--\r\n'),
    ]);
    try {
      const result = await this.request(DRIVE_UPLOAD + '/files?uploadType=multipart&fields=' + FILE_FIELDS, {
        method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + boundary },
        body: body as unknown as BodyInit,
      }, [409]);
      const saved = result.status === 409 ? await this.metadata(id) : await result.json().catch(() => { throw resumeUnavailable(); });
      if (!saved || saved.id !== id || Number(saved.size) !== file.bytes.byteLength || !saved.parents?.includes(parent)) {
        throw resumeUnavailable();
      }
      return this.assertPrivate(saved, file.mimeType).id;
    } catch (error) {
      await this.trash(id).catch(() => { console.warn('[RESUME] Staged Drive upload needs reconciliation'); });
      throw error;
    }
  }

  async download(id: string, expectedMime: string): Promise<Response> {
    const record = await this.metadata(id);
    if (!record) throw new ResumeError(404, 'RESUME_NOT_FOUND', 'Resume not found.');
    this.assertPrivate(record, expectedMime);
    const response = await this.request(DRIVE_API + '/files/' + encodeURIComponent(id) + '?alt=media', {}, [404]);
    if (response.status === 404 || !response.body) throw new ResumeError(404, 'RESUME_NOT_FOUND', 'Resume not found.');
    return response;
  }

  async trash(id: string, trashed = true): Promise<void> {
    const response = await this.request(DRIVE_API + '/files/' + encodeURIComponent(id) + '?fields=id', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed }),
    }, [404]);
    await response.body?.cancel().catch(() => {});
  }

  async rename(id: string, name: string): Promise<void> {
    const response = await this.request(DRIVE_API + '/files/' + encodeURIComponent(id) + '?fields=id', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    });
    await response.body?.cancel().catch(() => {});
  }

  async listStagedUploads(olderThan: Date, pageToken?: string) {
    const query = new URLSearchParams({
      q: "trashed = false and appProperties has { key='orricaResume' and value='1' } and name contains 'Resume-'"
        + " and createdTime < '" + olderThan.toISOString() + "'",
      fields: 'nextPageToken,files(' + FILE_FIELDS + ',appProperties)',
      pageSize: '25', orderBy: 'createdTime', spaces: 'drive',
      ...(pageToken ? { pageToken } : {}),
    });
    const response = await this.request(DRIVE_API + '/files?' + query);
    const result = await response.json().catch(() => { throw resumeUnavailable(); });
    if (!Array.isArray(result.files)) throw resumeUnavailable();
    const files = (result.files as DriveFile[]).filter((file) => /^Resume-[a-f\d-]{36}\.(pdf|docx?)$/i.test(file.name))
      .map((file) => this.assertPrivate(file));
    return { files, nextPageToken: typeof result.nextPageToken === 'string' ? result.nextPageToken : null };
  }
}
