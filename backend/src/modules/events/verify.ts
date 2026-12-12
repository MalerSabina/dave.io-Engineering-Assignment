import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Sim webhook signature: `v1=` + hex(HMAC-SHA256("{timestamp}.{raw body}")),
 * keyed with SIM_WEBHOOK_SECRET. Verification runs on the RAW body bytes —
 * never re-serialize parsed JSON (whitespace/key order would break the HMAC).
 */
export function signWebhook(secret: string, timestamp: string, rawBody: string): string {
  return (
    'v1=' + createHmac('sha256', secret).update(`${timestamp}.${rawBody}`, 'utf8').digest('hex')
  );
}

export function verifyWebhookSignature(
  secret: string,
  timestamp: string | undefined,
  rawBody: string,
  signature: string | undefined,
): boolean {
  if (!secret || !timestamp || !signature) return false;
  const expected = signWebhook(secret, timestamp, rawBody);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(signature, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
