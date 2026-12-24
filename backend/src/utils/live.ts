import { randomUUID, createHash } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { RequestHandler } from 'express';
import { Server } from 'socket.io';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';
import { prisma } from '../prisma/client';
import { shouldReadFromFirestore } from '../repositories/dataStoreConfig';
import { findFirestoreUserById } from '../repositories/firestoreAuthRepository';

let redis: Redis | undefined;
let io: Server | undefined;
type Feed = 'jobs' | 'blogs';
const version = (feed: Feed) => 'oe:v1:' + feed;
const counters = { hits: 0, misses: 0, directoryChecks: 0 };
const directoryKey = 'oe:v2:directory-revision';
let directoryRevision = randomUUID();
const staffRoles = ['ADMIN','SUPER_ADMIN','SUB_ADMIN','TEAM_LEADER','RECRUITER','FREELANCE_RECRUITER'];

export async function getDirectoryRevision() {
  counters.directoryChecks++;
  if (redis?.status === 'ready') {
    try { return (await redis.get(directoryKey)) || directoryRevision; } catch { /* fallback to per-process revision */ }
  }
  return directoryRevision;
}

export async function invalidateDirectory(topic = 'directory') {
  directoryRevision = randomUUID();
  if (redis?.status === 'ready') {
    try { await redis.set(directoryKey, directoryRevision); } catch { redis.disconnect(true); }
  }
  // Only anonymous change hints, never records or candidate IDs.
  io?.to('directory-staff').emit('refresh', topic);
}
export const liveStatus = () => ({ cache: redis?.status || 'off', ...counters });

export function startLive(server: HttpServer, origins: string[], secret: string) {
  if (process.env.REDIS_URL) {
    redis = new Redis(process.env.REDIS_URL, {
      enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 350,
      connectTimeout: 2500, retryStrategy: n => Math.min(30000, n * 1000)
    });
    redis.on('error', () => {}); // Requests use the database while offline.
    redis.on('ready', () => { void invalidate('jobs', false); void invalidate('blogs', false); void invalidateDirectory(); });
  }
  io = new Server(server, {
    transports: ['websocket'], serveClient: false, maxHttpBufferSize: 16384,
    allowRequest: (req, done) => done(null, !!req.headers.origin && origins.includes(req.headers.origin))
  });
  io.on('connection', async socket => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== 'string') return;
    try {
      const claims = jwt.verify(token, secret);
      if (typeof claims === 'string' || !claims.userId || !claims.email || claims.mfaState ||
          !staffRoles.includes(claims.role) || !claims.exp) return;
      const current = shouldReadFromFirestore('auth') ? await findFirestoreUserById(String(claims.userId)) : await prisma.user.findUnique({ where: { id: String(claims.userId) }, select: { isActive: true, role: true } });
      if (!socket.connected || !current?.isActive || current.role !== claims.role) return;
      const duration = Math.min(2147483647, claims.exp * 1000 - Date.now());
      if (duration <= 0) return;
      socket.join('directory-staff');
      if (['ADMIN','SUPER_ADMIN','SUB_ADMIN'].includes(claims.role)) socket.join('staff');
      if (['ADMIN','SUPER_ADMIN'].includes(claims.role)) socket.join('admins');
      const timer = setTimeout(() => { socket.leave('staff'); socket.leave('admins'); socket.leave('directory-staff'); }, duration);
      socket.on('disconnect', () => clearTimeout(timer));
    } catch { /* Anonymous connections receive public refresh signals only. */ }
  });
  return () => { io?.close(); redis?.disconnect(); };
}

// A write changes the namespace, so a slow pre-write query cannot repopulate the current cache.
export async function invalidate(feed: Feed, notify = true) {
  if (redis?.status === 'ready') {
    try { await redis.set(version(feed), randomUUID()); } catch { redis.disconnect(true); }
  }
  if (notify) io?.emit('refresh', feed);
}

export async function publicEntry(feed: Feed, key: string) {
  const client = redis;
  if (client?.status !== 'ready') return null;
  try {
    const prefix = version(feed);
    const generation = await client.get(prefix);
    if (!generation) return null;
    const id = prefix + ':' + generation + ':' + createHash('sha256').update(key).digest('hex');
    const value = await client.get(id);
    counters[value ? 'hits' : 'misses']++;
    return {
      value: value ? JSON.parse(value) : null,
      save(data: unknown, seconds: number) {
        const json = JSON.stringify(data);
        if (json.length < 1000000) void client.set(id, json, 'EX', seconds).catch(() => {});
      }
    };
  } catch { return null; }
}

// No applicant details, addresses, identifiers or scores travel over sockets.
export const signalWrites: RequestHandler = (req, res, next) => {
  if (['POST','PUT','PATCH','DELETE'].includes(req.method)) {
    const route = req.path.replace(/^\/api\/(v1\/)?/, '').split('/')[0];
    res.once('finish', () => {
      if (res.statusCode < 200 || res.statusCode >= 300) return;
      // Access changes invalidate local directory snapshots, including permission revocations.
      const path = req.originalUrl.split('?')[0];
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const scopeChange = ['recruiters','recruiter','users','user','admin','jobs','clients','team-leader','tl','approvals'].includes(route) ||
        /assign|permission|archive|restore|delete/i.test(path) || req.method === 'DELETE' ||
        ['recruiterId','assignedRecruiterIds','assignedRecruiters','ownerRecruiterId','userId','role','clientId'].some(key => key in body);
      if (['jobs','clients','applications','candidates','recruiter-applications','recruiters','recruiter','voice-screening','walk-in','interviews','universal-forms','public','users','user','admin','team-leader','tl','approvals'].includes(route)) {
        void invalidateDirectory(scopeChange ? 'directory-access' : 'directory');
      }
      if (route === 'inquiries' && req.originalUrl.split('?')[0].endsWith('/newsletter')) {
        io?.to('admins').emit('refresh', 'newsletter');
      } else if (['applications','candidates','recruiter-applications','recruiters','voice-screening','walk-in','interviews','universal-forms'].includes(route)) {
        io?.to('staff').emit('refresh', route);
      }
    });
  }
  next();
};
