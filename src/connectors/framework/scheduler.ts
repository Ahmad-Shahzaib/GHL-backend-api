import { Integration, SyncJob } from '../../models';
import { tenantContext } from '../../tenancy';
import { logger } from '../../utils/logger';
import { enqueueSync, executeSync, retryJob } from './runner';
import { getConnector } from './registry';

const TICK_MS = 60_000;
const MAX_PER_TICK = 5;

/**
 * Every minute: (1) re-run jobs whose backoff has elapsed, (2) start a sync for connected integrations that are due.
 * In-process, single instance. If you ever run several API servers, the "one active job per clinic+provider" check in
 * enqueueSync keeps them from syncing the same account twice.
 */
class SyncScheduler {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    setTimeout(() => void this.tick(), 30_000).unref();
  }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** One scheduling pass; exported for tests. Returns how many jobs it started. */
  async tick(now = new Date()): Promise<number> {
    if (this.busy) return 0;
    this.busy = true;
    let started = 0;
    try {
      const retries = await tenantContext.bypass(() => SyncJob.find({ status: 'failed', retryable: true, nextRetryAt: { $lte: now } }).sort({ nextRetryAt: 1 }).limit(MAX_PER_TICK));
      for (const job of retries) {
        if (started >= MAX_PER_TICK) break;
        // Claim it so two ticks can't take the same retry.
        const claimed = await tenantContext.bypass(() => SyncJob.findOneAndUpdate({ _id: job._id, status: 'failed', nextRetryAt: { $lte: now } }, { $set: { status: 'queued', nextRetryAt: null, trigger: 'retry' } }, { returnDocument: 'after' }));
        if (!claimed) continue;
        started++;
        await retryJob(claimed);
      }

      const integrations = await tenantContext.bypass(() => Integration.find({ status: 'connected' }).select('clinicId provider lastSyncedAt').lean());
      for (const i of integrations) {
        if (started >= MAX_PER_TICK) break;
        const connector = getConnector(i.provider);
        if (!connector || connector.comingSoon) continue;
        const dueAt = i.lastSyncedAt ? i.lastSyncedAt.getTime() + connector.syncIntervalMinutes * 60_000 : 0;
        if (dueAt > now.getTime()) continue;
        const job = await enqueueSync(String(i.clinicId), i.provider, { trigger: 'scheduled' });
        if (!job) continue;
        started++;
        await executeSync(String(i.clinicId), i.provider, job);
      }
    } catch (error) {
      logger.error('Sync scheduler tick failed', { error: error instanceof Error ? error.message : String(error) });
    } finally { this.busy = false; }
    return started;
  }
}
export const syncScheduler = new SyncScheduler();
