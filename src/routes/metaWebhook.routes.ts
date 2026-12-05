import { createHmac, timingSafeEqual } from 'node:crypto';
import { Request, Response, Router } from 'express';
import { config } from '../config';
import { runSyncInBackground } from '../connectors';
import { Integration } from '../models';
import { tenantContext } from '../tenancy';
import { logger } from '../utils/logger';

/**
 * Meta app webhook for Lead Ads (M4.2): GET /api/webhooks/meta (subscription check), POST (leadgen events).
 * One callback for the whole app; the Page ID in each event says which clinic's "Meta Lead Ads" integration to sync.
 * The event only triggers a sync: leads are always read through the same idempotent connector code.
 */
export const metaWebhookRouter = Router();

export function verifyMetaSignature(appSecret: string, rawBody: string, header: string): boolean {
  if (!appSecret || !header?.startsWith('sha256=')) return false;
  const expected = Buffer.from(`sha256=${createHmac('sha256', appSecret).update(rawBody).digest('hex')}`);
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** Page IDs that received new leads, from a webhook body. */
export function leadgenPageIds(body: unknown): string[] {
  const entries = (body as { object?: string; entry?: Array<{ id?: string; changes?: Array<{ field?: string; value?: { page_id?: string } }> }> })?.entry || [];
  const ids = new Set<string>();
  for (const e of entries) for (const c of e.changes || []) if (c.field === 'leadgen') { const id = c.value?.page_id || e.id; if (id) ids.add(String(id)); }
  return [...ids];
}

metaWebhookRouter.get('/', (req: Request, res: Response) => {
  if (config.META_VERIFY_TOKEN && req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === config.META_VERIFY_TOKEN) {
    res.type('text/plain').send(String(req.query['hub.challenge'] ?? ''));
    return;
  }
  res.sendStatus(403);
});

metaWebhookRouter.post('/', async (req: Request, res: Response) => {
  const raw = (req as Request & { rawBody?: Buffer }).rawBody ? Buffer.from((req as Request & { rawBody: Buffer }).rawBody).toString('utf8') : '';
  if (!verifyMetaSignature(config.META_APP_SECRET || '', raw, String(req.get('x-hub-signature-256') || ''))) { res.sendStatus(401); return; }
  res.sendStatus(200); // answer fast; Meta retries slow endpoints
  for (const pageId of leadgenPageIds(req.body)) {
    try {
      const integration = await tenantContext.bypass(() => Integration.findOne({ provider: 'meta_leads', externalLocationId: pageId, status: 'connected' }).select('clinicId').lean());
      if (integration) void runSyncInBackground(String(integration.clinicId), 'meta_leads', { trigger: 'webhook' });
    } catch (error) {
      logger.warn('Meta webhook handling failed', { pageId, error: error instanceof Error ? error.message : String(error) });
    }
  }
});
