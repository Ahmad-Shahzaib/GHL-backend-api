import { IIntegration } from '../../models/integrations/Integration';

/** Thrown by connectors/HTTP when a sync step fails. `retryable` drives the backoff scheduler. */
export class SyncError extends Error {
  constructor(message: string, public readonly kind: 'auth' | 'rate_limit' | 'server' | 'network' | 'invalid' = 'invalid', public readonly retryAfterMs?: number) { super(message); }
  get retryable(): boolean { return this.kind === 'rate_limit' || this.kind === 'server' || this.kind === 'network'; }
  /** The stored credentials no longer work; a person has to reconnect. */
  get needsReconnect(): boolean { return this.kind === 'auth'; }
}

export interface HttpRequest { method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; url: string; params?: Record<string, string | number | undefined>; data?: unknown; headers?: Record<string, string> }
export interface HttpResponse<T = any> { status: number; data: T; headers: Record<string, string> }
/** Minimal HTTP client so connectors can be unit-tested with a fake. */
export interface HttpClient { request<T = any>(req: HttpRequest): Promise<HttpResponse<T>> }

export interface CredentialField { name: string; label: string; secret?: boolean; required?: boolean; help?: string; options?: Array<{ value: string; label: string }> }

export interface ConnectorContext {
  clinicId: string;
  integration: IIntegration;
  /** Decrypted credentials (never logged, never sent to the browser). */
  credentials: Record<string, any>;
  config: Record<string, any>;
  http: HttpClient;
  now: Date;
  /** Persist rotated credentials (e.g. after refreshing an OAuth token). */
  saveCredentials(credentials: Record<string, any>, expiresAt?: Date | null): Promise<void>;
  log(message: string, meta?: Record<string, unknown>): void;
}

export interface SyncOptions {
  /** Pull everything changed since this moment (first sync: 12 months ago). */
  since: Date;
  /** Admin asked for a full re-sync. */
  full: boolean;
  /** Stop after roughly this many ms and report `partial` so the runner continues next time. */
  budgetMs: number;
}

export interface SyncResult {
  counts: Record<string, number>;
  /** Set when the time/page budget ran out before everything was pulled. */
  partial?: boolean;
  /** Where the next run should start when `partial` (otherwise the runner uses the job start time). */
  nextSince?: Date;
}

export interface ConnectInput { credentials: Record<string, string>; config?: Record<string, string> }
export interface ConnectResult {
  credentials: Record<string, any>;
  config: Record<string, any>;
  account: { externalAccountId: string; externalLocationId?: string | null; name?: string | null };
  credentialsExpireAt?: Date | null;
}

export interface WebhookRequest { rawBody: string; headers: Record<string, string>; url: string }

export interface Connector {
  key: string;
  label: string;
  description: string;
  auth: 'api_key' | 'oauth2';
  /** Fields shown in the connect form. */
  fields: CredentialField[];
  /** How often the scheduler pulls changes. */
  syncIntervalMinutes: number;
  comingSoon?: boolean;

  /** Verify the supplied credentials against the provider and describe the account. Throws SyncError('auth'|…) on failure. */
  connect(input: ConnectInput, http: HttpClient): Promise<ConnectResult>;
  /** Exchange a refresh token for a new access token. Return null when there is nothing to refresh. */
  refreshToken?(ctx: ConnectorContext): Promise<{ credentials: Record<string, any>; expiresAt: Date | null } | null>;
  /** Pull data changed since `opts.since` into the clinic's own collections. Must be idempotent (upserts by external id). */
  sync(ctx: ConnectorContext, opts: SyncOptions): Promise<SyncResult>;
  /** Optional: validate an incoming webhook and say whether it should trigger a sync. */
  webhook?(ctx: Pick<ConnectorContext, 'credentials' | 'config'>, req: WebhookRequest): { valid: boolean; triggerSync: boolean };
}
