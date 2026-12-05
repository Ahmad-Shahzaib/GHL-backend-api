import { Router, Request, Response } from 'express';
import { ApiResponse } from '../types';
import { config } from '../config';

// Import route modules
import authRoutes from './auth.routes';
import dashboardRoutes from './dashboard.local.routes';
import usersRoutes from './users.local.routes';
import locationsRoutes from './locations.routes';
import agenciesRoutes from './agencies.routes';
import auditRoutes from './audit.routes';
import invoicesRoutes from './invoices.routes';
import { integrationsRouter, integrationWebhookRouter } from './integrations.routes';
import { packagesRouter, membershipsRouter } from './packages.routes';
import { Invoice, PatientPackage, Membership } from '../models';
import { auditMutations } from '../services/auditService';
import { redactFields, requirePaymentRemoval } from '../middleware/redaction';
import { Appointment, Payment, Provider, Room, Patient, Clinic, AiUsage, Insight } from '../models';
import { Types } from 'mongoose';
import { asyncHandler } from '../middleware/errorHandler';
import { tenantContext } from '../tenancy';
import { Treatment } from '../models/Treatment';
import { Equipment } from '../models/Equipment';
import { User } from '../models/User';
import twoFactorRoutes from './twoFactor.routes';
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
import { dataQualityRouter, kpisRouter } from './kpis.routes';
import notificationsRoutes from './notifications.routes';
import { AI_LIMITS, askAi, logAiError } from '../services/ai/askAi';
import { generateInsights } from '../services/ai/insights';
import { flagsForClinic, requireFeature } from '../services/platform/featureFlags';
import { brandingForClinic } from '../services/platform/branding';
import complianceRoutes from './compliance.routes';
import { patientAccessLogger } from '../services/compliance/compliance';
import leadsRoutes from './leads.routes';
import publicLeadsRoutes from './publicLeads.routes';
import { metaWebhookRouter } from './metaWebhook.routes';
import equipmentRoutes from './equipment.routes';
import base44ProxyRoutes from './base44Proxy.routes';
import importsRoutes from './imports.routes';
import adminRoutes from './admin.routes';
import onboardingRoutes from './onboarding.routes';
import billingRoutes from './billing.routes';
import clinicSettingsRoutes from './clinic-settings.routes';
import paymentsRoutes from './payments.routes';
import { stripeWebhookRouter } from './stripeWebhook.routes';
import { authenticate, requireRole, requirePermission, requireActiveSubscription } from '../middleware/auth';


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
        '/api/kpis - KPI engine: preset metrics with comparisons, targets and series',
        '/api/data-quality - Data health score and fix queues',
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
router.use('/webhooks/integrations', integrationWebhookRouter);
router.use('/webhooks/meta', metaWebhookRouter);
router.use('/public', publicLeadsRoutes);
router.use('/auth', authRoutes);
router.use('/auth', twoFactorRoutes);
router.use('/billing', billingRoutes);
router.use('/clinic-settings', authenticate, auditMutations('clinic-settings', {}, req => Clinic.findById(req.user!.clinicId).lean()), clinicSettingsRoutes);
router.use('/payments', authenticate, requirePermission('payments'), requirePaymentRemoval, requireActiveSubscription, auditMutations('payments', { payments: Payment }), paymentsRoutes);
router.use('/admin', adminRoutes);
router.use('/dashboard', authenticate, requirePermission('dashboard'), requireActiveSubscription, dashboardRoutes);
router.use('/locations', authenticate, locationsRoutes);
router.use('/audit-events', authenticate, requireRole('owner', 'agency_admin', 'superadmin'), auditRoutes);
router.use('/agencies', authenticate, agenciesRoutes);
router.use('/integrations', authenticate, requirePermission('settings'), requireActiveSubscription, integrationsRouter);
router.use('/invoices', authenticate, requirePermission('payments'), requireActiveSubscription, auditMutations('invoices', { invoices: Invoice }), invoicesRoutes);
router.use('/packages', authenticate, requirePermission('payments'), requireActiveSubscription, auditMutations('packages', { packages: PatientPackage }), packagesRouter);
router.use('/memberships', authenticate, requirePermission('payments'), requireActiveSubscription, auditMutations('memberships', { memberships: Membership }), membershipsRouter);
router.use('/users', authenticate, requirePermission('staff'), auditMutations('users', { users: User }), usersRoutes);
router.use('/contacts', authenticate, requirePermission('patients', ['scheduling']), patientAccessLogger, auditMutations('contacts', { contacts: Patient }), contactsRoutes);
router.use('/compliance', authenticate, complianceRoutes);
router.use('/opportunities', authenticate, requirePermission('analytics', ['patients']), opportunitiesRoutes);
router.use('/calendar', authenticate, requirePermission('scheduling', ['dashboard', 'patients']), redactFields(['hourlyCostCents', 'commissionPct'], ['settings', 'analytics']), requireActiveSubscription, auditMutations('calendar', { appointments: Appointment, providers: Provider, resources: Room }), calendarRoutes);
router.use('/room-heatmap', authenticate, requirePermission('analytics'), requireActiveSubscription, roomHeatmapRoutes);
router.use('/workflows', authenticate, requirePermission('analytics'), requireActiveSubscription, workflowRoutes);
router.use('/reports', authenticate, requirePermission('reports'), requireActiveSubscription, reportsRoutes);
router.use('/alerts', authenticate, requirePermission('alerts'), requireActiveSubscription, alertsRoutes);
router.use('/treatments', authenticate, requirePermission('treatments', ['scheduling', 'analytics']), redactFields(['costOfGoodsCents', 'marginCents', 'marginPct', 'unitsUsed'], ['treatments', 'analytics']), requireActiveSubscription, auditMutations('treatments', { treatments: Treatment }), treatmentsRoutes);
router.use('/provider-overrides', authenticate, requirePermission('analytics'), requireActiveSubscription, auditMutations('provider-overrides'), providerOverridesRoutes);
router.use('/notifications', authenticate, notificationsRoutes);
router.use('/leads', authenticate, requirePermission('patients'), requireActiveSubscription, leadsRoutes);
router.use('/kpis', authenticate, requirePermission('analytics', ['dashboard', 'reports']), requireActiveSubscription, kpisRouter);
router.use('/data-quality', authenticate, requirePermission('analytics', ['dashboard', 'patients']), requireActiveSubscription, dataQualityRouter);
router.use('/kpi-goals', authenticate, requirePermission('analytics', ['dashboard']), requireActiveSubscription, auditMutations('kpi-goals'), kpiGoalsRoutes);
router.use('/equipment', authenticate, requirePermission('treatments', ['scheduling']), redactFields(['purchaseCostCents', 'monthlyCostCents', 'monthly_cost', 'is_fully_paid'], ['treatments', 'analytics']), requireActiveSubscription, auditMutations('equipment', { equipment: Equipment }), equipmentRoutes);
router.use('/base44', base44ProxyRoutes);
router.use('/imports', authenticate, requireRole('owner'), requireActiveSubscription, importsRoutes);
router.use('/onboarding', onboardingRoutes);

/** Ask AI (M4.4): answers from this clinic's own data. Keeps the old response shape ({ answer, response }) for the dashboard. */
router.post('/ask-ai', authenticate, requirePermission('dashboard', ['analytics', 'reports']), requireActiveSubscription, requireFeature('ask_ai'), asyncHandler(async (req: Request, res: Response) => {
  try {
    const result = await askAi(req.user!.clinicId, String(req.body?.question || ''));
    res.json({ success: true, answer: result.answer, response: result.answer, data: result });
  } catch (error) {
    logAiError(error);
    throw error;
  }
}));

router.get('/ai/insights', authenticate, requirePermission('dashboard', ['analytics', 'reports']), requireFeature('ask_ai'), asyncHandler(async (req: Request, res: Response) => {
  const latest = await Insight.findOne({ clinicId: new Types.ObjectId(req.user!.clinicId) }).sort({ createdAt: -1 }).lean();
  res.json({ success: true, data: latest ? { id: String(latest._id), periodStart: latest.periodStart, periodEnd: latest.periodEnd, items: latest.items, source: latest.source, createdAt: latest.createdAt } : null });
}));

router.post('/ai/insights/generate', authenticate, requirePermission('analytics'), requireActiveSubscription, requireFeature('ask_ai'), asyncHandler(async (req: Request, res: Response) => {
  const doc = await generateInsights(req.user!.clinicId);
  res.status(201).json({ success: true, data: { id: String(doc._id), periodStart: doc.periodStart, periodEnd: doc.periodEnd, items: doc.items, source: doc.source, createdAt: doc.createdAt } });
}));

/** Feature flags for the signed-in clinic, so the app can hide switched-off features (M5.2). */
router.get('/features', authenticate, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await flagsForClinic(req.user!.clinicId || null) });
}));

/** Branding for the signed-in clinic (its agency's white-label, or the default). */
router.get('/branding', authenticate, asyncHandler(async (req: Request, res: Response) => {
  res.json({ success: true, data: await brandingForClinic(req.user!.clinicId || null) });
}));

router.get('/ai/usage', authenticate, asyncHandler(async (req: Request, res: Response) => {
  const month = new Date().toISOString().slice(0, 7);
  const [usage, clinic] = await Promise.all([
    AiUsage.findOne({ clinicId: new Types.ObjectId(req.user!.clinicId), month }).lean(),
    tenantContext.bypass(() => Clinic.findById(req.user!.clinicId).select('plan').lean()),
  ]);
  res.json({ success: true, data: { month, questions: usage?.questions || 0, limit: AI_LIMITS[clinic?.plan || 'trial'] ?? AI_LIMITS.trial, aiEnabled: Boolean(config.ANTHROPIC_API_KEY) } });
}));

export default router;
