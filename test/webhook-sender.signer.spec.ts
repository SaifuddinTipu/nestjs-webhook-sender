import 'reflect-metadata';
import * as crypto from 'crypto';
import { WebhookSenderSigner } from '../src/webhook-sender.signer';

describe('WebhookSenderSigner', () => {
  let signer: WebhookSenderSigner;
  const secret = 'test-secret-key';
  const webhookId = 'wh_test123';
  const payload = JSON.stringify({ event: 'order.created', payload: { id: 1 } });
  const ts = 1700000000;

  beforeEach(() => {
    signer = new WebhookSenderSigner();
  });

  // ─── Standard style ────────────────────────────────────────────────────────

  describe('standard style', () => {
    it('returns webhook-id, webhook-timestamp, webhook-signature headers', () => {
      const headers = signer.sign(webhookId, payload, secret, 'standard', ts);
      expect(headers['webhook-id']).toBe(webhookId);
      expect(headers['webhook-timestamp']).toBe(String(ts));
      expect(headers['webhook-signature']).toMatch(/^v1,/);
    });

    it('signature format is v1,{base64}', () => {
      const headers = signer.sign(webhookId, payload, secret, 'standard', ts);
      const sig = headers['webhook-signature'];
      const [prefix, b64] = sig.split(',');
      expect(prefix).toBe('v1');
      expect(() => Buffer.from(b64, 'base64')).not.toThrow();
    });

    it('produces consistent signature for same inputs', () => {
      const h1 = signer.sign(webhookId, payload, secret, 'standard', ts);
      const h2 = signer.sign(webhookId, payload, secret, 'standard', ts);
      expect(h1['webhook-signature']).toBe(h2['webhook-signature']);
    });

    it('different secret produces different signature', () => {
      const h1 = signer.sign(webhookId, payload, secret, 'standard', ts);
      const h2 = signer.sign(webhookId, payload, 'other-secret', 'standard', ts);
      expect(h1['webhook-signature']).not.toBe(h2['webhook-signature']);
    });

    it('different timestamp produces different signature', () => {
      const h1 = signer.sign(webhookId, payload, secret, 'standard', ts);
      const h2 = signer.sign(webhookId, payload, secret, 'standard', ts + 1);
      expect(h1['webhook-signature']).not.toBe(h2['webhook-signature']);
    });

    it('accepts whsec_ prefixed base64 secrets', () => {
      const b64Secret = `whsec_${Buffer.from(secret).toString('base64')}`;
      const h1 = signer.sign(webhookId, payload, b64Secret, 'standard', ts);
      expect(h1['webhook-signature']).toMatch(/^v1,/);
    });

    it('signs empty payload without throwing', () => {
      expect(() => signer.sign(webhookId, '', secret, 'standard', ts)).not.toThrow();
    });

    it('signs unicode payload correctly', () => {
      const unicodePayload = JSON.stringify({ name: '日本語テスト' });
      expect(() => signer.sign(webhookId, unicodePayload, secret, 'standard', ts)).not.toThrow();
    });

    it('uses current timestamp when not provided', () => {
      const before = Math.floor(Date.now() / 1000);
      const headers = signer.sign(webhookId, payload, secret, 'standard');
      const after = Math.floor(Date.now() / 1000);
      const headerTs = parseInt(headers['webhook-timestamp'], 10);
      expect(headerTs).toBeGreaterThanOrEqual(before);
      expect(headerTs).toBeLessThanOrEqual(after);
    });
  });

  // ─── Stripe style ──────────────────────────────────────────────────────────

  describe('stripe style', () => {
    it('returns stripe-signature header', () => {
      const headers = signer.sign(webhookId, payload, secret, 'stripe', ts);
      expect(headers['stripe-signature']).toBeDefined();
    });

    it('format is t={ts},v1={hex}', () => {
      const headers = signer.sign(webhookId, payload, secret, 'stripe', ts);
      const sig = headers['stripe-signature'];
      expect(sig).toMatch(/^t=\d+,v1=[a-f0-9]+$/);
    });

    it('timestamp in header matches provided timestamp', () => {
      const headers = signer.sign(webhookId, payload, secret, 'stripe', ts);
      expect(headers['stripe-signature']).toContain(`t=${ts}`);
    });

    it('produces consistent signature for same inputs', () => {
      const h1 = signer.sign(webhookId, payload, secret, 'stripe', ts);
      const h2 = signer.sign(webhookId, payload, secret, 'stripe', ts);
      expect(h1['stripe-signature']).toBe(h2['stripe-signature']);
    });

    it('different secret produces different signature', () => {
      const h1 = signer.sign(webhookId, payload, secret, 'stripe', ts);
      const h2 = signer.sign(webhookId, payload, 'other-secret', 'stripe', ts);
      expect(h1['stripe-signature']).not.toBe(h2['stripe-signature']);
    });

    it('manually verifiable with crypto.createHmac', () => {
      const headers = signer.sign(webhookId, payload, secret, 'stripe', ts);
      const sig = headers['stripe-signature'];
      const v1 = sig.split(',v1=')[1];
      const expected = crypto
        .createHmac('sha256', secret)
        .update(`${ts}.${payload}`, 'utf8')
        .digest('hex');
      expect(v1).toBe(expected);
    });
  });

  // ─── GitHub style ──────────────────────────────────────────────────────────

  describe('github style', () => {
    it('returns x-hub-signature-256 header', () => {
      const headers = signer.sign(webhookId, payload, secret, 'github', ts);
      expect(headers['x-hub-signature-256']).toBeDefined();
    });

    it('format is sha256={hex}', () => {
      const headers = signer.sign(webhookId, payload, secret, 'github', ts);
      expect(headers['x-hub-signature-256']).toMatch(/^sha256=[a-f0-9]+$/);
    });

    it('produces consistent signature for same inputs', () => {
      const h1 = signer.sign(webhookId, payload, secret, 'github', ts);
      const h2 = signer.sign(webhookId, payload, secret, 'github', ts);
      expect(h1['x-hub-signature-256']).toBe(h2['x-hub-signature-256']);
    });

    it('different secret produces different signature', () => {
      const h1 = signer.sign(webhookId, payload, secret, 'github', ts);
      const h2 = signer.sign(webhookId, payload, 'other-secret', 'github', ts);
      expect(h1['x-hub-signature-256']).not.toBe(h2['x-hub-signature-256']);
    });

    it('manually verifiable with crypto.createHmac', () => {
      const headers = signer.sign(webhookId, payload, secret, 'github', ts);
      const hex = headers['x-hub-signature-256'].replace('sha256=', '');
      const expected = crypto
        .createHmac('sha256', secret)
        .update(payload, 'utf8')
        .digest('hex');
      expect(hex).toBe(expected);
    });
  });

  // ─── verifyStandard ────────────────────────────────────────────────────────

  describe('verifyStandard', () => {
    it('returns true for valid signature within tolerance', () => {
      const headers = signer.sign(webhookId, payload, secret, 'standard', ts);
      jest.spyOn(Date, 'now').mockReturnValue(ts * 1000);
      const result = signer.verifyStandard(
        webhookId,
        payload,
        secret,
        headers['webhook-signature'],
        ts,
      );
      expect(result).toBe(true);
      jest.restoreAllMocks();
    });

    it('returns false for expired timestamp', () => {
      const oldTs = Math.floor(Date.now() / 1000) - 600; // 10 min ago
      const headers = signer.sign(webhookId, payload, secret, 'standard', oldTs);
      const result = signer.verifyStandard(
        webhookId,
        payload,
        secret,
        headers['webhook-signature'],
        oldTs,
        300,
      );
      expect(result).toBe(false);
    });

    it('returns false for wrong secret', () => {
      const headers = signer.sign(webhookId, payload, secret, 'standard', ts);
      jest.spyOn(Date, 'now').mockReturnValue(ts * 1000);
      const result = signer.verifyStandard(
        webhookId,
        payload,
        'wrong-secret',
        headers['webhook-signature'],
        ts,
      );
      expect(result).toBe(false);
      jest.restoreAllMocks();
    });
  });
});
