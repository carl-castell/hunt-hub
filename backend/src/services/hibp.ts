import { createHash } from 'crypto';
import { audit } from '@/services/audit';

/**
 * Checks new passwords against Have I Been Pwned (k-anonymity: only the first
 * 5 characters of the SHA-1 hash leave the server, never the password).
 */

/**
 * Whether the password appears in a known data breach. If the service is down
 * or slow (3 s timeout) it returns false and audits `hibp_service_error`:
 * an outside service must not stop users from setting a password.
 */
export async function isPasswordPwned(
  password: string,
  context?: { userId?: number | null; ip?: string },
): Promise<boolean> {
  const hash = createHash('sha1').update(password).digest('hex').toUpperCase();
  const prefix = hash.slice(0, 5);
  const suffix = hash.slice(5);

  try {
    const res = await fetch(`https://api.pwnedpasswords.com/range/${prefix}`, {
      headers: { 'User-Agent': 'hunt-hub' },
      signal: AbortSignal.timeout(3000),
    });

    if (!res.ok) {
      throw new Error(`HIBP responded with status ${res.status}`);
    }

    const text = await res.text();
    return text.split('\r\n').some((line) => line.startsWith(`${suffix}:`));
  } catch (err) {
    await audit({
      event: 'hibp_service_error',
      userId: context?.userId ?? null,
      ip: context?.ip,
      metadata: { error: String(err) },
    });
    return false;
  }
}
