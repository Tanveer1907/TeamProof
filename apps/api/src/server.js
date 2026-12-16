import { academic, productionEnv, githubWebhookEnabled } from './config/local.js';
import { storage } from './services/objectStore.js';
import { scanAttachment } from './services/malwareScanner.js';
import { closeDB } from './config/db.js';
import express from 'express';
import { accountRouter } from './routes/accountRoutes.js';
import { assistantRouter } from './routes/assistantRoutes.js';
import { reportRouter } from './routes/reportRoutes.js';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { port, origin, testing, uploadPath, githubLive } from './config/local.js';
import { Evidence } from './models/Evidence.js';
import { sessionIsCurrent } from './models/Session.js';
import { projectAccess } from './services/authority.js';
import { connectDB } from './config/db.js';
import { authRouter } from './routes/authRoutes.js';
import { projectRouter } from './routes/projectRoutes.js';
import { notificationRouter } from './routes/notificationRoutes.js';
import { githubRouter } from './routes/githubRoutes.js';
import { leadershipRouter } from './routes/leadershipRoutes.js';
import { attributionRouter } from './routes/attributionRoutes.js';
import { dnaRouter } from './routes/dnaRoutes.js';
import { passportRouter } from './routes/passportRoutes.js';
import { getDashboardOverview } from './controllers/dashboardController.js';
import { requireAuth } from './middleware/auth.js';

import { open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';
import mongoose from 'mongoose';

const app = express();
app.disable('x-powered-by');
if (productionEnv) app.set('trust proxy', 1);
app.use((req, res, next) => {
  if (!testing) {
    const started = performance.now();
    res.once('finish', () => {
      if (res.statusCode >= 500 || performance.now() - started > 1500) {
        console.warn(JSON.stringify({ event: 'request_attention', method: req.method,
          status: res.statusCode, durationMs: Math.round(performance.now() - started) }));
      }
    });
  }
  if (req.path !== '/api/health') res.set('Cache-Control', 'private, no-store');
  res.set({ 'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY' });
  if (productionEnv && !req.secure && !['/api/health', '/api/ready'].includes(req.path)) {
    return res.sendStatus(403);
  }
  const setup = req.method === 'GET' && req.path === '/api/v1/github/callback';
  if ((!setup && req.headers['sec-fetch-site'] === 'cross-site') ||
      (!testing && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.path !== '/api/v1/github/webhook' &&
       req.headers.origin !== origin)) return res.sendStatus(403);
  next();
});
// Keep errors from origin and body middleware private as well as route responses.
const dnaPath = '/api/v1/projects/:projectId/dna';

app.use((req, res, next) => {
  if (req.headers.origin && req.headers.origin !== origin) return res.sendStatus(403);
  next();
});
app.use(cors({ origin, credentials: true }));

// Reject even correctly signed deliveries before parsing or dispatching them.
if (githubLive && !githubWebhookEnabled) {
  app.post('/api/v1/github/webhook', (_req, res) => {
    res.status(503).json({ error: 'GitHub webhook processing is disabled.' });
  });
}

// Allow full multilingual requirements, keeping the larger budget limited to approval.
app.post('/api/v1/github/webhook', express.json({
  limit: '2mb', inflate: false, verify: (req, _res, bytes) => { req.rawBody = bytes; },
}));
app.post(dnaPath, express.json({ limit: '256kb' }));

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(
  express.urlencoded({
    extended: true,
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  })
);
app.use(cookieParser());

if (academic && process.env.V2_RECOVERY_VERIFIED !== 'true') {
  app.use('/uploads', (_req, res) => res.sendStatus(503));
}

// Authorize the evidence before sending bytes.
app.get('/uploads/:filename', requireAuth, async (req, res, next) => {
  try {
    const { filename } = req.params;
    if (!/^[a-zA-Z0-9_-]+[.][a-zA-Z0-9]+$/.test(filename)) return res.sendStatus(404);
    const evidence = await Evidence.findOne({ fileUrl: '/uploads/' + filename }).select('+fileSha256');
    if (!evidence || !await projectAccess(evidence.project, req.user._id)) return res.sendStatus(404);
    res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    if (academic) return res.status(503).json({ error: 'Attachment temporarily unavailable.' });
    if (storage) {
      if (!evidence.fileSha256) return res.sendStatus(503);
      const bytes = await storage.get(filename, evidence.fileSha256);
      if (!await sessionIsCurrent(req.sessionId, req.user._id) ||
          !await projectAccess(evidence.project, req.user._id)) return res.sendStatus(404);
      res.set('Content-Security-Policy', "default-src 'none'; sandbox");
      return res.attachment(filename).send(bytes);
    }
    const file = await open(join(uploadPath, filename), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      .catch(() => null);
    if (!file) return res.sendStatus(404);
    let info;
    try {
      info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.size > 10 * 1024 * 1024 ||
          !await sessionIsCurrent(req.sessionId, req.user._id) ||
          !await projectAccess(evidence.project, req.user._id)) {
        await file.close();
        return res.sendStatus(404);
      }
    } catch (err) {
      await file.close();
      throw err;
    }
    res.set('Content-Security-Policy', "default-src 'none'; sandbox");
    res.attachment(filename).set('Content-Length', String(info.size));
    const stream = file.createReadStream();
    res.once('close', () => stream.destroy());
    stream.on('error', next).pipe(res);
  } catch (error) {
    next(error);
  }
});

// Signed webhook fixtures run only in Vitest or when live GitHub mode is off.
if (!githubLive) {
  app.use(['/api/v1/github', '/api/v1/projects/:projectId/github'], (req, res, next) => {
    if (academic && !(req.method === 'GET' && /^\/(status|activity)\/?$/i.test(req.path))) {
      return res.status(503).json({ error: 'Live GitHub synchronization is unavailable.' });
    }
    const action = req.path.toLowerCase().split('/').filter(Boolean).at(-1);
    if (['callback', 'sync', 'repositories'].includes(action)
      || (!testing && !['status', 'activity', 'app-info'].includes(action))) {
      return res.status(503).json({ error: 'GitHub is in local fixture mode.' });
    }
    next();
  });
}

if (productionEnv && githubLive) {
  app.use('/api/v1/projects/:projectId/github', (req, res, next) => {
    if (req.params.projectId !== process.env.GITHUB_PROJECT_ID &&
        !['/status', '/activity'].includes(req.path)) return res.sendStatus(403);
    next();
  });
}

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'TeamProof API', timestamp: new Date() });
});

app.get('/api/ready', async (_req, res) => {
  try {
    if (mongoose.connection.readyState !== 1) throw new Error();
    await mongoose.connection.db.command({ ping: 1 }, { timeoutMS: 1500 });
    if (storage) {
      await Promise.all([storage.ready(), scanAttachment(Buffer.from('readiness'), uploadPath)]);
      return res.json({ ready: true });
    }
    if (academic) return res.json({ ready: true });
    const { access } = await import('node:fs/promises');
    await access(uploadPath, constants.R_OK | constants.W_OK);
    return res.json({ ready: true });
  } catch { return res.status(503).json({ ready: false }); }
});

if (academic) {
  app.post(['/api/v1/auth/forgot-password', '/api/v1/auth/reset-password'], (_req, res) =>
    res.status(503).json({ error: 'Email recovery is temporarily unavailable.' }));
  if (process.env.V2_RECOVERY_VERIFIED !== 'true') {
    app.use((_req, res) => res.status(503).json({ error: 'TeamProof is awaiting database verification.' }));
  }
}

// API Routes
app.use('/api/v1/auth', authRouter);
app.use('/api/v1/account', accountRouter);
app.use('/api/v1/reports', reportRouter);
app.use('/api/v1/projects/:projectId/assistant', assistantRouter);
app.use('/api/v1/projects/:projectId/leadership', leadershipRouter);
app.use('/api/v1/projects/:projectId/attributions', attributionRouter);
app.use(dnaPath, dnaRouter);
app.use('/api/v1/projects', projectRouter);
app.use('/api/v1/notifications', notificationRouter);
app.use('/api/v1/github', githubRouter);
app.use('/api/v1/passport', passportRouter);
app.get('/api/v1/dashboard/overview', requireAuth, getDashboardOverview);

// Error handling middleware
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || (err.name === 'MulterError' ? 400 : 500);
  res.status(status).json({ error: status === 500 ? 'Internal server error' : 'Request rejected' });
});

export { app };

if (!testing) {
  const locked = academic && process.env.V2_RECOVERY_VERIFIED !== 'true';
  if (locked) console.info('Database verification pending. Application routes locked.');
  (locked ? Promise.resolve() : connectDB()).then(() => {
    const server = app.listen(port, productionEnv ? '0.0.0.0' : '127.0.0.1');
    if (productionEnv) {
      let draining = false;
      const shutdown = () => {
        if (draining) return;
        draining = true;
        setTimeout(() => process.exit(1), 25000).unref();
        server.close(async () => {
          await closeDB();
          process.exit(0);
        });
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    }
  }).catch(() => {
    console.error('V2 database check failed. API stopped.');
    process.exitCode = 1;
  });
}
