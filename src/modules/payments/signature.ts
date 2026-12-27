import crypto from 'node:crypto';

export interface SignatureVerifyResult {
  valid: boolean;
  reason?: string;
  timestamp?: number;
}

export function signWebhookPayload(
  secret: string,
  rawBody: string | Buffer,
  timestampSec = Math.floor(Date.now() / 1000)
): string {
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const hmac = crypto
    .createHmac('sha256', secret)
    .update(`${timestampSec}.${bodyStr}`)
    .digest('hex');
  return `t=${timestampSec},v1=${hmac}`;
}

/**
 * Parses `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
 * Enforces timestamp tolerance window and uses timing-safe comparison.
 */
export function verifyWebhookSignature(
  headerValue: string | undefined,
  rawBody: Buffer | string,
  secret: string,
  toleranceSeconds: number,
  nowSec = Math.floor(Date.now() / 1000)
): SignatureVerifyResult {
  if (!headerValue || headerValue.trim().length === 0) {
    return { valid: false, reason: 'Missing X-Signature header' };
  }

  const parts = headerValue.split(',').map((p) => p.trim());
  let tStr: string | undefined;
  let sigHex: string | undefined;

  for (const part of parts) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k === 't') tStr = v;
    if (k === 'v1') sigHex = v;
  }

  if (!tStr || !sigHex) {
    return { valid: false, reason: 'Malformed X-Signature header (expected t=<unix>,v1=<hex>)' };
  }

  const ts = Number(tStr);
  if (!Number.isInteger(ts) || ts <= 0) {
    return { valid: false, reason: 'Invalid webhook signature timestamp' };
  }

  if (Math.abs(nowSec - ts) > toleranceSeconds) {
    return {
      valid: false,
      reason: `Webhook timestamp outside tolerance window (±${toleranceSeconds}s)`,
    };
  }

  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : rawBody;
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(`${ts}.${bodyStr}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expectedHex, 'hex');
  let providedBuf: Buffer;
  try {
    providedBuf = Buffer.from(sigHex, 'hex');
  } catch {
    return { valid: false, reason: 'Signature is not valid hexadecimal' };
  }

  if (expectedBuf.length !== providedBuf.length || expectedBuf.length === 0) {
    return { valid: false, reason: 'Invalid HMAC signature' };
  }

  if (!crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return { valid: false, reason: 'HMAC signature mismatch' };
  }

  return { valid: true, timestamp: ts };
}
