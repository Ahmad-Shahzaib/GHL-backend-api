import helmet from 'helmet';
import cors from 'cors';
import { rateLimit } from 'express-rate-limit';
import { config } from '../config';
import { logger } from '../utils/logger';

/**
 * Helmet security headers configuration
 */
export const helmetMiddleware = helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      scriptSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https:"],
      connectSrc: ["'self'"],
      fontSrc: ["'self'"],
      objectSrc: ["'none'"],
      mediaSrc: ["'self'"],
      frameSrc: ["'none'"],
    },
  },
  crossOriginEmbedderPolicy: false,
  dnsPrefetchControl: { allow: false },
  frameguard: { action: 'deny' },
  hidePoweredBy: true,
  hsts: {
    maxAge: 31536000,
    includeSubDomains: true,
    preload: true,
  },
  ieNoOpen: true,
  noSniff: true,
  originAgentCluster: true,
  permittedCrossDomainPolicies: { permittedPolicies: 'none' },
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  xssFilter: true,
});

/**
 * CORS configuration
 */
const corsOrigins = config.CORS_ORIGIN.split(',').map(origin => origin.trim());

const strictCors = cors({
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, etc.)
    if (!origin) {
      return callback(null, true);
    }
    
    if (corsOrigins.includes(origin) || config.NODE_ENV === 'development') {
      callback(null, true);
    } else {
      // Approved white-label agency domains (M5.3) are allowed without editing CORS_ORIGIN.
      import('../services/platform/branding').then(m => m.isAllowedCustomOrigin(origin)).then(ok => {
        if (ok) return callback(null, true);
        logger.warn(`CORS blocked request from origin: ${origin}`);
        callback(new Error('Not allowed by CORS'));
      }).catch(() => callback(new Error('Not allowed by CORS')));
      return;
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'X-Requested-With',
    'X-Location-Id',
    'X-Clinic-Id',
    'Accept',
    'Origin',
  ],
  exposedHeaders: ['X-Total-Count', 'X-Page-Count', 'Content-Disposition', 'X-Billing-Warning'],
  maxAge: 86400, // 24 hours
});

/**
 * Rate limiting configuration
 */
// Per IP. A dashboard page makes ~10 API calls, so this must be generous; tune with RATE_LIMIT_MAX_REQUESTS / RATE_LIMIT_WINDOW_MS.
/** Public lead forms are posted from clinic websites on any domain; each form checks its own allowed origins. No cookies. */
const publicCors = cors({ origin: true, credentials: false, methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type', 'X-Adgenix-Signature', 'X-Adgenix-Timestamp'], maxAge: 600 });

export const corsMiddleware = (req: { path: string }, res: unknown, next: () => void): void => {
  const handler = req.path.startsWith('/api/public/') || req.path.startsWith('/api/webhooks/meta') ? publicCors : strictCors;
  (handler as unknown as (a: unknown, b: unknown, c: unknown) => void)(req, res, next);
};

/** Public lead submissions: per IP and form. */
export const publicLeadLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  keyGenerator: (req) => `${req.ip}|${req.params?.formKey || ''}`,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many submissions. Please try again later.' } },
});

export const rateLimiter = rateLimit({
  windowMs: config.RATE_LIMIT_WINDOW_MS,
  limit: config.RATE_LIMIT_MAX_REQUESTS,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, error: { code: 'RATE_LIMITED', message: 'Too many requests. Please try again later.' } },
});

/**
 * Stricter rate limiting for auth endpoints
 */
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skipSuccessfulRequests: true,
  message: { success: false, error: { code: 'AUTH_RATE_LIMITED', message: 'Too many authentication attempts. Please try again later.' } },
});

/**
 * Rate limiting for workflow endpoints
 * Prevents abuse of computationally expensive operations
 */
export const workflowRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { success: false, error: { code: 'WORKFLOW_RATE_LIMITED', message: 'Workflow request limit exceeded. Please try again shortly.' } },
});

/**
 * Request sanitization middleware
 * Removes potentially dangerous characters from request body
 */
export const sanitizeRequest = (req: any, _res: any, next: any): void => {
  if (req.body && typeof req.body === 'object') {
    sanitizeObject(req.body);
  }
  
  if (req.query && typeof req.query === 'object') {
    sanitizeObject(req.query);
  }
  
  next();
};

/**
 * Recursively sanitize object values
 */
const sanitizeObject = (obj: any): void => {
  for (const key in obj) {
    if (obj.hasOwnProperty(key)) {
      const value = obj[key];
      
      if (typeof value === 'string') {
        // Basic XSS prevention
        obj[key] = value
          .replace(/[<>]/g, '')
          .trim();
      } else if (typeof value === 'object' && value !== null) {
        sanitizeObject(value);
      }
    }
  }
};
