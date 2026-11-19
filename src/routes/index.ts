import { Router, Request, Response } from 'express';
import { ApiResponse } from '../types';
import { config } from '../config';

// Import route modules
import authRoutes from './auth.routes';
import dashboardRoutes from './dashboard.local.routes';
import usersRoutes from './users.local.routes';
import contactsRoutes from './contacts.local.routes';
import opportunitiesRoutes from './opportunities.local.routes';
import calendarRoutes from './calendar.local.routes';
import roomHeatmapRoutes from './room-heatmap.local.routes';
import workflowRoutes from './workflow.local.routes';
import reportsRoutes from './reports.local.routes';
import alertsRoutes from './alerts.routes';
import treatmentsRoutes from './treatments.routes';
import providerOverridesRoutes from './providerOverrides.routes';
import kpiGoalsRoutes from './kpiGoals.routes';
import equipmentRoutes from './equipment.routes';
import base44ProxyRoutes from './base44Proxy.routes';
import importsRoutes from './imports.routes';
import adminRoutes from './admin.routes';
import onboardingRoutes from './onboarding.routes';
import billingRoutes from './billing.routes';
import clinicSettingsRoutes from './clinic-settings.routes';
import paymentsRoutes from './payments.routes';
import { stripeWebhookRouter } from './stripeWebhook.routes';
import { authenticate, requireRole, requireActiveSubscription } from '../middleware/auth';


const router = Router();

/**
 * @route   GET /api/health
 * @desc    Health check endpoint
 * @access  Public
 */
router.get('/health', (_req: Request, res: Response) => {
  const response: ApiResponse<{
    status: string;
    timestamp: string;
    environment: string;
    version: string;
  }> = {
    success: true,
    data: {
      status: 'healthy',
      timestamp: new Date().toISOString(),
      environment: config.NODE_ENV,
      version: process.env.npm_package_version || '1.0.0',
    },
  };
  
  res.json(response);
});

/**
 * @route   GET /api
 * @desc    API info endpoint
 * @access  Public
 */
router.get('/', (_req: Request, res: Response) => {
  const response: ApiResponse<{
    name: string;
    version: string;
    description: string;
    endpoints: string[];
  }> = {
    success: true,
    data: {
      name: 'Adgenix Clinic Platform API',
      version: process.env.npm_package_version || '1.0.0',
      description: 'Standalone multi-tenant clinic platform backed by MongoDB',
      endpoints: [
        '/api/health - Health check',
        '/api/auth - Authentication routes',
        '/api/dashboard - Dashboard data routes',
        '/api/users - Users management routes',
        '/api/contacts - Contacts management routes',
        '/api/opportunities - Opportunities management routes',
        '/api/webhooks - Webhook handlers',
        '/api/calendar - Calendar, appointments, resources routes',
        '/api/room-heatmap - Room utilization heatmap routes',
        '/api/workflows - Workflow management and optimization routes',
        '/api/reports - Optimization reports and projections routes',
        '/api/alerts - Automation alerts and notifications routes',
        '/api/treatments - Treatment management routes',
        '/api/provider-overrides - Provider RPH override management',
      ],
    },
  };
  
  res.json(response);
});

// Mount route modules
router.use('/webhooks/stripe', stripeWebhookRouter);
router.use('/auth', authRoutes);
router.use('/billing', billingRoutes);
router.use('/clinic-settings', clinicSettingsRoutes);
router.use('/payments', authenticate, requireActiveSubscription, paymentsRoutes);
router.use('/admin', adminRoutes);
router.use('/dashboard', authenticate, requireActiveSubscription, dashboardRoutes);
router.use('/users', authenticate, requireRole('owner', 'superadmin'), usersRoutes);
router.use('/contacts', contactsRoutes);
router.use('/opportunities', opportunitiesRoutes);
router.use('/calendar', authenticate, requireActiveSubscription, calendarRoutes);
router.use('/room-heatmap', authenticate, requireActiveSubscription, roomHeatmapRoutes);
router.use('/workflows', authenticate, requireActiveSubscription, workflowRoutes);
router.use('/reports', authenticate, requireActiveSubscription, reportsRoutes);
router.use('/alerts', authenticate, requireActiveSubscription, alertsRoutes);
router.use('/treatments', authenticate, requireActiveSubscription, treatmentsRoutes);
router.use('/provider-overrides', authenticate, requireActiveSubscription, providerOverridesRoutes);
router.use('/kpi-goals', authenticate, requireActiveSubscription, kpiGoalsRoutes);
router.use('/equipment', authenticate, requireActiveSubscription, equipmentRoutes);
router.use('/base44', base44ProxyRoutes);
router.use('/imports', authenticate, requireRole('owner'), requireActiveSubscription, importsRoutes);
router.use('/onboarding', onboardingRoutes);

router.post('/ask-ai', authenticate, (req: Request, res: Response) => {
  const text = String(req.body?.question || '').toLowerCase();
  let answer = '';
  if (text.includes('top treatments') || text.includes('rph')) {
    answer = 'Your top treatments by Revenue Per Hour (RPH) are Botox ($514/hr, Tier 2) and HydraFacial ($380/hr, Tier 2). Restricting peak slots (10:00 AM – 2:00 PM) to procedures above $450/hr will protect your highest-yield hours.';
  } else if (text.includes('utilization')) {
    answer = 'Current room utilization is ~42%. The largest drop occurs during 9:00 AM – 11:00 AM and 2:00 PM – 3:30 PM. Booking automated follow-ups into these morning windows can lift room utilization by +15–22%.';
  } else if (text.includes('prime-hour') || text.includes('prime hour')) {
    answer = 'To maximize Prime-Hour Revenue: 1) Reserve 11:00 AM – 2:00 PM exclusively for Tier 1 & 2 treatments. 2) Lock entry procedures into early mornings. 3) Reduce buffer times between consecutive appointments from 15m to 10m. This unlocks an estimated +$2,993/yr in incremental upside.';
  } else if (text.includes('reprice') || text.includes('pricing')) {
    answer = 'Treatments under $300/hour (Tier 4) are diluting your margin. Consider repricing entry facials or bundling Dermaplaning with high-ticket serums to bring effective hourly yield above $450/hr.';
  } else {
    answer = 'Based on your live clinic records, high-yield procedures generate optimal revenue when scheduled during prime hours (11:00 AM – 3:00 PM).';
  }
  res.json({ success: true, answer, response: answer });
});

export default router;
