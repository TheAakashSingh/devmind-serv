import rateLimit from 'express-rate-limit';

export const rateLimiter = rateLimit({
  windowMs: 60 * 1000,   // 1 minute
  max:      60,           // 60 requests per minute per IP
  message:  { error: 'Too many requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders:   false,
  // Agent steps are fast tool loops with their own limiter and per-turn step cap.
  skip: (req) => req.path.startsWith('/v1/agent/'),
});

export const agentRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max:      180,
  message:  { error: 'Agent is sending requests too quickly. Please wait a moment.' },
  standardHeaders: true,
  legacyHeaders:   false,
});
