import { randomUUID, createHash } from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { RequestHandler } from 'express';
import { Server } from 'socket.io';
import Redis from 'ioredis';
import jwt from 'jsonwebtoken';

let redis: Redis | undefined;
let io: Server | undefined;
type Feed = 'jobs' | 'blogs';
const version = (feed: Feed) => 'oe:v1:' + feed;
const counters = { hits: 0, misses: 0 };
export const liveStatus = () => ({ cache: redis?.status || 'off', ...counters });

export function startLive(server: HttpServer, origins: string[], secret: string) {
  if (process.env.REDIS_URL) {
    redis = new Redis(process.env.REDIS_URL, {
      enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 350,
      connectTimeout: 2500, retryStrategy: n => Math.min(30000, n * 1000)
    });
    redis.on('error', () => {}); // Requests use the database while offline.
    redis.on('ready', () => { void invalidate('jobs', false); void invalidate('blogs', false); });
  }
  io = new Server(server, {
    transports: ['websocket'], serveClient: false, maxHttpBufferSize: 16384,
    allowRequest: (req, done) => done(null, !!req.headers.origin && origins.includes(req.headers.origin))
  });
  io.on('connection', socket => {
    const token = socket.handshake.auth?.token;
    if (typeof token !== 'string') return;
    try {
      const claims = jwt.verify(token, secret);
      if (typeof claims === 'string' || !claims.userId || !claims.email || claims.mfaState ||
          !['ADMIN','SUPER_ADMIN','SUB_ADMIN'].includes(claims.role) || !claims.exp) return;
      const duration = Math.min(2147483647, claims.exp * 1000 - Date.now());
      if (duration <= 0) return;
      socket.join('staff');
      if (claims.role !== 'SUB_ADMIN') socket.join('admins');
      const timer = setTimeout(() => { socket.leave('staff'); socket.leave('admins'); }, duration);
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
      if (route === 'inquiries' && req.originalUrl.split('?')[0].endsWith('/newsletter')) {
        io?.to('admins').emit('refresh', 'newsletter');
      } else if (['applications','candidates','recruiter-applications','recruiters','voice-screening','walk-in','interviews','universal-forms'].includes(route)) {
        io?.to('staff').emit('refresh', route);
      }
    });
  }
  next();
};
