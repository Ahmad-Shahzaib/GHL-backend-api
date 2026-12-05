import { isFeatureEnabled } from '../services/platform/featureFlags';
import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { asyncHandler, Errors } from '../middleware/errorHandler';
import { requirePermission } from '../middleware/auth';
import { Integration, SyncJob } from '../models';
import { bootConnectors, getConnector, listConnectors, runSyncInBackground, SyncError } from '../connectors';
import { encryptCredentials } from '../connectors/framework/credentials';
import { buildHttp } from '../connectors/framework/runner';
import { tenantContext } from '../tenancy';
import { auditLog } from '../services/auditService';
import { logger } from '../utils/logger';

bootConnectors();

/** Authenticated, clinic-scoped API (mounted behind the 'settings' permission: anyone with it may view, owners/managers change). */
export const integrationsRouter = Router();

const present = (job: any) => job && ({ id: String(job._id), status: job.status, trigger: job.trigger, full: job.full, counts: job.counts, partial: job.partial, error: job.error, errorKind: job.errorKind, retryable: job.retryable, attempts: job.attempts, maxAttempts: job.maxAttempts, nextRetryAt: job.nextRetryAt, startedAt: job.startedAt, finishedAt: job.finishedAt, createdAt: job.createdAt });

function connectorOr404(key: string) {
  const connector = getConnector(key);
  if (!connector) throw Errors.NotFound('Unknown integration');
  return connector;
}

integrationsRouter.get('/', asyncHandler(async (req: Request, res: Response) => {
  const metaOn = await isFeatureEnabled('meta_integrations', req.user!.clinicId);
  const rows = await Integration.find({}).lean(); // credentials are select:false, so they never leave the database layer
  const byProvider = new Map(rows.map(r => [r.provider, r]));
  const lastJobs = await SyncJob.aggregate([{ $sort: { createdAt: -1 } }, { $group: { _id: '$provider', job: { $first: '$$ROOT' } } }]);
  const jobFor = new Map(lastJobs.map(j => [j._id, j.job]));
  res.json({
    success: true,
    data: listConnectors().filter(c => metaOn || !c.key.startsWith('meta_')).map(c => {
      const i = byProvider.get(c.key);
      return {
        key: c.key, label: c.label, description: c.description, comingSoon: Boolean(c.comingSoon), syncIntervalMinutes: c.syncIntervalMinutes,
        fields: c.fields,
        status: i?.status ?? 'disconnected', accountName: i?.accountName ?? null, connectedAt: i?.connectedAt ?? null, lastSyncedAt: i?.lastSyncedAt ?? null, lastError: i?.lastError ?? null,
        needsReconnect: i?.status === 'error', lastJob: present(jobFor.get(c.key)),
      };
    }),
  });
}));

/** Connect (or reconnect with new credentials). Verifies them with the provider first, then queues the 12-month backfill. */
const connect = asyncHandler(async (req: Request, res: Response) => {
  const connector = connectorOr404(req.params.provider);
  if (connector.comingSoon) throw Errors.BadRequest(`${connector.label} is not available yet`);
  if (connector.key.startsWith('meta_') && !(await isFeatureEnabled('meta_integrations', req.user!.clinicId))) throw Errors.Forbidden('Meta integrations are not enabled for your account');
  const credentials: Record<string, string> = {};
  for (const f of connector.fields) {
    const v = req.body?.[f.name];
    if (typeof v === 'string' && v.trim()) credentials[f.name] = v.trim();
    else if (f.required) throw Errors.BadRequest(`${f.label} is required`);
  }
  let result;
  try {
    result = await connector.connect({ credentials }, buildHttp(connector.key, credentials, credentials));
  } catch (error) {
    if (error instanceof SyncError) throw Errors.BadRequest(error.message);
    throw error;
  }

  const clinicId = req.user!.clinicId;
  // A given provider account can belong to only one clinic (the index also enforces it).
  if (result.account.externalLocationId) {
    const taken = await tenantContext.bypass(() => Integration.findOne({ provider: connector.key, externalLocationId: result.account.externalLocationId, clinicId: { $ne: new Types.ObjectId(clinicId) } }).select('_id').lean());
    if (taken) throw Errors.BadRequest('That account is already connected to another clinic');
  }
  const integration = await Integration.findOneAndUpdate(
    { clinicId, provider: connector.key },
    { $set: { status: 'connected', encryptedCredentials: encryptCredentials(result.credentials), credentialsExpireAt: result.credentialsExpireAt ?? null, config: result.config, externalAccountId: result.account.externalAccountId, externalLocationId: result.account.externalLocationId ?? null, accountName: result.account.name ?? null, connectedAt: new Date(), lastError: null }, $setOnInsert: { clinicId, provider: connector.key, lastSyncedAt: null } },
    { upsert: true, returnDocument: 'after' },
  );
  await auditLog(req, 'integration.connect', 'Integration', integration!._id, null, { provider: connector.key, account: result.account.name });
  const job = await runSyncInBackground(clinicId, connector.key, { trigger: 'connect', full: !integration!.lastSyncedAt });
  res.status(201).json({ success: true, data: { provider: connector.key, status: 'connected', accountName: result.account.name ?? null, syncQueued: Boolean(job), jobId: job ? String(job._id) : null } });
});
integrationsRouter.post('/:provider/connect', connect);
integrationsRouter.post('/:provider/reconnect', connect);

integrationsRouter.delete('/:provider', asyncHandler(async (req: Request, res: Response) => {
  const connector = connectorOr404(req.params.provider);
  const row = await Integration.findOneAndUpdate({ provider: connector.key }, { $set: { status: 'disconnected', encryptedCredentials: null, credentialsExpireAt: null, lastError: null } }, { returnDocument: 'after' });
  if (!row) throw Errors.NotFound('That integration is not connected');
  await auditLog(req, 'integration.disconnect', 'Integration', row._id, { status: 'connected' }, { status: 'disconnected', provider: connector.key });
  res.json({ success: true, data: { provider: connector.key, status: 'disconnected' } });
}));

integrationsRouter.post('/:provider/sync', asyncHandler(async (req: Request, res: Response) => {
  const connector = connectorOr404(req.params.provider);
  const integration = await Integration.findOne({ provider: connector.key }).select('status').lean();
  if (!integration || integration.status === 'disconnected') throw Errors.BadRequest('Connect this integration first');
  if (integration.status === 'error') throw Errors.BadRequest('This integration needs to be reconnected first');
  const job = await runSyncInBackground(req.user!.clinicId, connector.key, { trigger: 'manual', full: Boolean(req.body?.full) });
  if (!job) throw Errors.Conflict('A sync is already running for this integration');
  res.status(202).json({ success: true, data: present(job) });
}));

integrationsRouter.get('/:provider/jobs', asyncHandler(async (req: Request, res: Response) => {
  const connector = connectorOr404(req.params.provider);
  const rows = await SyncJob.find({ provider: connector.key }).sort({ createdAt: -1 }).limit(Math.min(Number(req.query.limit) || 20, 100)).lean();
  res.json({ success: true, data: rows.map(present) });
}));

// ─────────────────────────────────────────────────────────────────────────────
/**
 * Public webhook receiver: POST /api/webhooks/integrations/:provider/:clinicId
 * The provider's signature is verified with the clinic's stored webhook key; a valid event just queues an incremental sync
 * (so the same, idempotent code path runs whether data arrives by schedule or by webhook). Always answers fast.
 */
export const integrationWebhookRouter = Router();

integrationWebhookRouter.post('/:provider/:clinicId', asyncHandler(async (req: Request, res: Response) => {
  const connector = getConnector(req.params.provider);
  if (!connector?.webhook || !Types.ObjectId.isValid(req.params.clinicId)) return void res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });
  const { decryptCredentials } = await import('../connectors/framework/credentials');
  const integration = await tenantContext.bypass(() => Integration.findOne({ clinicId: new Types.ObjectId(req.params.clinicId), provider: connector.key, status: 'connected' }).select('+encryptedCredentials'));
  if (!integration) return void res.status(404).json({ success: false, error: { code: 'NOT_FOUND', message: 'Not found' } });

  const rawBody: string = (req as any).rawBody ? Buffer.from((req as any).rawBody).toString('utf8') : JSON.stringify(req.body ?? {});
  const headers = Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k.toLowerCase(), Array.isArray(v) ? v.join(',') : String(v ?? '')]));
  const url = integration.config?.webhookUrl || `${req.protocol}://${req.get('host')}${req.originalUrl}`;
  let verdict;
  try { verdict = connector.webhook({ credentials: decryptCredentials(integration.encryptedCredentials), config: integration.config || {} }, { rawBody, headers, url }); }
  catch (error) { logger.warn('Webhook verification error', { provider: connector.key, error: error instanceof Error ? error.message : String(error) }); verdict = { valid: false, triggerSync: false }; }
  if (!verdict.valid) return void res.status(401).json({ success: false, error: { code: 'INVALID_SIGNATURE', message: 'Invalid signature' } });
  if (verdict.triggerSync) void runSyncInBackground(req.params.clinicId, connector.key, { trigger: 'webhook' });
  res.json({ success: true });
}));

export const requireIntegrationsAccess = requirePermission('settings');
