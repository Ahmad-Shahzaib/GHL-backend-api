import { decryptSecret, encryptSecret } from '../../services/twoFactorService';

/** Credentials are stored as one AES-256-GCM blob (key derived from ENCRYPTION_KEY) and never returned by any API. */
export function encryptCredentials(credentials: Record<string, unknown>): string {
  return encryptSecret(JSON.stringify(credentials));
}

export function decryptCredentials(blob: string | null | undefined): Record<string, any> {
  if (!blob) return {};
  try { return JSON.parse(decryptSecret(blob)); } catch { throw new Error('Stored credentials could not be decrypted. Reconnect the integration.'); }
}
