/** Dev helper: print the current TOTP code for a base32 secret. Usage: ts-node src/scripts/totpCode.ts <secret> [stepOffset] | rfc */
import { hotp, currentStep } from '../services/twoFactorService';

const [secret, arg] = [process.argv[2], process.argv[3]];
if (secret === 'rfc') {
  // RFC 6238 appendix B test vector (SHA-1, T=59s): 8-digit 94287082 -> 6-digit 287082
  console.log(hotp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', Math.floor(59 / 30)));
} else {
  console.log(hotp(secret, currentStep() + Number(arg || 0)));
}
