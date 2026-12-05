import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const envSchema = z.object({
  // Server
  PORT:     z.coerce.number().default(3000),
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

  // JWT
  JWT_SECRET:     z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN: z.string().default('7d'),

  // Encryption
  ENCRYPTION_KEY: z.string().min(32, 'ENCRYPTION_KEY must be at least 32 characters'),

  // CORS
  CORS_ORIGIN: z.string().default('http://localhost:3000'),

  // Rate Limiting
  RATE_LIMIT_WINDOW_MS:   z.coerce.number().default(900000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().default(1500), // a dashboard page makes ~10 API calls; 100 per 15 min locked normal users out

  // MongoDB
  MONGODB_URI: z.string().min(1, 'MONGODB_URI is required'),

  // Stripe (optional)
  STRIPE_SECRET_KEY:  z.string().optional(),
  STRIPE_PRICE_BASIC: z.string().optional(),
  STRIPE_PRICE_GROWTH: z.string().optional(),
  STRIPE_PRICE_PRO:   z.string().optional(),
  /** Per-unit price for each location above the plan's included ones. */
  STRIPE_PRICE_EXTRA_LOCATION: z.string().optional(),
  /** Days a clinic keeps access after a failed renewal before it is suspended. */
  BILLING_GRACE_DAYS: z.coerce.number().int().min(0).max(30).default(7),
  STRIPE_PRICE_AGENCY: z.string().optional(),
  STRIPE_SUCCESS_URL: z.string().url().optional(),
  STRIPE_CANCEL_URL:  z.string().url().optional(),
  STRIPE_TAX_ENABLED: z.string().default('true').transform(value => value === 'true'),
  STRIPE_DEFAULT_TAX_CODE: z.string().default('txcd_10103000'),

  // Email
  // SMTP is optional when RESEND_API_KEY is set (or when email should only be logged).
  SMTP_HOST:  z.string().optional(),
  SMTP_PORT:  z.coerce.number().default(587),
  SMTP_USER:  z.string().optional(),
  SMTP_PASS:  z.string().optional(),
  EMAIL_FROM: z.string().min(1),
  /** When set, email goes through Resend's HTTP API instead of SMTP. */
  RESEND_API_KEY: z.string().optional(),

  // AI (Ask AI, weekly insights). Without a key the deterministic fallback answers.
  ANTHROPIC_API_KEY: z.string().optional(),
  AI_MODEL: z.string().default('claude-opus-5-5'),

  // Meta (Lead Ads webhooks). Ads and Conversions API use per-clinic tokens stored on the integration.
  META_APP_SECRET: z.string().optional(),
  META_VERIFY_TOKEN: z.string().optional(),

  // Frontend
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),

  // Logging
  LOG_LEVEL: z.enum(['error', 'warn', 'info', 'debug']).default('info'),
});

const parseEnv = () => {
  try {
    return envSchema.parse(process.env);
  } catch (error) {
    if (error instanceof z.ZodError) {
      const issues = error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('\n');
      console.error('Environment validation failed:\n', issues);
      process.exit(1);
    }
    throw error;
  }
};

export const config = (() => {
  const parsed = parseEnv();
  return {
    ...parsed,
    STRIPE_SUCCESS_URL:
      parsed.STRIPE_SUCCESS_URL ||
      `${parsed.FRONTEND_URL}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
    STRIPE_CANCEL_URL:
      parsed.STRIPE_CANCEL_URL ||
      `${parsed.FRONTEND_URL}/register?canceled=true`,
  };
})();

export const isDevelopment = config.NODE_ENV === 'development';
export const isProduction  = config.NODE_ENV === 'production';

