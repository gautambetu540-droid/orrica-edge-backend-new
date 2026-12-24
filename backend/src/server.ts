import { startLive, signalWrites, liveStatus } from './utils/live';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import path from 'path';
import cookieParser from 'cookie-parser';
import rateLimit from 'express-rate-limit';
import { config } from './config';
import {
  initializeFirebase,
  getFirebaseStatus,
  verifyFirebaseConnection,
  requireFirestoreDb,
} from './config/firebase';
import { errorHandler } from './middlewares/error.middleware';
import {
  getProductionWritePauseState,
  productionWritePauseMiddleware,
} from './middlewares/production-write-pause.middleware';
import { prisma } from './prisma/client';
import { isFirestoreRuntime } from './repositories/dataStoreConfig';
import { FIRESTORE_COLLECTIONS } from './migration/firestoreSchema';

// Routes
import authRoutes from './routes/auth.routes';
import jobRoutes from './routes/job.routes';
import applicationRoutes from './routes/application.routes';
import blogRoutes from './routes/blog.routes';
import inquiryRoutes from './routes/inquiry.routes';
import candidateRoutes from './routes/candidate.routes';
import recruiterRoutes from './routes/recruiter.routes';
import recruiterApplicationRoutes from './routes/recruiter-application.routes';
import adminPortalRoutes from './routes/admin-portal.routes';
import interviewRoutes from './routes/interview.routes';
import dashboardRoutes from './routes/dashboard.routes';
import seoRoutes from './routes/seo.routes';
import voiceScreeningRoutes, { checkVoiceOrigin } from './routes/voiceScreening.routes';
import { geminiSmokeHandler } from './services/voiceScreening/geminiSmoke';
import templateRoutes from './routes/template.routes';
import migrationRoutes from './routes/migration.routes';
import universalFormRoutes from './routes/universal-form.routes';
import notificationRoutes from './routes/notification.routes';
import teamLeaderRoutes from './routes/team-leader.routes';
import searchRoutes from './routes/search.routes';
import { ensureDefaultUniversalForm } from './controllers/universal-form.controller';
import { ensureDatabaseSchema } from './scripts/bootstrap-db';
import userRoutes from './routes/user.routes';
import walkInRoutes from './routes/walk-in.routes';
import clientRoutes from './routes/client.routes';
import publicFormRoutes from './routes/publicForm.routes';
import swaggerRouter from './swagger/swagger';

const app = express();

// Render runs the service behind a reverse proxy and forwards the client IP.
// Trust the first proxy hop so express-rate-limit can safely use X-Forwarded-For.
app.set('trust proxy', 1);

// Security Middlewares
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));
app.use(cookieParser());
app.use(['/api/v1/voice-screening', '/api/voice-screening'], checkVoiceOrigin);
app.use(
  cors({
    origin: (origin, callback) => {
      const isAllowedOrigin =
        config.corsOrigin.includes(origin || '') ||
        (origin && /\.vercel\.app$/.test(new URL(origin).hostname)) ||
        (config.nodeEnv !== 'production' && config.corsOrigin.includes('*'));

      if (!origin || isAllowedOrigin) {
        callback(null, true);
      } else {
        callback(new Error('Origin is not allowed by CORS'));
      }
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'x-access-token',
      'X-Requested-With',
      'Accept',
      'Origin',
      'Idempotency-Key',
      'idempotency-key',
    ],
    exposedHeaders: ['Authorization'],
  })
);

// Rate Limiting (Prevent abuse on public endpoints)
const generalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // Raised limit
  message: { success: false, message: 'Too many requests from this IP, please try again later.' },
  skip: (req) => {
    // Exempt GET requests on public jobs, resources, and health check endpoints from rate limiting
    if (req.method === 'GET') {
      const urlPath = req.path || req.originalUrl || '';
      if (
        urlPath.includes('/jobs') ||
        urlPath.includes('/blogs') ||
        urlPath.includes('/health')
      ) {
        return true;
      }
    }
    return false;
  },
});
app.use('/api/', generalLimiter);
app.post('/api/v1/voice-screening/internal/synthetic-gemini', geminiSmokeHandler);
app.use(productionWritePauseMiddleware);

// Body Parsers
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Static file serving for uploaded resumes
app.use('/uploads', express.static(path.resolve(config.upload.dir)));

// Request timeout middleware (30s)
app.use((req, res, next) => {
  res.setTimeout(30000, () => {
    if (!res.headersSent) {
      res.status(504).json({
        success: false,
        message: 'Request timed out waiting for server processing.',
        error: { code: 'GATEWAY_TIMEOUT', message: 'Request processing exceeded 30 seconds.' },
      });
    }
  });
  next();
});

// Production Health Check Endpoints: Liveness vs Deep Database Readiness
app.get(['/health/live', '/api/health/live'], (_req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    service: 'Orrica Edge ATS API Server',
    environment: config.nodeEnv,
    uptime: process.uptime(),
    realtime: liveStatus(),
  });
});

app.get(['/health', '/api/health', '/health/ready', '/api/health/ready'], async (req, res) => {
  const start = Date.now();
  const firestoreOnly = isFirestoreRuntime();
  let dbStatus: 'connected' | 'disconnected' = 'disconnected';
  let dbLatencyMs: number | null = null;
  let dbError: string | null = null;

  if (firestoreOnly) {
    initializeFirebase();
    const probe = await verifyFirebaseConnection(3000);
    dbStatus = probe.ok ? 'connected' : 'disconnected';
    dbLatencyMs = probe.latencyMs;
    if (!probe.ok) {
      dbError = config.nodeEnv === 'production' ? 'Firestore connection check failed' : probe.error || 'Firestore error';
    }
  } else {
    try {
      await Promise.race([
        prisma.$queryRawUnsafe('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Database ping timed out')), 3000)),
      ]);
      dbStatus = 'connected';
      dbLatencyMs = Date.now() - start;
    } catch (err: any) {
      dbStatus = 'disconnected';
      dbError = config.nodeEnv === 'production' ? 'Database connection check failed' : err?.message || 'Database error';
    }
  }

  const isHealthy = dbStatus === 'connected';
  const statusCode = isHealthy ? 200 : 503;
  const firebaseStatus = getFirebaseStatus();
  const shouldProbeFirebase = String(req.query.probeFirebase || '').toLowerCase() === 'true';
  const firebaseProbe = !firestoreOnly && shouldProbeFirebase ? await verifyFirebaseConnection(3000) : null;

  res.status(statusCode).json({
    status: isHealthy ? 'ok' : 'degraded',
    service: 'Orrica Edge ATS API Server',
    dataStoreMode: firestoreOnly ? 'firestore' : 'postgres',
    timestamp: new Date().toISOString(),
    environment: config.nodeEnv,
    uptime: process.uptime(),
    database: {
      engine: firestoreOnly ? 'firestore' : 'postgresql',
      status: dbStatus,
      latencyMs: dbLatencyMs,
      ...(dbError ? { error: dbError } : {}),
    },
    firebase: firebaseProbe
      ? {
          ...firebaseStatus,
          probe: {
            ok: firebaseProbe.ok,
            status: firebaseProbe.status,
            latencyMs: firebaseProbe.latencyMs,
            collectionsCount: firebaseProbe.collectionsCount,
            ...(firebaseProbe.error ? { error: firebaseProbe.error } : {}),
          },
        }
      : firebaseStatus,
  });
});

app.get(['/health/firebase', '/api/health/firebase'], async (_req, res) => {
  const probe = await verifyFirebaseConnection(4000);
  const statusCode = probe.status === 'error' ? 503 : 200;

  res.status(statusCode).json({
    status: probe.status,
    configured: probe.configured,
    projectId: probe.projectId,
    latencyMs: probe.latencyMs,
    collectionsCount: probe.collectionsCount,
    ...(probe.error && config.nodeEnv !== 'production' ? { error: probe.error } : {}),
  });
});

// Swagger API Documentation
app.use('/api/docs', swaggerRouter);

// Register API Routes for both /api/v1 and /api (Recruitment OS architecture)
// Authenticated ATS responses must not be stored by browser/CDN/shared HTTP caches.
app.use('/api', (req, res, next) => {
  if (req.headers.authorization || req.headers.cookie || /^(?:\/v1)?\/(?:candidates|recruiters|recruiter|admin|applications|clients|dashboard|auth|user|users|interviews|notifications)(?:\/|$)/.test(req.path)) {
    res.set('Cache-Control', 'private, no-store');
    res.vary('Authorization');
  }
  next();
});
app.use(signalWrites);
const registerApiRoutes = (prefix: string) => {
  app.use(`${prefix}/auth`, authRoutes);
  app.use(`${prefix}/user`, userRoutes);
  app.use(`${prefix}/users`, userRoutes);
  app.use(`${prefix}/profile`, userRoutes);
  app.use(`${prefix}/settings`, userRoutes);
  app.use(`${prefix}/jobs`, jobRoutes);
  app.use(`${prefix}/clients`, clientRoutes);
  app.use(`${prefix}/applications`, applicationRoutes);
  app.use(`${prefix}/blogs`, blogRoutes);
  app.use(`${prefix}/inquiries`, inquiryRoutes);
  app.use(`${prefix}/candidates`, candidateRoutes);
  app.use(`${prefix}/team-leader`, teamLeaderRoutes);
  app.use(`${prefix}/tl`, teamLeaderRoutes);
  app.use(`${prefix}/approvals`, teamLeaderRoutes);
  app.use(`${prefix}/search`, searchRoutes);
  app.use(`${prefix}/recruiters`, recruiterRoutes);
  app.use(`${prefix}/recruiter`, recruiterRoutes);
  app.use(`${prefix}/recruiter-applications`, recruiterApplicationRoutes);
  app.use(`${prefix}/admin`, adminPortalRoutes);
  app.use(`${prefix}/interviews`, interviewRoutes);
  app.use(`${prefix}/dashboard`, dashboardRoutes);
  app.use(`${prefix}/seo`, seoRoutes);
  app.use(`${prefix}/voice-screening`, voiceScreeningRoutes);
  app.use(`${prefix}/email-templates`, templateRoutes);
  app.use(`${prefix}/admin/migrate`, migrationRoutes);
  app.use(`${prefix}/universal-forms`, universalFormRoutes);
  app.use(`${prefix}/notifications`, notificationRoutes);
  app.use(`${prefix}/walk-in`, walkInRoutes);
  app.use(`${prefix}/public`, publicFormRoutes);
};

registerApiRoutes('/api/v1');
registerApiRoutes('/api');
app.use('/walk-in', walkInRoutes);
app.use('/api/public', publicFormRoutes);

// 404 Route Handler
app.use('*', (req, res) => {
  res.status(404).json({
    success: false,
    message: `API endpoint not found: ${req.method} ${req.originalUrl}`,
  });
});

// Centralized Error Handler Middleware
app.use(errorHandler);

// Repair legacy client naming left by earlier DynamoDB migrations.
// This only changes the exact legacy company name and keeps all client IDs/relations intact.
const repairLegacyClientNames = async () => {
  try {
    if (isFirestoreRuntime()) {
      const db = requireFirestoreDb();
      const snap = await db
        .collection(FIRESTORE_COLLECTIONS.clients)
        .where('companyName', '==', 'Legacy DynamoDB')
        .get();
      if (!snap.empty) {
        const batch = db.batch();
        for (const doc of snap.docs) {
          batch.update(doc.ref, { companyName: 'Orrica Edge', updatedAt: new Date().toISOString() });
        }
        await batch.commit();
        console.log(`[DATA REPAIR] Renamed ${snap.size} legacy Firestore client record(s) to Orrica Edge.`);
      }
      return;
    }

    const result = await prisma.client.updateMany({
      where: { companyName: 'Legacy DynamoDB' },
      data: { companyName: 'Orrica Edge' },
    });

    if (result.count > 0) {
      console.log(`[DATA REPAIR] Renamed ${result.count} legacy client record(s) to Orrica Edge.`);
    }
  } catch (error) {
    console.error('[DATA REPAIR] Legacy client name repair failed:', error);
  }
};

const validateEmailConfig = () => {
  const missing: string[] = [];
  if (!process.env.RESEND_API_KEY) missing.push('RESEND_API_KEY');
  if (!process.env.RESEND_FROM_EMAIL) {
    console.warn(
      `[EMAIL CONFIG NOTICE] RESEND_FROM_EMAIL not explicitly set in environment. Defaulting to centralized: ${config.email.from}`
    );
  }
  if (!process.env.FRONTEND_URL) missing.push('FRONTEND_URL');

  if (missing.length > 0) {
    console.warn(`[EMAIL CONFIG WARNING] Missing email environment variables: ${missing.join(', ')}`);
    console.warn(`[EMAIL CONFIG WARNING] Outbound emails will run in local simulation mode.`);
  } else {
    if (config.email.from.includes('@orricaedge.com') && !config.email.from.includes('@update.orricaedge.com')) {
      throw new Error(
        `[CRITICAL EMAIL CONFIG ERROR] Outbound sender "${config.email.from}" uses unauthorized domain orricaedge.com. Must use update.orricaedge.com.`
      );
    }
    console.log(
      `[EMAIL CONFIG] Email provider verified: Resend active | Sender: ${config.email.from} | Domain: ${config.email.sendingDomain} | Reply-To: DISABLED (Not Configured)`
    );
  }
};

// Server Startup & Graceful Shutdown
const startServer = async () => {
  try {
    const firestoreOnly = isFirestoreRuntime();
    const writePauseState = getProductionWritePauseState();
    const firebaseApp = initializeFirebase({ required: firestoreOnly });

    if (writePauseState === 'open' && !firestoreOnly) {
      await ensureDatabaseSchema();
    } else if (writePauseState !== 'open') {
      console.warn(
        `[STARTUP] Production writes are paused${writePauseState === 'invalid' ? ' because PRODUCTION_WRITES_PAUSED is invalid' : ''}; skipping schema bootstrap and data repairs.`
      );
    } else {
      const probe = await verifyFirebaseConnection(5000);
      if (!probe.ok) throw new Error('Firestore startup readiness check failed');
      console.log('[STARTUP] DATA_STORE_MODE=firestore active; skipping PostgreSQL DDL bootstrap.');
    }

    if (writePauseState === 'open' && !firestoreOnly) {
      await repairLegacyClientNames();
      await ensureDefaultUniversalForm();
    }
    validateEmailConfig();

    if (firebaseApp) {
      const fbStatus = getFirebaseStatus();
      console.log(
        `[FIREBASE] Admin SDK initialized securely | Project: ${fbStatus.projectId} | Source: ${fbStatus.source} | Account: ${fbStatus.clientEmailMasked || 'emulator'} | Mode: ${firestoreOnly ? 'firestore-only' : 'postgres-primary'}`
      );
    } else {
      console.log(
        '[FIREBASE NOTICE] FIREBASE_SERVICE_ACCOUNT not set yet; PostgreSQL/Prisma remains active primary datastore.'
      );
    }
  } catch (err) {
    console.error('[STARTUP] Initialization warning:', err);
    if (isFirestoreRuntime()) {
      process.exitCode = 1;
      return;
    }
  }

  if (process.env.NODE_ENV !== 'test') {
    const server = app.listen(config.port, '0.0.0.0', () => {
      console.log(`=======================================================`);
      console.log(`🚀 Orrica Edge Enterprise ATS Backend Server Started`);
      console.log(`📡 URL: http://localhost:${config.port}`);
      console.log(`📖 Swagger API Docs: http://localhost:${config.port}/api/docs`);
      console.log(`🩺 Health: http://localhost:${config.port}/health`);
      console.log(`=======================================================`);
    });

    const stopLive = startLive(server, config.corsOrigin, config.jwt.accessSecret);
    const handleShutdown = (signal: string) => {
      console.log(`\n[SHUTDOWN] Received ${signal}. Closing HTTP server gracefully...`);
      stopLive();
      server.close(() => {
        console.log('[SHUTDOWN] HTTP server closed cleanly. Exiting process.');
        process.exit(0);
      });
    };

    // Render Keep-Awake mechanism to prevent cold starts
    const renderExternalUrl = process.env.RENDER_EXTERNAL_URL || (process.env.NODE_ENV === 'production' ? 'https://orrica-edge-backend-new.onrender.com' : null);
    if (renderExternalUrl) {
      const KEEP_AWAKE_MS = 10 * 60 * 1000;
      const keepAwakeTimer = setInterval(async () => {
        try {
          const pingRes = await fetch(`${renderExternalUrl}/health/live`);
          if (pingRes.ok) {
            console.log('[KEEP-AWAKE] Heartbeat ping successful to keep Render awake');
          }
        } catch (err: any) {
          console.warn('[KEEP-AWAKE] Ping warning:', err?.message || err);
        }
      }, KEEP_AWAKE_MS);

      keepAwakeTimer.unref();
    }

    process.on('SIGTERM', () => handleShutdown('SIGTERM'));
    process.on('SIGINT', () => handleShutdown('SIGINT'));
  }
};

void startServer();

export default app;
