import { Injectable } from '@nestjs/common';
import * as crypto from 'crypto';
import { SignedHeaders, SigningStyle } from './webhook-sender.interfaces';

@Injectable()
export class WebhookSenderSigner {
  /**
   * Generate signed headers for the given payload and style.
   *
   * Styles:
   *  - standard: Standard Webhooks spec — webhook-id, webhook-timestamp, webhook-signature
   *  - stripe:   Stripe-Signature: t={ts},v1={hex_hmac(ts.body)}
   *  - github:   X-Hub-Signature-256: sha256={hex_hmac(body)}
   */
  sign(
    webhookId: string,
    payload: string,
    secret: string,
    style: SigningStyle,
    timestampSeconds?: number,
  ): SignedHeaders {
    const ts = timestampSeconds ?? Math.floor(Date.now() / 1000);

    switch (style) {
      case 'stripe':
        return this.signStripe(payload, secret, ts);
      case 'github':
        return this.signGitHub(payload, secret);
      case 'standard':
      default:
        return this.signStandard(webhookId, payload, secret, ts);
    }
  }

  // ─── Standard Webhooks ─────────────────────────────────────────────────────
  // Header: webhook-id, webhook-timestamp, webhook-signature
  // Signed content: {webhookId}.{timestamp}.{payload}
  // Format: v1,{base64(hmac)}

  private signStandard(
    webhookId: string,
    payload: string,
    secret: string,
    ts: number,
  ): SignedHeaders {
    const toSign = `${webhookId}.${ts}.${payload}`;
    const rawSecret = secret.startsWith('whsec_')
      ? Buffer.from(secret.replace('whsec_', ''), 'base64')
      : Buffer.from(secret);

    const hmac = crypto
      .createHmac('sha256', rawSecret)
      .update(toSign, 'utf8')
      .digest('base64');

    return {
      'webhook-id': webhookId,
      'webhook-timestamp': String(ts),
      'webhook-signature': `v1,${hmac}`,
    };
  }

  // ─── Stripe style ──────────────────────────────────────────────────────────
  // Header: Stripe-Signature
  // Signed content: {timestamp}.{payload}
  // Format: t={ts},v1={hex(hmac)}

  private signStripe(payload: string, secret: string, ts: number): SignedHeaders {
    const toSign = `${ts}.${payload}`;
    const hmac = crypto
      .createHmac('sha256', secret)
      .update(toSign, 'utf8')
      .digest('hex');

    return {
      'stripe-signature': `t=${ts},v1=${hmac}`,
    };
  }

  // ─── GitHub style ──────────────────────────────────────────────────────────
  // Header: X-Hub-Signature-256
  // Signed content: raw body
  // Format: sha256={hex(hmac)}

  private signGitHub(payload: string, secret: string): SignedHeaders {
    const hmac = crypto
      .createHmac('sha256', secret)
      .update(payload, 'utf8')
      .digest('hex');

    return {
      'x-hub-signature-256': `sha256=${hmac}`,
    };
  }

  /**
   * Verify a Standard Webhooks signature (for testing / receiver side docs).
   * Uses timing-safe comparison to prevent timing attacks.
   */
  verifyStandard(
    webhookId: string,
    payload: string,
    secret: string,
    receivedSignature: string,
    receivedTimestamp: number,
    toleranceSeconds = 300,
  ): boolean {
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - receivedTimestamp) > toleranceSeconds) {
      return false;
    }

    const expected = this.signStandard(webhookId, payload, secret, receivedTimestamp);
    const expectedSig = Buffer.from(expected['webhook-signature']);
    const receivedSig = Buffer.from(receivedSignature);

    if (expectedSig.length !== receivedSig.length) return false;
    return crypto.timingSafeEqual(expectedSig, receivedSig);
  }
}
