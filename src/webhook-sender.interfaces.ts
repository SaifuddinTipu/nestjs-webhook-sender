import { ModuleMetadata, Type } from '@nestjs/common';

// ─── Module options ───────────────────────────────────────────────────────────

export type SigningStyle = 'standard' | 'stripe' | 'github';
export type BackoffStrategy = 'exponential' | 'fixed' | 'svix';

export interface RedisConfig {
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  url?: string;
}

export interface DeliveryConfig {
  /** HTTP timeout per attempt in ms. Default: 10_000 */
  timeoutMs?: number;
  /** Total delivery attempts before dead-lettering. Default: 6 */
  maxAttempts?: number;
  /** Backoff strategy. Default: 'svix' (Svix-inspired schedule) */
  backoff?: BackoffStrategy;
  /** Initial delay for exponential/fixed backoff in ms. Default: 5_000 */
  initialDelayMs?: number;
  /** Add ±20% jitter to each delay. Default: true */
  jitter?: boolean;
}

export interface SigningConfig {
  /**
   * Signing style:
   * - 'standard' — Standard Webhooks spec (webhook-id, webhook-timestamp, webhook-signature)
   * - 'stripe'   — Stripe-style (Stripe-Signature: t={ts},v1={hex})
   * - 'github'   — GitHub-style (X-Hub-Signature-256: sha256={hex})
   * Default: 'standard'
   */
  style?: SigningStyle;
}

export interface DlqConfig {
  /** Enable dead-letter queue. Default: true */
  enabled?: boolean;
}

export interface WebhookSenderModuleOptions {
  redis: RedisConfig;
  delivery?: DeliveryConfig;
  signing?: SigningConfig;
  dlq?: DlqConfig;
}

export interface WebhookSenderModuleAsyncOptions extends Pick<ModuleMetadata, 'imports'> {
  useFactory: (...args: unknown[]) => Promise<WebhookSenderModuleOptions> | WebhookSenderModuleOptions;
  inject?: (string | symbol | Type<unknown>)[];
}

// ─── Send payload ─────────────────────────────────────────────────────────────

export interface SendWebhookDto {
  /** Destination URL */
  url: string;
  /** Event name, e.g. 'order.created' */
  event: string;
  /** Arbitrary JSON payload */
  payload: Record<string, unknown>;
  /** HMAC signing secret */
  secret: string;
  /** Stable ID for this webhook — used for idempotency and delivery logs. Auto-generated if omitted. */
  webhookId?: string;
  /** Optional metadata stored in delivery log (not sent to receiver) */
  metadata?: Record<string, unknown>;
}

// ─── Delivery log ─────────────────────────────────────────────────────────────

export type DeliveryStatus = 'success' | 'failed' | 'retrying' | 'dead_lettered';

export interface DeliveryAttempt {
  attempt: number;
  status: DeliveryStatus;
  statusCode?: number;
  durationMs?: number;
  timestamp: number;
  error?: string;
}

export interface DeliveryLog {
  webhookId: string;
  url: string;
  event: string;
  attempts: DeliveryAttempt[];
  finalStatus: DeliveryStatus;
  metadata?: Record<string, unknown>;
}

// ─── DLQ entry ───────────────────────────────────────────────────────────────

export interface DlqEntry {
  webhookId: string;
  url: string;
  event: string;
  payload: Record<string, unknown>;
  secret: string;
  failureReason: string;
  attempts: number;
  deadLetteredAt: number;
  metadata?: Record<string, unknown>;
}

// ─── Job data (internal) ──────────────────────────────────────────────────────

export interface WebhookJobData {
  webhookId: string;
  url: string;
  event: string;
  payload: Record<string, unknown>;
  secret: string;
  signingStyle: SigningStyle;
  timeoutMs: number;
  dlqEnabled: boolean;
  attempt: number;
  metadata?: Record<string, unknown>;
}

// ─── Signed headers ───────────────────────────────────────────────────────────

export interface SignedHeaders {
  [key: string]: string;
}
