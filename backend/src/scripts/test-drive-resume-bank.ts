import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { DRIVE_FILE_SCOPE, GoogleResumeDrive } from '../services/googleResumeDrive';
import { inspectResume } from '../services/resumeValidation';
import { prepareResumePatch } from '../services/resumeMetadata';

const pdf = Buffer.from('%PDF-1.4\nDummy resume fixture for transport validation.\n%%EOF\n');
const updatedPdf = Buffer.from('%PDF-1.4\nDummy resume fixture, version two.\n%%EOF\n');
type File = Record<string, any>;
const files = new Map<string, File>();
const reservations = new Map<string, string>();
let nextFile = 1;
let refreshes = 0;
let rejectOnce = false;
let throttleOnce = false;
let scannerRejects = false;

const mockFetch: typeof fetch = async (value, options) => {
  const uri = new URL(String(value));
  const method = options?.method || 'GET';
  if (uri.host === 'oauth2.googleapis.com') {
    assert.equal(uri.pathname, '/token');
    assert.equal((options?.body as URLSearchParams).get('grant_type'), 'refresh_token');
    refreshes++;
    return Response.json({ access_token: 'LOCAL-TEST-' + refreshes, expires_in: 3600, scope: DRIVE_FILE_SCOPE });
  }
  if (uri.host !== 'www.googleapis.com') throw new Error('Unexpected outbound request during test');
  assert.match(new Headers(options?.headers).get('authorization') || '', /^Bearer LOCAL-TEST-\d+$/);
  if (rejectOnce) { rejectOnce = false; return new Response(null, { status: 401 }); }
  if (throttleOnce) {
    throttleOnce = false;
    return Response.json({ error: { errors: [{ reason: 'userRateLimitExceeded' }] } }, { status: 403 });
  }
  if (uri.pathname.endsWith('/generateIds')) return Response.json({ ids: ['fixture-' + nextFile++] });
  const id = uri.pathname.match(/\/files\/([^/]+)$/)?.[1];
  if (id) {
    const file = files.get(id);
    if (!file) return new Response(null, { status: 404 });
    if (method === 'PATCH') {
      Object.assign(file, JSON.parse(String(options?.body)));
      return Response.json({ id });
    }
    if (uri.searchParams.get('alt') === 'media') return new Response(file.bytes);
    return Response.json(file);
  }
  if (method === 'GET') {
    const query = uri.searchParams.get('q') || '';
    if (query.includes('appProperties has')) {
      return Response.json({ files: [...files.values()].filter((item) => item.appProperties?.orricaResume && !item.trashed),
        nextPageToken: 'fixture-resume-page' });
    }
    const name = query.match(/name = '([^']+)'/)?.[1];
    const parent = query.match(/and '([^']+)' in parents/)?.[1];
    return Response.json({ files: [...files.values()].filter((owned) =>
      !owned.trashed && owned.name === name && (!parent || owned.parents?.includes(parent))) });
  }
  let properties: File;
  let bytes: Buffer | undefined;
  if (uri.pathname.startsWith('/upload/')) {
    const contents = Buffer.from(options?.body as unknown as Buffer);
    properties = JSON.parse(contents.toString().split('\r\n')[3]);
    const first = contents.indexOf(Buffer.from('\r\n\r\n'));
    const start = contents.indexOf(Buffer.from('\r\n\r\n'), first + 4) + 4;
    const end = contents.lastIndexOf(Buffer.from('\r\n--'));
    bytes = contents.subarray(start, end);
  } else {
    properties = JSON.parse(String(options?.body));
  }
  if (files.has(properties.id)) return new Response(null, { status: 409 });
  const file = { ...properties, shared: false, ownedByMe: true, trashed: false,
    permissions: [{ type: 'user', role: 'owner' }], ...(bytes ? { bytes, size: String(bytes.length) } : {}) };
  files.set(properties.id, file);
  return Response.json(file);
};

async function run() {
  const dir = await mkdtemp(path.join(tmpdir(), 'orrica-dummy-resumes-'));
  const scanner = createServer((socket) => {
    let received = Buffer.alloc(0);
    socket.on('data', (data) => {
      received = Buffer.concat([received, data]);
      if (received.length < 14) return;
      const size = received.readUInt32BE(10);
      if (received.length < 18 + size) return;
      assert.equal(received.subarray(0, 10).toString(), 'zINSTREAM\0');
      socket.end(scannerRejects ? 'stream: fixture FOUND\0' : 'stream: OK\0');
    });
  });
  scanner.listen(0, '127.0.0.1');
  await once(scanner, 'listening');
  const address = scanner.address();
  assert(address && typeof address !== 'string');
  process.env.DATA_STORE_MODE = 'postgres';
  process.env.UPLOAD_DIR = dir;
  process.env.RESUME_STORAGE_PROVIDER = 'google-drive';
  process.env.RESUME_DRIVE_CREDENTIALS_ROTATED = 'true';
  process.env.RESUME_CLAMD_HOST = '127.0.0.1';
  process.env.RESUME_CLAMD_PORT = String(address.port);
  process.env.GOOGLE_DRIVE_CLIENT_ID = 'fixture-client';
  process.env.GOOGLE_DRIVE_CLIENT_SECRET = 'fixture-secret';
  process.env.GOOGLE_DRIVE_REFRESH_TOKEN = 'fixture-refresh';
  process.env.GOOGLE_DRIVE_REDIRECT_URI = 'https://example.invalid/oauth';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  let server: ReturnType<typeof express.application.listen> | undefined;
  try {
    const credentials = { clientId: 'fixture-client', clientSecret: 'fixture-secret', refreshToken: 'fixture-refresh', redirectUri: 'https://example.invalid/oauth' };
    const registry = async (key: string, proposed: string) => {
      if (!reservations.has(key)) reservations.set(key, proposed);
      return reservations.get(key)!;
    };
    const first = new GoogleResumeDrive(credentials, registry, mockFetch);
    const second = new GoogleResumeDrive(credentials, registry, mockFetch);
    await first.authenticate();
    rejectOnce = true;
    const [folder1, folder2] = await Promise.all([first.folder(new Date('2026-11-30T20:00:00Z'), false),
      second.folder(new Date('2026-11-30T20:00:00Z'), false)]);
    assert.equal(folder1, folder2);
    assert.equal(files.size, 4);
    assert([...files.values()].some((entry) => entry.name === 'December'));
    assert(refreshes >= 3);
    const folder = files.get(folder1)!;
    folder.shared = true;
    await assert.rejects(first.folder(new Date('2026-11-30T20:00:00Z'), false), { code: 'DRIVE_FILE_NOT_PRIVATE' });
    folder.shared = false;
    const stagedId = await first.upload({ name: 'Resume-7aeb4d4e-6477-47e9-96e5-f7d21e1fcb7d.pdf',
      bytes: pdf, mimeType: 'application/pdf' }, folder1, 'candidate-1');
    throttleOnce = true;
    const stagePage = await first.listStagedUploads(new Date());
    assert.equal(stagePage.nextPageToken, 'fixture-resume-page');
    assert.equal(stagePage.files[0]?.id, stagedId);
    assert.equal(stagePage.files[0]?.appProperties?.candidateRef, 'candidate-1');
    await first.rename(stagedId, 'candidate-1_v1.pdf');
    assert.equal((await first.listStagedUploads(new Date())).files.length, 0);
    await first.trash(stagedId);
    const inspected = await inspectResume(pdf, 'dummy.pdf', 1000);
    await assert.rejects(inspectResume(Buffer.from('not PDF'), 'fake.pdf', 1000), { code: 'INVALID_RESUME' });
    await assert.rejects(inspectResume(Buffer.from('incorrect zip contents'), 'dummy.docx', 1000), { code: 'INVALID_RESUME' });
    await assert.rejects(inspectResume(pdf, 'dummy.pdf', 5), { code: 'RESUME_TOO_LARGE' });
    const zip = new (require('jszip'))();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:document xmlns:w="urn:dummy"/>');
    assert.equal((await inspectResume(await zip.generateAsync({ type: 'nodebuffer' }), 'dummy.docx', 100000)).extension, '.docx');
    const compound = require('cfb');
    const word = compound.utils.cfb_new();
    compound.utils.cfb_add(word, 'WordDocument', Buffer.from('dummy'));
    assert.equal((await inspectResume(compound.write(word, { type: 'buffer' }), 'dummy.doc', 100000)).extension, '.doc');

    const originalDraft = { ...inspected, fileId: 'fixture-old', uploadedAt: new Date().toISOString() };
    const firstPatch = prepareResumePatch({ id: 'candidate-1', resumeUrl: '/uploads/legacy.pdf' }, originalDraft, false);
    assert.equal(firstPatch.resumeUrl, '/uploads/legacy.pdf');
    assert.equal(firstPatch.resumeStorage.currentVersion, null);
    const replacing = prepareResumePatch({ id: 'candidate-1', ...firstPatch }, originalDraft, true);
    assert.equal(replacing.resumeStorage.versions.length, 1);
    assert(replacing.resumeStorage.currentVersion);

    const { prisma } = require('../prisma/client') as typeof import('../prisma/client');
    const { config } = require('../config') as typeof import('../config');
    const { default: router } = require('../routes/candidate.routes') as typeof import('../routes/candidate.routes');
    const { errorHandler } = require('../middlewares/error.middleware') as typeof import('../middlewares/error.middleware');
    const candidate = { id: 'candidate-1', fullName: 'Dummy Candidate', userId: 'self', resumeUrl: '/uploads/legacy.pdf',
      resumeStorage: null as any, ownerRecruiterId: 'assigned' };
    const roles: Record<string, string> = { super: 'SUPER_ADMIN', assigned: 'RECRUITER', other: 'RECRUITER', self: 'CANDIDATE' };
    (prisma.user as any).findUnique = async ({ where }: any) => ({ id: where.id, isActive: true, role: roles[where.id] });
    (prisma.recruiterPermission as any).findUnique = async () => ({ candidates: true });
    (prisma.auditLog as any).create = async () => ({});
    (prisma.candidate as any).findFirst = async ({ where }: any) => {
      if (!where.OR?.some((predicate: any) => predicate.id === candidate.id)) return null;
      if (where.AND && !where.AND.OR.some((filter: any) => filter.ownerRecruiterId === candidate.ownerRecruiterId)) return null;
      return { ...candidate };
    };
    (prisma.candidate as any).findUnique = async () => ({ ...candidate });
    (prisma.candidate as any).update = async ({ data }: any) => Object.assign(candidate, data);
    (prisma.resumeDriveFolder as any).upsert = async ({ create }: any) => ({ fileId: await registry(create.key, create.fileId) });
    let failNextWrite = false;
    (prisma as any).$transaction = async (callback: any) => {
      if (failNextWrite) { failNextWrite = false; throw new Error('Fixture database write failed'); }
      return callback({ candidate: prisma.candidate, $queryRaw: async () => [{ id: candidate.id }] });
    };
    await writeFile(path.join(dir, 'legacy.pdf'), pdf);
    const app = express();
    app.set('json replacer', (key: string, value: unknown) => key === 'resumeStorage' ? undefined : value);
    app.use(express.json());
    app.use('/candidates', router);
    app.use(errorHandler);
    server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const httpAddress = server.address();
    assert(httpAddress && typeof httpAddress !== 'string');
    const base = 'http://127.0.0.1:' + httpAddress.port + '/candidates/candidate-1/resume';
    function request(user: string | null, action = '', body?: FormData) {
      const token = user ? jwt.sign({ userId: user, email: user + '@example.invalid', role: roles[user] }, config.jwt.accessSecret) : '';
      return originalFetch(base + action, { method: body ? 'POST' : 'GET', body,
        headers: token ? { Authorization: 'Bearer ' + token } : {} });
    }
    function upload(bytes: Buffer, consent = 'true') {
      const form = new FormData();
      form.append('resumeConsent', consent);
      form.append('resume', new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), 'dummy.pdf');
      return form;
    }
    assert.equal((await request(null, '/download')).status, 401);
    assert.equal((await request('other', '/download')).status, 404);
    assert.equal((await request('other', '/preview')).status, 404);
    assert.equal((await request('other', '', upload(pdf))).status, 404);
    assert.equal((await request('assigned', '/preview')).status, 200);
    assert.equal((await request('super', '', upload(pdf, 'false'))).status, 422);
    scannerRejects = true;
    assert.equal((await request('super', '', upload(pdf))).status, 422);
    scannerRejects = false;

    assert.equal((await request('super', '', upload(pdf))).status, 200);
    assert.equal(candidate.resumeStorage.versions.length, 1);
    const filesAfterFirstUpload = files.size;
    assert.equal((await request('super', '', upload(pdf))).status, 200);
    assert.equal(candidate.resumeStorage.versions.length, 1);
    assert.equal(files.size, filesAfterFirstUpload, 'duplicate candidate uploads reuse the committed file');
    assert.match(candidate.resumeStorage.versions[0].storedName, /_v1\.pdf$/);
    assert.equal(files.get(candidate.resumeStorage.versions[0].fileId)?.name, candidate.resumeStorage.versions[0].storedName);
    assert.equal((await request('self', '', upload(updatedPdf))).status, 200);
    assert.equal(candidate.resumeStorage.versions.length, 2);
    assert.equal(candidate.resumeStorage.legacyUrl, '/uploads/legacy.pdf');

    const preview = await request('assigned', '/preview');
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get('content-type'), 'application/pdf');
    assert.equal(preview.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), updatedPdf);
    const metadata = await (await request('super')).text();
    assert(!/fileId|hash|fixture-secret|fixture-refresh|googleapis/i.test(metadata));
    const { versions } = JSON.parse(metadata).data;
    const previous = await request('assigned', '/download?version=' + versions[1].versionId);
    assert.match(previous.headers.get('content-disposition') || '', /attachment; filename="Dummy-Candidate-Resume.pdf"/);
    assert.deepEqual(Buffer.from(await previous.arrayBuffer()), pdf);
    assert.equal((await request('assigned', '/download?version=legacy')).status, 200);
    failNextWrite = true;
    const unsaved = Buffer.from('%PDF-1.4\nDummy fixture for cleanup verification.\n%%EOF\n');
    assert.equal((await request('super', '', upload(unsaved))).status, 500);
    assert.equal(candidate.resumeStorage.versions.length, 2);
    assert([...files.values()].some((entry) => entry.trashed && entry.bytes?.equals(unsaved)));
    console.log('Resume integration passed: OAuth refresh, concurrent folder reuse, private storage, PDF/DOC/DOCX validation, consent, malware scanner rejection, legacy preview, scoped access, deduplication and replacement.');
  } finally {
    globalThis.fetch = originalFetch;
    if (server) { server.closeAllConnections(); await new Promise<void>((resolve) => server!.close(() => resolve())); }
    await new Promise<void>((resolve) => scanner.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
}
run().catch((error) => { console.error(error); process.exitCode = 1; });
