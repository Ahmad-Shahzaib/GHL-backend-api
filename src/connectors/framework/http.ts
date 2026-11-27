import axios, { AxiosError, AxiosInstance } from 'axios';
import { HttpClient, HttpRequest, HttpResponse, SyncError } from './types';

/** Parse Retry-After (seconds or an HTTP date) into milliseconds. */
export function parseRetryAfter(value: unknown, now = Date.now()): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(String(value));
  return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

/** Turn an HTTP failure into a SyncError the scheduler understands. Exported for tests. */
export function classifyHttpFailure(status: number | undefined, message: string, retryAfter?: unknown): SyncError {
  if (status === undefined) return new SyncError(`Network error: ${message}`, 'network');
  if (status === 401 || status === 403) return new SyncError(`The provider rejected the credentials (${status}). Reconnect the integration.`, 'auth');
  if (status === 429) return new SyncError('Rate limited by the provider', 'rate_limit', parseRetryAfter(retryAfter) ?? 30_000);
  if (status >= 500) return new SyncError(`Provider error (${status})`, 'server');
  return new SyncError(`Provider rejected the request (${status}): ${message}`, 'invalid');
}

/** Axios-backed client. Secrets in headers are never included in thrown messages. */
export function createHttpClient(baseURL: string, headers: Record<string, string> = {}, instance?: AxiosInstance): HttpClient {
  const client = instance ?? axios.create({ baseURL, timeout: 30_000, headers, validateStatus: () => true });
  return {
    async request<T>(req: HttpRequest): Promise<HttpResponse<T>> {
      try {
        const res = await client.request({ method: req.method || 'GET', url: req.url, params: req.params, data: req.data, headers: req.headers });
        if (res.status >= 400) {
          const detail = typeof res.data === 'object' && res.data ? JSON.stringify(res.data).slice(0, 300) : String(res.data ?? '').slice(0, 300);
          throw classifyHttpFailure(res.status, detail, res.headers?.['retry-after']);
        }
        return { status: res.status, data: res.data as T, headers: res.headers as Record<string, string> };
      } catch (error) {
        if (error instanceof SyncError) throw error;
        const e = error as AxiosError;
        throw classifyHttpFailure(e.response?.status, e.code || e.message, e.response?.headers?.['retry-after']);
      }
    },
  };
}
