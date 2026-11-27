import { cloverConnector, cloverHttp } from './clover';
import { registerConnector, getConnector } from './framework/registry';
import { setHttpFactory } from './framework/runner';
import { Connector, HttpClient, SyncError } from './framework/types';
import { squareConnector, squareHttp } from './square';

export * from './framework/types';
export { listConnectors, getConnector } from './framework/registry';
export { runSyncInBackground, enqueueSync, executeSync } from './framework/runner';
export { syncScheduler } from './framework/scheduler';

/** Listed so the Integrations page shows what is planned; cannot be connected yet (built in milestone M4). */
const metaAds: Connector = {
  key: 'meta_ads', label: 'Meta Ads', description: 'Ad spend and lead attribution. Coming in the Marketing milestone.', auth: 'oauth2', fields: [], syncIntervalMinutes: 360, comingSoon: true,
  async connect() { throw new SyncError('Meta Ads is not available yet', 'invalid'); },
  async sync() { throw new SyncError('Meta Ads is not available yet', 'invalid'); },
};

/** GoHighLevel stays optional. The old sync is not part of the compiled build, so this is a placeholder until it is rewritten on the framework. */
const ghl: Connector = {
  key: 'ghl', label: 'GoHighLevel', description: 'Optional. The platform runs fully without it. Not yet ported to the new connector framework.', auth: 'api_key', fields: [], syncIntervalMinutes: 180, comingSoon: true,
  async connect() { throw new SyncError('GoHighLevel is not available yet', 'invalid'); },
  async sync() { throw new SyncError('GoHighLevel is not available yet', 'invalid'); },
};

const noHttp: HttpClient = { async request() { throw new SyncError('This connector does not use HTTP directly', 'invalid'); } };

let booted = false;
/** Register connectors and wire their HTTP clients. Idempotent. */
export function bootConnectors(): void {
  if (booted) return;
  booted = true;
  for (const c of [squareConnector, cloverConnector, ghl, metaAds]) if (!getConnector(c.key)) registerConnector(c);
  setHttpFactory((provider, credentials, config) => provider === 'square' ? squareHttp(credentials, config) : provider === 'clover' ? cloverHttp(credentials, config) : noHttp);
}
