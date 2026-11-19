import { Integration } from '../../models';
import { logger } from '../../utils/logger';
import { ghlSyncService } from './syncService';
class GhlSyncScheduler {
  private timer: NodeJS.Timeout | null = null;
  start(hours = 3): void { if (this.timer) return; this.run(); this.timer = setInterval(() => this.run(), hours * 60 * 60 * 1000); }
  stop(): void { if (this.timer) clearInterval(this.timer); this.timer = null; }
  private async run(): Promise<void> { const integrations = await Integration.find({ provider: 'ghl', status: 'connected' }).select('clinicId').lean(); for (const integration of integrations) { try { await ghlSyncService.syncClinic(integration.clinicId.toString()); } catch (error) { logger.error('Scheduled GHL sync failed', { clinicId: integration.clinicId, error: error instanceof Error ? error.message : error }); } } }
}
export const ghlSyncScheduler = new GhlSyncScheduler();

