import { Types } from 'mongoose';
import { Integration, SyncJob } from '../../models';
import { ISyncJob } from '../../models/integrations/SyncJob';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { decryptCredentials, encryptCredentials } from './credentials';
import { getConnector } from './registry';
import { ConnectorContext, HttpClient, SyncError } from './types';

export const MAX_ATTEMPTS = 5;
export const BACKFILL_MONTHS = 12;
const OVERLAP_MS = 24 * 3_600_000;        // re-read the last day on every run so late updates are never missed
const STALE_RUNNING_MS = 30 * 60_000;     // a job "running" this long was killed with the server
const RUN_BUDGET_MS = 8 * 60_000;         // per run; the connector reports `partial` if it needs more
const REFRESH_WINDOW_MS = 5 * 60_000;

/** Exponential backoff: 1m, 2m, 4m, 8m… capped at 1h, ±10% jitter; a provider's Retry-After wins when longer. */
export function backoffMs(attempt: number, retryAfterMs?: number, random = Math.random): number {
  const base = Math.min(3_600_000, 60_000 * 2 ** Math.max(0, attempt - 1));
  const jitter = base * (0.9 + random() * 0.2);
  return Math.round(Math.max(jitter, retryAfterMs ?? 0));
}

export function backfillStart(now: Date): Date { const d = new Date(now); d.setUTCMonth(d.getUTCMonth() - BACKFILL_MONTHS); return d; }

/** Where this run should start reading from. */
export function syncSince(opts: { lastSyncedAt: Date | null; full: boolean; now: Date }): Date {
  if (opts.full || !opts.lastSyncedAt) return backfillStart(opts.now); // first connect (or an admin's full re-sync) backfills 12 months
  return new Date(opts.lastSyncedAt.getTime() - OVERLAP_MS);
}

export type HttpFactory = (provider: string, credentials: Record<string, any>, config: Record<string, any>) => HttpClient;
let httpFactory: HttpFactory | null = null;
/** Connectors register how to build their authenticated HTTP client (tests replace it with a fake). */
export function setHttpFactory(factory: HttpFactory | null): void { httpFactory = factory; }
export function buildHttp(provider: string, credentials: Record<string, any>, config: Record<string, any>): HttpClient {
  if (!httpFactory) throw new Error('HTTP factory is not configured');
  return httpFactory(provider, credentials, config);
}

export interface RunOptions { trigger: ISyncJob['trigger']; full?: boolean; jobId?: string }

/** Create a queued job without running it (so the API can answer immediately). Returns null if one is already active. */
export async function enqueueSync(clinicId: string, provider: string, opts: RunOptions): Promise<ISyncJob | null> {
  return tenantContext.bypass(async () => {
    const cid = new Types.ObjectId(clinicId);
    await failStaleJobs(cid, provider);
    const active = await SyncJob.findOne({ clinicId: cid, provider, status: { $in: ['queued', 'running'] } });
    if (active) return null;
    return SyncJob.create({ clinicId: cid, provider, trigger: opts.trigger, full: Boolean(opts.full), status: 'queued', maxAttempts: MAX_ATTEMPTS });
  });
}

async function failStaleJobs(cid: Types.ObjectId, provider: string): Promise<void> {
  await SyncJob.updateMany(
    { clinicId: cid, provider, status: 'running', startedAt: { $lt: new Date(Date.now() - STALE_RUNNING_MS) } },
    { $set: { status: 'failed', error: 'Interrupted (the server restarted while syncing)', errorKind: 'network', retryable: true, nextRetryAt: new Date(), finishedAt: new Date() } },
  );
}

/**
 * Run one job to completion. Never throws: success and failure are both recorded on the job and the integration.
 * Retryable failures get `nextRetryAt` (exponential backoff); the scheduler re-runs them until MAX_ATTEMPTS.
 */
export async function executeSync(clinicId: string, provider: string, job: ISyncJob): Promise<ISyncJob> {
  return tenantContext.run({ clinicId, userId: 'system-sync', role: 'owner' }, async () => {
    const connector = getConnector(provider);
    const integration = await Integration.findOne({ provider }).select('+encryptedCredentials');
    const fail = async (error: unknown): Promise<ISyncJob> => {
      const err = error instanceof SyncError ? error : new SyncError(error instanceof Error ? error.message : 'Sync failed', 'invalid');
      job.status = 'failed'; job.error = err.message.slice(0, 500); job.errorKind = err.kind; job.finishedAt = new Date();
      job.retryable = err.retryable && job.attempts < job.maxAttempts;
      job.nextRetryAt = job.retryable ? new Date(Date.now() + backoffMs(job.attempts, err.retryAfterMs)) : null;
      await job.save();
      if (integration) {
        integration.lastError = job.error;
        // Credentials rejected, or retries exhausted: surface it so someone reconnects. Otherwise it stays connected and will retry.
        if (err.needsReconnect || (!job.retryable && job.attempts >= job.maxAttempts)) integration.status = 'error';
        await integration.save();
      }
      logger.warn('Sync failed', { clinicId, provider, kind: err.kind, attempts: job.attempts, retryAt: job.nextRetryAt });
      return job;
    };

    job.status = 'running'; job.startedAt = new Date(); job.attempts += 1; job.error = null; job.errorKind = null; job.retryable = false; job.nextRetryAt = null; job.finishedAt = null;
    await job.save();

    if (!connector) return fail(new SyncError(`Unknown connector "${provider}"`, 'invalid'));
    if (!integration || integration.status === 'disconnected') return fail(new SyncError('This integration is not connected', 'auth'));

    try {
      let credentials = decryptCredentials(integration.encryptedCredentials);
      const config = integration.config || {};
      const http = buildHttp(provider, credentials, config);
      const ctx: ConnectorContext = {
        clinicId, integration, credentials, config, http, now: new Date(),
        async saveCredentials(next, expiresAt) { credentials = next; ctx.credentials = next; integration.encryptedCredentials = encryptCredentials(next); integration.credentialsExpireAt = expiresAt ?? null; await integration.save(); },
        log: (message, meta) => logger.info(`[${provider}] ${message}`, meta),
      };

      // Refresh an expiring token before using it.
      if (connector.refreshToken && integration.credentialsExpireAt && integration.credentialsExpireAt.getTime() - Date.now() < REFRESH_WINDOW_MS) {
        const refreshed = await connector.refreshToken(ctx);
        if (refreshed) { await ctx.saveCredentials(refreshed.credentials, refreshed.expiresAt); ctx.http = buildHttp(provider, refreshed.credentials, config); }
      }

      const since = job.partial && integration.lastSyncedAt && !job.full ? integration.lastSyncedAt : syncSince({ lastSyncedAt: integration.lastSyncedAt, full: job.full, now: new Date() });
      job.since = since; await job.save();
      const result = await connector.sync(ctx, { since, full: job.full, budgetMs: RUN_BUDGET_MS });

      job.status = 'succeeded'; job.counts = result.counts; job.partial = Boolean(result.partial); job.finishedAt = new Date(); job.error = null; job.retryable = false;
      await job.save();
      // A finished run advances the watermark to when it started; a partial run only to where it got to, so the rest is still pulled next time.
      integration.lastSyncedAt = result.partial && result.nextSince ? result.nextSince : job.startedAt;
      integration.lastError = null; integration.status = 'connected';
      await integration.save();
      logger.info('Sync finished', { clinicId, provider, counts: result.counts, partial: job.partial });
      return job;
    } catch (error) {
      return fail(error);
    }
  });
}

/** Enqueue (unless one is active) and run in the background. Used by "Sync now", webhooks and first connect. */
export function runSyncInBackground(clinicId: string, provider: string, opts: RunOptions): Promise<ISyncJob | null> {
  return enqueueSync(clinicId, provider, opts).then(job => {
    if (job) void executeSync(clinicId, provider, job).catch(error => logger.error('Background sync crashed', { clinicId, provider, error: error instanceof Error ? error.message : String(error) }));
    return job;
  });
}

/** Run a failed job again (called by the scheduler once `nextRetryAt` has passed). */
export async function retryJob(job: ISyncJob): Promise<ISyncJob> {
  return executeSync(String(job.clinicId), job.provider, job);
}
