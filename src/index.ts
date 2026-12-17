import express from 'express';
import cors    from 'cors';
import dotenv  from 'dotenv';

// Load env FIRST before anything else imports process.env
dotenv.config();

import { aiRouter }      from './routes/ai';
import { authRouter }    from './routes/auth';
import { billingRouter } from './routes/billing';
import { adminRouter }   from './routes/admin';
import { agentRouter }   from './routes/agent';
import { migrateRouter } from './routes/migrate';
import { planRouter }    from './routes/plan';
import { trackCost }     from './services/costs';
import { voiceRouter }   from './routes/voice';
import { rateLimiter, agentRateLimiter } from './middleware/rateLimiter';
import { authenticate }  from './middleware/authenticate';
import { initDb }        from './services/db';
import { getSecrets }    from './services/config';

const app  = express();
const PORT = process.env.PORT || 4000;

// ── Trust proxy for rate limiter (when behind nginx/load balancer) ─────────────
app.set('trust proxy', 1);

// ── Middleware ────────────────────────────────────────────────────────────────
// Allowed browser origins: FRONTEND_URL plus ALLOWED_ORIGINS (comma separated).
const allowedOrigins = new Set(
  [process.env.FRONTEND_URL, ...(process.env.ALLOWED_ORIGINS || '').split(',')]
    .map((o) => (o || '').trim().replace(/\/+$/, ''))
    .filter(Boolean)
);
app.use(cors({
  origin: (origin, cb) => cb(null, !origin || allowedOrigins.size === 0 || allowedOrigins.has(origin)),
  credentials: true,
}));
// Voice recordings from the editor are plain WAV, so that route accepts larger bodies.
const jsonSmall = express.json({ limit: '8mb' });
const jsonVoice = express.json({ limit: '14mb' });
app.use((req, res, next) => (req.path.startsWith('/v1/voice') ? jsonVoice : jsonSmall)(req, res, next));
app.use(rateLimiter);

// ── Routes ────────────────────────────────────────────────────────────────────
app.use('/v1/auth',    authRouter);
app.use('/v1/migrate', migrateRouter);
app.use('/v1/billing', authenticate, billingRouter);
app.use('/v1/admin',   authenticate, adminRouter);
app.use('/v1/agent',   agentRateLimiter, authenticate, trackCost, agentRouter);
app.use('/v1/plan',    authenticate, trackCost, planRouter);
app.use('/v1/voice',   authenticate, trackCost, voiceRouter);
app.use('/v1',         authenticate, trackCost, aiRouter);

// ── Health check ──────────────────────────────────────────────────────────────
app.get('/health', (_req, res) =>
  res.json({ status: 'ok', ts: Date.now(), env: process.env.NODE_ENV })
);

// ── Global error handler ──────────────────────────────────────────────────────
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  console.error('[ERROR]', err.message);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

// ── Start: init DB tables THEN listen ────────────────────────────────────────
async function start() {
  try {
    getSecrets(); // fail fast if JWT_SECRET is missing or weak
    await initDb();
    app.listen(PORT, () => {
      console.log(`\n🚀 DevMind server running on http://localhost:${PORT}`);
      console.log(`   Environment : ${process.env.NODE_ENV || 'development'}`);
      console.log(`   DeepSeek key: ${process.env.DEEPSEEK_API_KEY ? '✓ set' : '✗ MISSING — set in .env'}`);
      console.log(`   Database    : ${process.env.DATABASE_URL ? '✓ set' : '✗ MISSING'}\n`);
    });
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

start();
export default app;
