import { lifecycleScheduler } from './src/services/lifecycleService';
import { membershipScheduler } from './src/services/membershipService';
import { bootConnectors, syncScheduler } from './src/connectors';
import dns from 'dns';
try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch {
  // fallback to system resolver if restricted
}

import express, { Application } from 'express';
import compression from 'compression';
import morgan from 'morgan';
import { config } from './src/config';
import { logger, morganStream } from './src/utils/logger';
import {
  helmetMiddleware,
  corsMiddleware,
  rateLimiter,
  sanitizeRequest,
} from './src/middleware/security';
import { errorHandler, notFoundHandler } from './src/middleware/errorHandler';
import apiRoutes from './src/routes';
import { stripeWebhookRouter } from './src/routes/stripeWebhook.routes';
import { connectDB } from './src/db/connection';
import { ensureDemoUser } from './src/services/seedDemoService';
import { digestScheduler } from './src/services/notifications/digest';
import { alertRulesScheduler } from './src/services/alerts/alertRules';
import { insightsScheduler } from './src/services/ai/insights';
import { deletionScheduler } from './src/services/compliance/compliance';
import { loadPlans, seedDefaultPlans } from './src/services/billing/planService';

// Initialize Express app
const app: Application = express();
app.set('trust proxy', 1);

// Security middleware
app.use(helmetMiddleware);
app.use(corsMiddleware);
// gzip JSON and text responses (a 180 KB calendar payload becomes ~20 KB over the wire)
app.use(compression({ threshold: 1024 }));
app.use(rateLimiter);

// Body parsing middleware
const rawBodySaver = (req: any, _res: any, buf: Buffer) => {
  if (buf && buf.length) {
    req.rawBody = buf;
  }
};
app.use(express.json({ limit: '10mb', verify: rawBodySaver }));
app.use(express.urlencoded({ extended: true, limit: '10mb', verify: rawBodySaver }));

// Request sanitization
app.use(sanitizeRequest);

// HTTP request logging
app.use(morgan('combined', { stream: morganStream }));

// Stripe webhook endpoint (top-level and /api/webhooks/stripe)
app.use('/webhooks/stripe', stripeWebhookRouter);

// API routes
app.use('/api', apiRoutes);

// Health check endpoint
app.get('/health', (_req, res) => {
  res.json({
    success: true,
    data: {
      status: 'healthy',
      timestamp: new Date().toISOString(),
      environment: config.NODE_ENV,
    },
  });
});

// Root endpoint
app.get('/', (_req, res) => {
  res.json({
    success: true,
    data: {
      name: 'Adgenix Clinic Platform API',
      version: '1.0.0',
      description: 'Standalone multi-tenant clinic platform',
      documentation: '/api',
      health: '/health',
    },
  });
});

// 404 handler
app.use(notFoundHandler);

// Global error handler
app.use(errorHandler);

// Start server
const port = config.PORT;

const startServer = async (): Promise<void> => {
  await connectDB();
  await seedDefaultPlans().catch(() => undefined);
  await loadPlans();
  setInterval(() => { void loadPlans(); }, 60_000).unref();
  // The demo login has a public password: never create it in production unless explicitly enabled.
  if (config.NODE_ENV !== 'production' || process.env.SEED_DEMO_USER === 'true') {
    await ensureDemoUser();
  }

  app.listen(port, () => {
    logger.info(`Server is running on port ${port}`);
    logger.info(`Environment: ${config.NODE_ENV}`);
    logger.info(`API Documentation: http://localhost:${port}/api`);
    if (config.NODE_ENV !== 'test') {
      lifecycleScheduler.start();
      membershipScheduler.start();
      bootConnectors();
      syncScheduler.start();
      digestScheduler.start();
      alertRulesScheduler.start();
      insightsScheduler.start();
      deletionScheduler.start();
    }

  });
};

startServer().catch((error) => {
  logger.error('Failed to start server:', error);
  process.exit(1);
});

// Handle uncaught exceptions
process.on('uncaughtException', (error) => {
  logger.error('Uncaught Exception:', error);
});

// Handle unhandled promise rejections
process.on('unhandledRejection', (reason, promise) => {
  logger.error('Unhandled Rejection at:', { promise, reason });
});

export default app;
